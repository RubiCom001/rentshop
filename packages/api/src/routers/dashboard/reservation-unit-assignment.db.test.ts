import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, describe, mock, test } from "node:test";

import {
  createTestDatabase,
  raceOnLockedRow,
  skipWithoutTestDatabase,
  type TestDatabase,
} from "@louez/db/testing";
import { eq } from "drizzle-orm";

import { createMemoryStorage } from "../../platform/memory-storage";
import { createTestNewStores } from "../../platform/test-new-stores";
import { createTestUrls } from "../../platform/test-urls";

const require = createRequire(import.meta.url);
for (const name of [
  "@louez/types",
  "@louez/utils",
  "@louez/utils/sanitize-rich-text",
  "@louez/validations",
]) {
  const namedExports: Record<string, unknown> = require(name);
  mock.module(name, { namedExports });
}
mock.module("@louez/auth", { namedExports: { auth: {}, authInstance: { api: {} } } });

const OWNER = "unit_assignment_owner";
const STORE = "unit_assignment_store";
const OTHER_STORE = "unit_assignment_other";
const START = new Date("2031-05-10T09:00:00.000Z");
const END = new Date("2031-05-11T09:00:00.000Z");
const MINUTE = 60_000;

describe(
  "assigning a scanned unit through OpenAPI (database)",
  { skip: skipWithoutTestDatabase() },
  () => {
    let database: TestDatabase;
    let louezDb: typeof import("@louez/db");
    let dispatch: (request: Request) => Promise<Response | undefined>;
    let writeKey: string;
    let readKey: string;
    let sequence = 0;

    const ports = {
      planFeatures: async () => ({ apiAccess: true }),
      storage: createMemoryStorage(),
      urls: createTestUrls(),
      afterCommit: () => {},
      runReservationEffects: async () => {},
      insurance: { createContract: async () => null, cancelContract: async () => {} },
      newStores: createTestNewStores(),
      dispatchEffects: () => {},
    };

    before(async () => {
      database = await createTestDatabase("api_assign_unit");
      louezDb = await import("@louez/db");
      const { appRouter } = await import("../../router");
      const { createExposure } = await import("../../platform/exposure");
      const { createOpenApiHandler, handleOpenApiRequest } = await import("../../platform/openapi");
      const { createApiKey } = await import("../../services/api-keys");
      const exposure = createExposure(appRouter);
      const handler = createOpenApiHandler(exposure.router);
      dispatch = (request) => handleOpenApiRequest(handler, request, { ports });

      await louezDb.db.insert(louezDb.users).values({ id: OWNER, email: "owner@example.test" });
      await louezDb.db.insert(louezDb.stores).values(
        [STORE, OTHER_STORE].map((id) => ({
          id,
          slug: id.replaceAll("_", "-"),
          name: id,
          userId: OWNER,
          settings: {
            reservationMode: "request" as const,
            currency: "EUR",
            pendingBlocksAvailability: true,
            advanceNoticeMinutes: 0,
            minRentalMinutes: 0,
            turnoverBufferMinutes: 60,
          },
        })),
      );
      await louezDb.db
        .insert(louezDb.storeMembers)
        .values(
          [STORE, OTHER_STORE].map((storeId) => ({
            storeId,
            userId: OWNER,
            role: "owner" as const,
          })),
        );
      await louezDb.db.insert(louezDb.customers).values(
        [STORE, OTHER_STORE].map((storeId) => ({
          id: `${storeId.slice(-5)}_customer`,
          storeId,
          email: "customer@example.test",
          firstName: "Test",
          lastName: "Customer",
        })),
      );
      const key = async (reservations: "read" | "write") =>
        (
          await createApiKey({
            db: louezDb.db,
            storeId: STORE,
            userId: OWNER,
            name: `${reservations} key`,
            permissions: {
              reservations,
              products: "none",
              customers: "none",
              categories: "none",
              payments: "none",
              analytics: "none",
              settings: "none",
            },
          })
        ).key;
      writeKey = await key("write");
      readKey = await key("read");
    });

    after(async () => {
      await louezDb?.db.$client.end();
      await database?.drop();
    });

    async function product(storeId = STORE) {
      const id = `product_${++sequence}`;
      await louezDb.db.insert(louezDb.products).values({
        id,
        storeId,
        name: "Bike",
        price: "10.00",
        pricingMode: "day",
        trackUnits: true,
        quantity: 2,
      });
      await louezDb.db
        .insert(louezDb.productUnits)
        .values(
          ["A", "B"].map((identifier) => ({
            id: `${id}_${identifier}`,
            productId: id,
            identifier,
          })),
        );
      return id;
    }

    async function line(
      productId: string,
      options: {
        storeId?: string;
        status?: "confirmed" | "pending";
        isTest?: boolean;
        quantity?: number;
        start?: Date;
        end?: Date;
      } = {},
    ) {
      const id = `reservation_${++sequence}`;
      const itemId = `line_${sequence}`;
      await louezDb.db.insert(louezDb.reservations).values({
        id,
        storeId: options.storeId ?? STORE,
        customerId: `${(options.storeId ?? STORE).slice(-5)}_customer`,
        number: id,
        status: options.status ?? "confirmed",
        isTest: options.isTest ?? false,
        startDate: options.start ?? START,
        endDate: options.end ?? END,
        subtotalAmount: "10.00",
        depositAmount: "0.00",
        totalAmount: "10.00",
      });
      await louezDb.db.insert(louezDb.reservationItems).values({
        id: itemId,
        reservationId: id,
        productId,
        quantity: options.quantity ?? 1,
        combinationKey: "__default",
        unitPrice: "10.00",
        depositPerUnit: "0.00",
        totalPrice: "10.00",
        productSnapshot: { name: "Bike", description: null, images: [] },
      });
      return { id, itemId };
    }

    async function scan(
      { id, itemId }: { id: string; itemId: string },
      identifier: string,
      key = writeKey,
    ) {
      const response = await dispatch(
        new Request(`http://louez.test/api/v1/reservations/${id}/items/${itemId}/assign-unit`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          body: JSON.stringify({ identifier }),
        }),
      );
      assert.ok(response);
      return { status: response.status, body: await response.json() };
    }

    test("writes one row and one activity; repeat leaves both untouched and a different unit conflicts", async () => {
      const productId = await product();
      const booking = await line(productId);
      const expected = {
        reservationId: booking.id,
        itemId: booking.itemId,
        unit: { id: `${productId}_A`, identifier: "A" },
      };

      assert.deepEqual(await scan(booking, "A"), {
        status: 200,
        body: { ...expected, changed: true },
      });
      assert.deepEqual(await scan(booking, "A"), {
        status: 200,
        body: { ...expected, changed: false },
      });
      const different = await scan(booking, "B");
      assert.equal(different.status, 409);
      assert.equal(different.body.data.code, "RESERVATION_UNIT_ALREADY_ASSIGNED");

      const rows = await louezDb.db
        .select()
        .from(louezDb.reservationItemUnits)
        .where(eq(louezDb.reservationItemUnits.reservationItemId, booking.itemId));
      assert.deepEqual(
        rows.map(({ productUnitId }) => productUnitId),
        [expected.unit.id],
      );
      const events = await louezDb.db
        .select()
        .from(louezDb.reservationActivity)
        .where(eq(louezDb.reservationActivity.reservationId, booking.id));
      assert.equal(events.length, 1);
      assert.equal(events[0]?.userId, OWNER);
      const unitEvents = await louezDb.db
        .select()
        .from(louezDb.productUnitEvents)
        .where(eq(louezDb.productUnitEvents.productUnitId, expected.unit.id));
      assert.deepEqual(
        unitEvents.map(({ type }) => type),
        ["assigned"],
      );
    });

    test("keeps write permissions, store and line ownership, and test-reservation visibility", async () => {
      const productId = await product();
      const booking = await line(productId);
      const otherBooking = await line(productId);
      assert.equal((await scan(booking, "A", "")).status, 401);
      assert.equal((await scan(booking, "A", readKey)).status, 403);
      assert.equal((await scan({ id: booking.id, itemId: otherBooking.itemId }, "A")).status, 404);
      assert.equal((await scan(booking, "a")).status, 404);
      assert.equal((await scan(await line(productId, { isTest: true }), "A")).status, 404);
      assert.equal((await scan(await line(productId, { quantity: 2 }), "A")).status, 409);
      assert.equal((await scan(await line(productId, { status: "pending" }), "A")).status, 409);

      const otherProduct = await product(OTHER_STORE);
      assert.equal(
        (await scan(await line(otherProduct, { storeId: OTHER_STORE }), "A")).status,
        404,
      );
    });

    test("serializes competing scans on the same line and respects overlapping assignments", async () => {
      const productId = await product();
      const booking = await line(productId);
      const results = await raceOnLockedRow(database, { table: "products", id: productId }, [
        () => scan(booking, "A"),
        () => scan(booking, "B"),
      ]);
      const winner = results.find(({ status }) => status === 200);
      assert.ok(winner);
      assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
      const conflicting = await scan(await line(productId), winner.body.unit.identifier);
      assert.equal(conflicting.status, 409);
      assert.equal(conflicting.body.data.code, "RESERVATION_UNIT_UNAVAILABLE");
    });

    test("rejects an otherwise available unit inside the store's turnover window", async () => {
      const productId = await product();
      const later = await line(productId, {
        start: new Date(END.getTime() + 30 * MINUTE),
        end: new Date(END.getTime() + 90 * MINUTE),
      });
      assert.equal((await scan(later, "A")).status, 200);
      const booking = await line(productId);
      const buffered = await scan(booking, "A");
      assert.equal(buffered.status, 409);
      assert.equal(buffered.body.data.code, "RESERVATION_TURNOVER_BUFFER_CONFLICT");
      assert.equal((await scan(booking, "B")).status, 200);
    });
  },
);
