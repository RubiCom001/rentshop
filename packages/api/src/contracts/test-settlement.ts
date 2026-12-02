import { z } from "zod";

const locale = z.enum(["en", "de", "es"]);
const revision = z.hash("sha256", { enc: "hex" });
const totalAmount = z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const id = z.string().length(21);

export const testSettlementAgreementInput = z.strictObject({ locale });

export const testSettlementAgreementOutput = z.object({
  version: revision,
  title: z.string(),
  text: z.string(),
});

export const testSettlementInput = z.strictObject({
  id,
  locale,
  signerName: z.string().trim().min(1).max(255),
  contractRevision: revision,
  totalAmount,
  currency,
});

export const testSettlementOutput = z.object({
  id,
  contractRevision: revision,
  totalAmount,
  currency,
  signed: z.literal(true),
  signedAt: z.iso.datetime(),
});

export type TestSettlementLocale = z.infer<typeof locale>;
export type TestSettlementInput = z.infer<typeof testSettlementInput>;
