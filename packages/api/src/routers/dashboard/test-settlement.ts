import {
  testSettlementAgreementInput,
  testSettlementAgreementOutput,
  testSettlementInput,
  testSettlementOutput,
} from "../../contracts/test-settlement";
import type { StoreActor } from "../../platform/actor";
import { apiError } from "../../platform/errors";
import type { ApiPorts } from "../../platform/ports";
import { storeProcedure } from "../../platform/procedures";
import { getTestSettlementAgreement, signTestSettlement } from "../../services/test-settlement";

function requireTestSettlement(actor: StoreActor, ports?: ApiPorts) {
  const config = ports?.qaSettlement;
  const { id: credentialId, kind } = actor.credential;
  if (
    actor.transport !== "openapi" ||
    kind !== "api_key" ||
    !credentialId ||
    config?.storeId !== actor.storeId
  ) {
    throw apiError("NOT_FOUND", "TEST_SETTLEMENT_NOT_FOUND", {
      message: "Test settlement is unavailable to this store.",
    });
  }
  return { ...config, credentialId };
}

export const readTestSettlementAgreement = storeProcedure
  .meta({
    capability: "reservations.readTestSettlementAgreement",
    scope: { domain: "reservations", level: "read" },
    actors: ["api_key"],
    mcp: { exclude: "test agreement is presented by an external local checkout" },
  })
  .route({
    method: "GET",
    path: "/test-settlement-agreement",
    operationId: "reservations_get_test_settlement_agreement",
    summary: "Read Test Rental Agreement",
    description:
      "Returns the current test agreement for this store and locale. Show the title and text before collecting the test customer's signature. Available only for the configured local QA store.",
    spec: (operation) => ({
      ...operation,
      responses: { ...operation.responses, "404": { $ref: "#/components/responses/Error" } },
    }),
  })
  .input(testSettlementAgreementInput)
  .output(testSettlementAgreementOutput)
  .handler(({ context, input }) => {
    const config = requireTestSettlement(context.actor, context.ports);
    return getTestSettlementAgreement(config.storeId, input.locale);
  });

export const settleTestReservation = storeProcedure
  .meta({
    capability: "reservations.settleTest",
    scope: { domain: "reservations", level: "write" },
    actors: ["api_key"],
    mcp: { exclude: "test customer consent is captured by an external local checkout" },
  })
  .route({
    method: "POST",
    path: "/reservations/{id}/test-settlement",
    operationId: "reservations_settle_test",
    summary: "Sign Test Rental Agreement",
    description:
      "Records the test customer's typed signature on the confirmed synthetic reservation in the configured local QA store. Send the exact agreement revision, locale, amount and currency presented to the customer. This call has no payment effect. Repeating the same signature returns its original date.",
    spec: (operation) => ({
      ...operation,
      responses: {
        ...operation.responses,
        "404": { $ref: "#/components/responses/Error" },
        "409": { $ref: "#/components/responses/Error" },
      },
    }),
  })
  .input(testSettlementInput)
  .output(testSettlementOutput)
  .handler(({ context, input }) => {
    const config = requireTestSettlement(context.actor, context.ports);
    return signTestSettlement({ ...config, input });
  });
