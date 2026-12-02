import { createHash } from "node:crypto";
import { customers, db, reservationActivity, reservations, type Transaction } from "@louez/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import {
  testSettlementAgreementOutput,
  type TestSettlementInput,
  type TestSettlementLocale,
} from "../contracts/test-settlement";
import { apiError } from "../platform/errors";
import { acceptReservationContractInTransaction } from "./reservation-sign";

const reservationMarker = "QA_EXTERNAL_TEST_SETTLEMENT";

const terms: Record<TestSettlementLocale, { title: string; text: string }> = {
  en: {
    title: "Demo rental agreement",
    text: "I agree to the dates, equipment, accessories and total shown in my order. In this demonstration, I collect and return the equipment at the shop at the times shown. This is a simulated rental. No real rental is created and no payment is charged.",
  },
  de: {
    title: "Demo-Mietvertrag",
    text: "Ich akzeptiere den Zeitraum, die Ausrüstung, das Zubehör und den Gesamtbetrag meiner Bestellung. In dieser Vorführung hole ich die Ausrüstung zu den angezeigten Zeiten im Geschäft ab und bringe sie dorthin zurück. Diese Miete wird simuliert. Es kommt kein echtes Mietverhältnis zustande und es wird kein Betrag abgebucht.",
  },
  es: {
    title: "Contrato de alquiler de demostración",
    text: "Acepto las fechas, el equipo, los accesorios y el importe total que figuran en mi pedido. En esta demostración, recojo y devuelvo el equipo en la tienda a las horas indicadas. El alquiler es simulado. No se formaliza un alquiler real ni se realiza ningún cargo.",
  },
};

const replayEvidence = z.object({
  channel: z.literal("external_test_checkout"),
  signerName: z.string(),
  agreement: testSettlementAgreementOutput,
  totalAmount: z.string(),
  currency: z.string(),
  locale: z.enum(["en", "de", "es"]),
});

export function getTestSettlementAgreement(storeId: string, locale: TestSettlementLocale) {
  const { title, text } = terms[locale];
  const version = createHash("sha256")
    .update(JSON.stringify([storeId, locale, title, text]))
    .digest("hex");
  return { version, title, text };
}

function normalizedName(name: string) {
  return name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function notSignable() {
  return apiError("CONFLICT", "TEST_SETTLEMENT_NOT_SIGNABLE", {
    message: "This reservation cannot be signed by this test checkout.",
  });
}

export async function readTestSettlementEvidence(
  reservationId: string,
  signedAt: Date,
  executor: Pick<Transaction, "select"> = db,
) {
  const [activity] = await executor
    .select({ metadata: reservationActivity.metadata })
    .from(reservationActivity)
    .where(
      and(
        eq(reservationActivity.reservationId, reservationId),
        eq(reservationActivity.activityType, "contract_signed"),
        eq(reservationActivity.createdAt, signedAt),
      ),
    )
    .limit(1);
  const evidence = replayEvidence.safeParse(activity?.metadata?.checkoutEvidence);
  return evidence.success ? evidence.data : null;
}

export async function signTestSettlement({
  storeId,
  emailSuffix,
  credentialId,
  input,
}: {
  storeId: string;
  emailSuffix: string;
  credentialId: string;
  input: TestSettlementInput;
}) {
  return db.transaction(async (tx) => {
    const [reservation] = await tx
      .select({
        status: reservations.status,
        signedAt: reservations.signedAt,
        signatureMethod: reservations.signatureMethod,
        source: reservations.source,
        internalNotes: reservations.internalNotes,
        isTest: reservations.isTest,
        totalAmount: reservations.totalAmount,
        currency: reservations.currency,
        email: customers.email,
        firstName: customers.firstName,
        lastName: customers.lastName,
      })
      .from(reservations)
      .innerJoin(
        customers,
        and(eq(customers.id, reservations.customerId), eq(customers.storeId, storeId)),
      )
      .where(and(eq(reservations.id, input.id), eq(reservations.storeId, storeId)))
      .for("update");

    if (
      !reservation ||
      reservation.isTest ||
      reservation.source !== "manual" ||
      reservation.internalNotes !== reservationMarker ||
      reservation.email.slice(reservation.email.lastIndexOf("@")).toLowerCase() !== emailSuffix
    ) {
      throw apiError("NOT_FOUND", "TEST_SETTLEMENT_NOT_FOUND", {
        message: "This reservation is unavailable to the test checkout.",
      });
    }

    const totalAmount = Number(input.totalAmount).toFixed(2);
    const signerName = `${reservation.firstName} ${reservation.lastName}`.trim();
    const { currency, status } = reservation;
    if (currency?.toUpperCase() !== input.currency || reservation.totalAmount !== totalAmount) {
      throw apiError("CONFLICT", "TEST_SETTLEMENT_PRICE_CHANGED", {
        message: "The test checkout amount or currency has changed.",
      });
    }
    if (normalizedName(input.signerName) !== normalizedName(signerName)) {
      throw apiError("CONFLICT", "TEST_SETTLEMENT_SIGNER_MISMATCH", {
        message: "The signer must match the name on the reservation.",
      });
    }

    const response = {
      id: input.id,
      totalAmount,
      currency: input.currency,
      contractRevision: input.contractRevision,
      signed: true as const,
    };
    if (reservation.signedAt) {
      if (
        reservation.signatureMethod !== "checkout" ||
        !["confirmed", "ongoing", "completed"].includes(status)
      ) {
        throw notSignable();
      }
      const evidence = await readTestSettlementEvidence(input.id, reservation.signedAt, tx);
      if (
        !evidence ||
        evidence.agreement.version !== input.contractRevision ||
        evidence.totalAmount !== totalAmount ||
        evidence.currency !== input.currency ||
        evidence.locale !== input.locale ||
        normalizedName(evidence.signerName) !== normalizedName(signerName)
      ) {
        throw notSignable();
      }
      return { ...response, signedAt: reservation.signedAt.toISOString() };
    }

    if (status !== "confirmed") throw notSignable();

    const agreement = getTestSettlementAgreement(storeId, input.locale);
    if (agreement.version !== input.contractRevision) {
      throw apiError("CONFLICT", "TEST_SETTLEMENT_AGREEMENT_CHANGED", {
        message: "The test agreement has changed. Read the current agreement before signing.",
      });
    }

    const accepted = await acceptReservationContractInTransaction(tx, {
      reservationId: input.id,
      storeId,
      headers: new Headers(),
      method: "checkout",
      checkoutEvidence: {
        channel: "external_test_checkout",
        credentialId,
        signerName: input.signerName,
        agreement,
        totalAmount,
        currency: input.currency,
        locale: input.locale,
      },
    });
    if (!accepted.ok) throw notSignable();
    return { ...response, signedAt: accepted.signedAt.toISOString() };
  });
}
