import {
  buildUnitRentableDuringPredicate,
  findBusyUnitIds,
  getBlockingReservationStatuses,
  lockReservationInTransaction,
  productUnitEvents,
  productUnits,
  reservationActivity,
  reservationItemUnits,
  reservationItems,
  reservations,
  runReservationTransaction,
} from "@louez/db";
import type { StoreSettings } from "@louez/types";
import { and, eq, inArray, not } from "drizzle-orm";
import { nanoid } from "nanoid";

import { lockReservationProducts, reserveInventory } from "./reservation-inventory";
import { resolveUnitAssignmentScope, unitMatchesAssignmentScope } from "./unit-availability";
import { buildUnitEvent } from "./unit-mutations";

type AssignmentRequest =
  | { kind: "replace"; unitIds: string[]; overrideTurnoverBuffer: boolean }
  | { kind: "scan"; identifier: string };

export function assignReservationItemUnits({
  storeId,
  reservationId,
  reservationItemId,
  actorUserId,
  settings,
  request,
}: {
  storeId: string;
  reservationId: string;
  reservationItemId: string;
  actorUserId: string | null;
  settings?: StoreSettings | null;
  request: AssignmentRequest;
}) {
  const blockingStatuses = getBlockingReservationStatuses(
    settings?.pendingBlocksAvailability ?? true,
  );
  const turnoverBufferMinutes = settings?.turnoverBufferMinutes ?? 0;
  const unitEventPayload = { reservationId, reservationItemId };
  const overrideTurnoverBuffer = request.kind === "replace" && request.overrideTurnoverBuffer;

  return runReservationTransaction(
    async (tx, owner) => {
      // Locks come first, in the lock order of every reservation writer: the
      // reservation's products by id, then the reservation, then the units by
      // id. The owner entry runs READ COMMITTED, so every validation below,
      // under these locks, reads the latest commit.
      await lockReservationInTransaction(owner, {
        reservationId,
        storeId,
      });
      if (request.kind === "replace" && request.unitIds.length > 0) {
        await tx
          .select({ id: productUnits.id })
          .from(productUnits)
          .where(inArray(productUnits.id, [...new Set(request.unitIds)]))
          .orderBy(productUnits.id)
          .for("update");
      }

      const [currentItem] = await tx
        .select({
          id: reservationItems.id,
          productId: reservationItems.productId,
          combinationKey: reservationItems.combinationKey,
          selectedAttributes: reservationItems.selectedAttributes,
          quantity: reservationItems.quantity,
          reservationId: reservationItems.reservationId,
          reservationStatus: reservations.status,
          isTest: reservations.isTest,
          startDate: reservations.startDate,
          endDate: reservations.endDate,
        })
        .from(reservationItems)
        .innerJoin(reservations, eq(reservationItems.reservationId, reservations.id))
        .where(
          and(
            eq(reservationItems.id, reservationItemId),
            eq(reservationItems.reservationId, reservationId),
            eq(reservations.storeId, storeId),
          ),
        );

      if (!currentItem || (request.kind === "scan" && currentItem.isTest)) {
        return { error: "errors.notFound" };
      }

      // A line of the reservation found under its lock: its product is one the
      // lock above holds already.
      const lockedProductsById = currentItem.productId
        ? await lockReservationProducts(tx, storeId, [currentItem.productId])
        : new Map();

      let scannedUnit: { id: string; identifier: string } | undefined;
      let selectedUnitIds: string[];
      if (request.kind === "scan") {
        const { productId } = currentItem;
        const product = productId ? lockedProductsById.get(productId) : undefined;
        if (
          currentItem.reservationStatus !== "confirmed" ||
          currentItem.quantity !== 1 ||
          !productId ||
          !product?.trackUnits ||
          product.stockKind !== "returnable"
        ) {
          return { error: "reservation_item_not_assignable" };
        }

        const [unit] = await tx
          .select({ id: productUnits.id, identifier: productUnits.identifier })
          .from(productUnits)
          .where(
            and(
              eq(productUnits.productId, productId),
              eq(productUnits.identifier, request.identifier),
            ),
          )
          .limit(1)
          .for("update");
        // The uniqueness constraint is product-scoped. The database collation
        // can match different case or accents; the printed identifier is exact.
        if (!unit || unit.identifier !== request.identifier) {
          return { error: "reservation_unit_not_found" };
        }
        scannedUnit = unit;
        selectedUnitIds = [unit.id];
      } else {
        selectedUnitIds = request.unitIds;
      }

      if (selectedUnitIds.length > currentItem.quantity) {
        return { error: "errors.tooManyUnitsAssigned" };
      }

      const existingAssignments = await tx
        .select({
          productUnitId: reservationItemUnits.productUnitId,
          identifierSnapshot: reservationItemUnits.identifierSnapshot,
        })
        .from(reservationItemUnits)
        .where(eq(reservationItemUnits.reservationItemId, reservationItemId));
      if (scannedUnit && existingAssignments.length > 0) {
        if (
          existingAssignments.length !== 1 ||
          existingAssignments[0]?.productUnitId !== scannedUnit.id
        ) {
          return { error: "reservation_unit_already_assigned" };
        }
        return {
          success: true,
          unitIdentifiers: [scannedUnit.identifier],
          scannedUnit,
          changed: false,
        };
      }

      const existingUnitIds = new Set(
        existingAssignments.flatMap((assignment) =>
          assignment.productUnitId ? [assignment.productUnitId] : [],
        ),
      );
      const nextUnitIds = new Set(selectedUnitIds);
      const unassignedUnitIds = [...existingUnitIds].filter((unitId) => !nextUnitIds.has(unitId));
      const addedUnitIds = selectedUnitIds.filter((unitId) => !existingUnitIds.has(unitId));

      const units =
        selectedUnitIds.length > 0
          ? await tx
              .select({
                id: productUnits.id,
                productId: productUnits.productId,
                combinationKey: productUnits.combinationKey,
                attributes: productUnits.attributes,
                identifier: productUnits.identifier,
                lifecycleStatus: productUnits.lifecycleStatus,
              })
              .from(productUnits)
              .where(inArray(productUnits.id, selectedUnitIds))
          : [];
      const unitById = new Map(units.map((unit) => [unit.id, unit]));

      const missingAddedUnitIds = addedUnitIds.filter((unitId) => !unitById.has(unitId));
      if (missingAddedUnitIds.length > 0) {
        return {
          error: "errors.invalidUnits",
          failedUnitIds: missingAddedUnitIds,
        };
      }

      const productMismatchUnitIds = addedUnitIds.filter(
        (unitId) => unitById.get(unitId)?.productId !== currentItem.productId,
      );
      if (productMismatchUnitIds.length > 0) {
        return {
          error: "errors.unitProductMismatch",
          failedUnitIds: productMismatchUnitIds,
        };
      }

      const inactiveAddedUnitIds = addedUnitIds.filter(
        (unitId) => unitById.get(unitId)?.lifecycleStatus !== "active",
      );
      if (inactiveAddedUnitIds.length > 0) {
        return {
          error: "errors.invalidUnits",
          failedUnitIds: inactiveAddedUnitIds,
        };
      }

      const assignmentScope = currentItem.productId
        ? await resolveUnitAssignmentScope(tx, {
            productId: currentItem.productId,
            combinationKey: currentItem.combinationKey,
            selectedAttributes: currentItem.selectedAttributes,
          })
        : null;
      const combinationMismatchUnitIds = addedUnitIds.filter((unitId) => {
        const unit = unitById.get(unitId);
        return (
          assignmentScope !== null &&
          unit !== undefined &&
          !unitMatchesAssignmentScope(assignmentScope, {
            combinationKey: unit.combinationKey,
            attributes: unit.attributes,
          })
        );
      });
      if (combinationMismatchUnitIds.length > 0) {
        return {
          error: "errors.unitCombinationMismatch",
          failedUnitIds: combinationMismatchUnitIds,
        };
      }

      // A pooled line may take units of any combination, so the chosen units
      // must leave each combination enough stock for the lines that booked
      // it specifically. Checked under the product lock, like a checkout.
      if (
        addedUnitIds.length > 0 &&
        assignmentScope?.combinationKey === null &&
        currentItem.productId
      ) {
        const productId = currentItem.productId;
        const checkStock = (bufferMinutes: number) =>
          reserveInventory({
            tx,
            storeId,
            lockedProductsById,
            lines: [
              {
                lineId: currentItem.id,
                productId,
                // Only the units being assigned are checked: a line booked
                // with an explicit overbooking keeps its uncovered remainder.
                quantity: selectedUnitIds.length,
                selectedAttributes: currentItem.selectedAttributes ?? undefined,
                combinationKey: currentItem.combinationKey,
                assignedUnitIds: selectedUnitIds,
                pooled: true,
              },
            ],
            window: { start: currentItem.startDate, end: currentItem.endDate },
            turnoverBufferMinutes: bufferMinutes,
            blockingStatuses,
            excludeReservationItemIds: [currentItem.id],
            skipConsumableCheck: true,
            skipRequiredAccessoryCheck: true,
          });
        const strictStock = await checkStock(0);
        if (!strictStock.ok) {
          // The units are valid; the stock is short: another booking needs them.
          return { error: "errors.insufficientCapacity", failedUnitIds: addedUnitIds };
        }
        if (!overrideTurnoverBuffer && turnoverBufferMinutes > 0) {
          const bufferedStock = await checkStock(turnoverBufferMinutes);
          if (!bufferedStock.ok) {
            return {
              error: "errors.turnoverBufferConflict",
              bufferConflict: true,
              failedUnitIds: addedUnitIds,
            };
          }
        }
      }

      if (addedUnitIds.length > 0) {
        const siblingAssignments = await tx
          .select({ productUnitId: reservationItemUnits.productUnitId })
          .from(reservationItemUnits)
          .innerJoin(
            reservationItems,
            eq(reservationItemUnits.reservationItemId, reservationItems.id),
          )
          .where(
            and(
              eq(reservationItems.reservationId, currentItem.reservationId),
              not(eq(reservationItemUnits.reservationItemId, currentItem.id)),
              inArray(reservationItemUnits.productUnitId, addedUnitIds),
            ),
          );
        const siblingAssignedUnitIds = [
          ...new Set(
            siblingAssignments.flatMap((assignment) =>
              assignment.productUnitId ? [assignment.productUnitId] : [],
            ),
          ),
        ];
        if (siblingAssignedUnitIds.length > 0) {
          return {
            error: "errors.invalidUnits",
            failedUnitIds: siblingAssignedUnitIds,
          };
        }

        const rentableUnits = await tx
          .select({ id: productUnits.id })
          .from(productUnits)
          .where(
            and(
              inArray(productUnits.id, addedUnitIds),
              buildUnitRentableDuringPredicate(tx, currentItem.startDate, currentItem.endDate),
            ),
          );
        const rentableUnitIds = new Set(rentableUnits.map((unit) => unit.id));
        const notRentableUnitIds = addedUnitIds.filter((unitId) => !rentableUnitIds.has(unitId));
        if (notRentableUnitIds.length > 0) {
          return {
            error: "errors.invalidUnits",
            failedUnitIds: notRentableUnitIds,
          };
        }

        const busyUnitIds = await findBusyUnitIds(tx, {
          unitIds: addedUnitIds,
          start: currentItem.startDate,
          end: currentItem.endDate,
          blockingStatuses,
          turnoverBufferMinutes,
          excludeReservationItemId: currentItem.id,
        });
        const overlapUnitIds = [...busyUnitIds.entries()]
          .filter(([, reason]) => reason === "overlap")
          .map(([unitId]) => unitId);
        const bufferUnitIds = [...busyUnitIds.entries()]
          .filter(([, reason]) => reason === "buffer")
          .map(([unitId]) => unitId);

        if (overlapUnitIds.length > 0) {
          return {
            error: "errors.invalidUnits",
            failedUnitIds: overrideTurnoverBuffer
              ? overlapUnitIds
              : [...overlapUnitIds, ...bufferUnitIds],
          };
        }

        if (!overrideTurnoverBuffer && bufferUnitIds.length > 0) {
          return {
            error: "errors.turnoverBufferConflict",
            bufferConflict: true,
            failedUnitIds: bufferUnitIds,
          };
        }
      }

      const existingIdentifierByUnitId = new Map(
        existingAssignments.flatMap((assignment) =>
          assignment.productUnitId
            ? [[assignment.productUnitId, assignment.identifierSnapshot]]
            : [],
        ),
      );
      const unitIdentifierById = new Map(units.map((unit) => [unit.id, unit.identifier]));
      const assignmentsToInsert = selectedUnitIds.map((unitId) => ({
        id: nanoid(),
        reservationItemId,
        productUnitId: unitId,
        identifierSnapshot:
          unitIdentifierById.get(unitId) || existingIdentifierByUnitId.get(unitId) || "",
      }));
      const unitEvents: Array<typeof productUnitEvents.$inferInsert> = [
        ...unassignedUnitIds.map((unitId) =>
          buildUnitEvent({
            productUnitId: unitId,
            event: {
              storeId,
              type: "unassigned",
              actorUserId,
              identifierSnapshot: existingIdentifierByUnitId.get(unitId) || unitId,
              payload: unitEventPayload,
            },
          }),
        ),
        ...addedUnitIds.map((unitId) =>
          buildUnitEvent({
            productUnitId: unitId,
            event: {
              storeId,
              type: "assigned",
              actorUserId,
              identifierSnapshot: unitIdentifierById.get(unitId) || unitId,
              payload: unitEventPayload,
            },
          }),
        ),
      ];

      if (request.kind === "replace") {
        await tx
          .delete(reservationItemUnits)
          .where(eq(reservationItemUnits.reservationItemId, reservationItemId));
      }

      if (assignmentsToInsert.length > 0) {
        await tx.insert(reservationItemUnits).values(assignmentsToInsert);
      }

      if (unitEvents.length > 0) {
        await tx.insert(productUnitEvents).values(unitEvents);
      }
      if (scannedUnit) {
        await tx.insert(reservationActivity).values({
          id: nanoid(),
          reservationId,
          userId: actorUserId,
          activityType: "modified",
          metadata: {
            action: "units_assigned",
            reservationItemId,
            unitIdentifiers: [scannedUnit.identifier],
          },
        });
      }

      return {
        success: true,
        scannedUnit,
        changed: true,
        unitIdentifiers: selectedUnitIds.map(
          (unitId) =>
            unitIdentifierById.get(unitId) || existingIdentifierByUnitId.get(unitId) || unitId,
        ),
      };
    },
    { reservationId },
  );
}
