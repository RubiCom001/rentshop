import {
  assignReservationUnitInput,
  assignReservationUnitOutput,
} from "../../contracts/reservation-unit-assignment";
import { apiError } from "../../platform/errors";
import { storeProcedure } from "../../platform/procedures";
import { assignReservationItemUnits } from "../../services/reservation-unit-assignment";

export const assignUnit = storeProcedure
  .meta({
    capability: "reservations.assignUnit",
    scope: { domain: "reservations", level: "write" },
    actors: ["api_key"],
    mcp: { exclude: "an asset scan is sent by the rental counter integration over OpenAPI" },
  })
  .route({
    method: "POST",
    path: "/reservations/{id}/items/{itemId}/assign-unit",
    operationId: "reservations_assign_unit",
    summary: "Assign Scanned Unit",
    description:
      "Assigns an asset by its exact identifier on the line's product. The reservation must be confirmed and the line must be for one tracked returnable unit. Availability includes the store's turnover buffer. A new request for the same unit on a confirmed reservation returns changed: false. Reusing an Idempotency-Key replays the original response. An existing different assignment, an unavailable unit, or a line that cannot be assigned returns 409. An unknown reservation, line or identifier returns 404.",
    spec: (operation) => ({
      ...operation,
      responses: {
        ...operation.responses,
        "404": { $ref: "#/components/responses/Error" },
        "409": { $ref: "#/components/responses/Error" },
      },
    }),
  })
  .input(assignReservationUnitInput)
  .output(assignReservationUnitOutput)
  .handler(async ({ context, input }) => {
    const result = await assignReservationItemUnits({
      storeId: context.actor.storeId,
      reservationId: input.id,
      reservationItemId: input.itemId,
      actorUserId: context.actor.credential.userId,
      settings: context.store.settings,
      request: { kind: "scan", identifier: input.identifier },
    });

    switch (result.error) {
      case "errors.notFound":
        throw apiError("NOT_FOUND", "RESERVATION_ITEM_NOT_FOUND", {
          message: "The reservation line was not found on this reservation.",
        });
      case "reservation_unit_not_found":
        throw apiError("NOT_FOUND", "RESERVATION_UNIT_NOT_FOUND", {
          message: "No unit of the line's product has this identifier.",
        });
      case "reservation_item_not_assignable":
        throw apiError("CONFLICT", "RESERVATION_ITEM_NOT_ASSIGNABLE", {
          message: "The line must be for one tracked returnable unit on a confirmed reservation.",
        });
      case "reservation_unit_already_assigned":
        throw apiError("CONFLICT", "RESERVATION_UNIT_ALREADY_ASSIGNED", {
          message: "This line already has a different unit assigned.",
        });
      case "errors.turnoverBufferConflict":
        throw apiError("CONFLICT", "RESERVATION_TURNOVER_BUFFER_CONFLICT", {
          message: "The unit is unavailable within the store's turnover buffer.",
        });
      case undefined:
        if (!result.scannedUnit)
          throw new Error("Unit assignment succeeded without a scanned unit.");
        return {
          reservationId: input.id,
          itemId: input.itemId,
          unit: result.scannedUnit,
          changed: result.changed,
        };
      default:
        throw apiError("CONFLICT", "RESERVATION_UNIT_UNAVAILABLE", {
          message: "This unit does not fit the line or is unavailable for its rental period.",
        });
    }
  });
