import { z } from "zod";

const id = z.string().min(1).max(64);

export const assignReservationUnitInput = z.strictObject({
  id,
  itemId: id,
  identifier: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe("The unit identifier printed on the asset."),
});

export const assignReservationUnitOutput = z.object({
  reservationId: id,
  itemId: id,
  unit: z.object({ id, identifier: z.string() }),
  changed: z.boolean().describe("False when this unit was already assigned to the line."),
});
