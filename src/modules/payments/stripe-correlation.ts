import type Stripe from "stripe";
import { UpstreamServiceError } from "../../utils/api-error.js";
import { parseBdtToMinorUnits } from "../../lib/stripe.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";
import type { StoredBookingDocument } from "../bookings/booking.types.js";

export type StripeCheckoutSessionEvidence = Pick<
  Stripe.Checkout.Session,
  | "id"
  | "mode"
  | "payment_status"
  | "amount_total"
  | "currency"
  | "client_reference_id"
  | "metadata"
  | "payment_intent"
  | "payment_method_types"
>;

export function getStripePaymentIntentId(
  session: StripeCheckoutSessionEvidence,
): string | undefined {
  if (typeof session.payment_intent === "string") {
    const trimmed = session.payment_intent.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  if (
    session.payment_intent &&
    typeof session.payment_intent === "object" &&
    typeof session.payment_intent.id === "string" &&
    session.payment_intent.id.trim().length > 0
  ) {
    return session.payment_intent.id.trim();
  }

  return undefined;
}

/**
 * Correlates a non-settling Checkout Session failure/expiry event to the
 * trusted CaterPro attempt before the attempt may be marked Failed.
 */
export function assertStripeCheckoutSessionFailureCorrelated(
  session: StripeCheckoutSessionEvidence,
  attempt: Pick<
    StoredPaymentAttemptDocument,
    | "_id"
    | "internalTransactionId"
    | "provider"
    | "providerSessionId"
    | "bookingId"
    | "customerId"
    | "managerId"
  >,
): void {
  if (attempt.provider !== "Stripe") {
    throw new UpstreamServiceError(
      "Payment attempt does not belong to the active Stripe provider.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (
    typeof attempt.providerSessionId !== "string" ||
    attempt.providerSessionId !== session.id
  ) {
    throw new UpstreamServiceError(
      "Stripe Checkout Session ID does not match the payment attempt.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (session.mode !== "payment") {
    throw new UpstreamServiceError(
      "Stripe Checkout Session is not in payment mode.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (session.client_reference_id !== attempt.internalTransactionId) {
    throw new UpstreamServiceError(
      "Stripe client reference does not match the payment attempt.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  const metadata = session.metadata ?? {};
  const expectedMetadata: readonly [string, string][] = [
    ["attemptId", attempt._id.toHexString()],
    ["internalTransactionId", attempt.internalTransactionId],
    ["bookingId", attempt.bookingId.toHexString()],
    ["customerId", attempt.customerId.toHexString()],
    ["managerId", attempt.managerId.toHexString()],
  ];

  for (const [key, expected] of expectedMetadata) {
    if (metadata[key] !== expected) {
      throw new UpstreamServiceError(
        `Stripe metadata correlation failed for ${key}.`,
        {
          code: "PROVIDER_REJECTED",
          stage: "stripe.webhook_processing",
        },
      );
    }
  }
}

/**
 * Verifies that a paid Stripe Checkout Session matches the trusted CaterPro
 * attempt and booking. Callback/return URL query parameters are never used.
 */
export function assertStripeCheckoutSessionPaidAndCorrelated(
  session: StripeCheckoutSessionEvidence,
  attempt: Pick<
    StoredPaymentAttemptDocument,
    | "_id"
    | "internalTransactionId"
    | "provider"
    | "providerSessionId"
    | "bookingId"
    | "customerId"
    | "managerId"
    | "amount"
    | "currency"
  >,
  booking: Pick<StoredBookingDocument, "bookingReference">,
): void {
  if (attempt.provider !== "Stripe") {
    throw new UpstreamServiceError(
      "Payment attempt does not belong to the active Stripe provider.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (
    typeof attempt.providerSessionId !== "string" ||
    attempt.providerSessionId !== session.id
  ) {
    throw new UpstreamServiceError(
      "Stripe Checkout Session ID does not match the payment attempt.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (session.mode !== "payment") {
    throw new UpstreamServiceError(
      "Stripe Checkout Session is not in payment mode.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (session.payment_status !== "paid") {
    throw new UpstreamServiceError(
      "Stripe Checkout Session is not paid.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (session.client_reference_id !== attempt.internalTransactionId) {
    throw new UpstreamServiceError(
      "Stripe client reference does not match the payment attempt.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  const metadata = session.metadata ?? {};
  const expectedMetadata: readonly [string, string][] = [
    ["attemptId", attempt._id.toHexString()],
    ["internalTransactionId", attempt.internalTransactionId],
    ["bookingId", attempt.bookingId.toHexString()],
    ["bookingReference", booking.bookingReference],
    ["customerId", attempt.customerId.toHexString()],
    ["managerId", attempt.managerId.toHexString()],
  ];

  for (const [key, expected] of expectedMetadata) {
    if (metadata[key] !== expected) {
      throw new UpstreamServiceError(
        `Stripe metadata correlation failed for ${key}.`,
        {
          code: "PROVIDER_REJECTED",
          stage: "stripe.webhook_processing",
        },
      );
    }
  }

  if (
    typeof session.currency !== "string" ||
    session.currency.toLowerCase() !== "bdt" ||
    attempt.currency !== "BDT"
  ) {
    throw new UpstreamServiceError(
      "Stripe Checkout currency does not match BDT.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  if (
    !Array.isArray(session.payment_method_types) ||
    !session.payment_method_types.includes("card")
  ) {
    throw new UpstreamServiceError(
      "Stripe Checkout Session is not a card payment.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }

  const expectedMinorUnits = parseBdtToMinorUnits(attempt.amount.toString());
  if (
    expectedMinorUnits === null ||
    !Number.isSafeInteger(session.amount_total) ||
    session.amount_total !== expectedMinorUnits
  ) {
    throw new UpstreamServiceError(
      "Stripe Checkout amount does not match the booking snapshot.",
      {
        code: "PROVIDER_REJECTED",
        stage: "stripe.webhook_processing",
      },
    );
  }
}
