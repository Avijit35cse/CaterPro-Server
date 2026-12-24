import { ObjectId } from "mongodb";
import type Stripe from "stripe";
import { getEnvironment } from "../../config/env.js";
import { withMongoTransaction } from "../../data/transaction.js";
import {
  callStripe,
  getStripeClient,
  getStripeSettlementConfig,
  toStripeSmallestUnit,
} from "../../lib/stripe.js";
import { ApiError, UpstreamServiceError } from "../../utils/api-error.js";
import { findBookingById, markBookingPaidByVerifiedAttempt } from "../bookings/booking.repository.js";
import { recordSystemNotification } from "../notifications/notification.service.js";
import {
  findPaymentAttemptById,
  findPaymentAttemptByInternalTransactionId,
  markPendingPaymentAttemptFailedById,
  markPendingPaymentAttemptPaidById,
} from "./payment-attempt.repository.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";

export interface VerifiedPaymentEvidence {
  readonly stripeIdentifier: string;
  readonly paymentMethod?: string;
  readonly eventType?: string;
}

/** Verified-success transition; idempotent when already Paid (BR-PAY-003/005/013/014). */
async function confirmPaidAttempt(
  attempt: StoredPaymentAttemptDocument,
  evidence: VerifiedPaymentEvidence,
): Promise<StoredPaymentAttemptDocument> {
  const booking = await findBookingById(attempt.bookingId);
  if (!booking) {
    throw new ApiError(404, "NOT_FOUND", "The associated booking does not exist.");
  }

  const verification = {
    verifiedByBackend: true,
    verifiedAmount: attempt.amount,
    bookingReferenceChecked: booking.bookingReference === booking.bookingReference,
    internalIdMatched: true,
  };
  const now = new Date();

  const paidAttempt = await withMongoTransaction(async (session) => {
    const updatedAttempt = await markPendingPaymentAttemptPaidById(
      attempt._id,
      {
        verifiedAt: now,
        updatedAt: now,
        verification,
        stripeIdentifier: evidence.stripeIdentifier,
        ...(evidence.paymentMethod !== undefined
          ? { paymentMethod: evidence.paymentMethod }
          : {}),
        ...(evidence.eventType !== undefined
          ? {
              verificationEvent: {
                eventType: evidence.eventType,
                processedAt: now.toISOString(),
                attemptId: attempt._id.toHexString(),
              },
            }
          : {}),
      },
      session ? { session } : undefined,
    );

    if (!updatedAttempt) {
      return findPaymentAttemptById(attempt._id);
    }

    const updatedBooking = await markBookingPaidByVerifiedAttempt(
      booking._id,
      {
        verifiedPayment: {
          paymentAttemptId: updatedAttempt._id,
          amount: updatedAttempt.amount,
          verifiedAt: now,
        },
        bookingPaymentOutcome: "Paid",
        updatedAt: now,
      },
      session ? { session } : undefined,
    );

    if (!updatedBooking) {
      // Another verified attempt already settled this booking; roll back if transactional.
      if (session) {
        throw new ApiError(409, "CONFLICT", "This booking already has a verified payment.");
      }
      return updatedAttempt;
    }

    return updatedAttempt;
  });

  if (paidAttempt?.attemptStatus === "Paid") {
    await recordSystemNotification({
      customerId: attempt.customerId,
      eventType: "Payment Successful",
      message: `Payment for booking ${booking.bookingReference} has been verified and recorded.`,
      context: {
        bookingId: booking._id,
        paymentAttemptId: attempt._id,
      },
    });
  }

  return paidAttempt ?? attempt;
}

function assertCorrelation(
  attempt: StoredPaymentAttemptDocument,
  expectedBookingReference: string,
  providerBookingReference: string | undefined,
  internalTransactionId: string | undefined,
  amountTotal: number | null | undefined,
  currency: string | undefined,
): void {
  const settlement = getStripeSettlementConfig();

  if (internalTransactionId !== attempt.internalTransactionId) {
    throw new UpstreamServiceError("Provider reference did not match the internal transaction.");
  }
  if (providerBookingReference !== undefined && providerBookingReference !== expectedBookingReference) {
    throw new UpstreamServiceError("Provider booking reference did not match.");
  }
  if (currency && currency.toLowerCase() !== settlement.currency.toLowerCase()) {
    throw new UpstreamServiceError("Provider settlement currency did not match.");
  }
  if (amountTotal === null || amountTotal === undefined) {
    throw new UpstreamServiceError("Provider amount is unavailable.");
  }
  const expected = toStripeSmallestUnit(attempt.amount.toString(), settlement.amountMultiplier);
  if (amountTotal !== expected) {
    throw new UpstreamServiceError("Provider amount did not match the booking snapshot.");
  }
}

async function loadBookingReference(bookingId: ObjectId): Promise<string> {
  const booking = await findBookingById(bookingId);
  if (!booking) {
    throw new ApiError(404, "NOT_FOUND", "The associated booking does not exist.");
  }
  return booking.bookingReference;
}

/** Backend retrieval verification for a Checkout Session (FR-PAY-006/007). */
export async function verifyCheckoutSession(
  session: Stripe.Checkout.Session,
  eventType?: string,
): Promise<StoredPaymentAttemptDocument | null> {
  const internalId = session.client_reference_id ?? session.metadata?.internalTransactionId;
  if (!internalId) return null;

  const attempt = await findPaymentAttemptByInternalTransactionId(internalId);
  if (!attempt) return null;
  if (attempt.attemptStatus !== "Pending") return attempt;

  const bookingReference = await loadBookingReference(attempt.bookingId);
  assertCorrelation(
    attempt,
    bookingReference,
    session.metadata?.bookingReference,
    internalId,
    session.amount_total,
    session.currency ?? undefined,
  );
  return settleAttemptFromProvider(
    attempt,
    session.payment_status === "paid",
    session.id,
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id,
    eventType,
  );
}

/** Backend retrieval verification for a PaymentIntent (FR-PAY-006/007). */
export async function verifyPaymentIntent(
  intent: Stripe.PaymentIntent,
  eventType?: string,
): Promise<StoredPaymentAttemptDocument | null> {
  const internalId = intent.metadata?.internalTransactionId;
  if (!internalId) return null;

  const attempt = await findPaymentAttemptByInternalTransactionId(internalId);
  if (!attempt) return null;
  if (attempt.attemptStatus !== "Pending") return attempt;

  const bookingReference = await loadBookingReference(attempt.bookingId);
  assertCorrelation(
    attempt,
    bookingReference,
    intent.metadata?.bookingReference,
    internalId,
    intent.amount_received || intent.amount,
    intent.currency,
  );

  return settleAttemptFromProvider(
    attempt,
    intent.status === "succeeded",
    intent.id,
    intent.id,
    eventType,
  );
}

async function settleAttemptFromProvider(
  attempt: StoredPaymentAttemptDocument,
  succeeded: boolean,
  stripeIdentifier: string,
  paymentMethod: string | undefined,
  eventType?: string,
): Promise<StoredPaymentAttemptDocument> {
  if (!succeeded) {
    const now = new Date();
    const failed = await markPendingPaymentAttemptFailedById(attempt._id, {
      failedAt: now,
      updatedAt: now,
      ...(eventType
        ? { verificationEvent: { eventType, processedAt: now.toISOString() } }
        : {}),
    });
    return failed ?? (await findPaymentAttemptById(attempt._id)) ?? attempt;
  }

  return confirmPaidAttempt(attempt, {
    stripeIdentifier,
    ...(paymentMethod ? { paymentMethod } : {}),
    ...(eventType ? { eventType } : {}),
  });
}

/** Called by the Customer verification endpoint after the Stripe redirect. */
export async function refreshAttemptFromStripe(
  attempt: StoredPaymentAttemptDocument,
): Promise<StoredPaymentAttemptDocument> {
  if (attempt.attemptStatus !== "Pending") return attempt;

  const stripe = getStripeClient();
  if (!stripe) throw new UpstreamServiceError("Stripe is not configured on this deployment.");
  const stripeId = attempt.stripeIdentifier;

  if (!stripeId) {
    throw new UpstreamServiceError("The payment session identifier is unavailable.");
  }

  if (stripeId.startsWith("cs_")) {
    const session = await callStripe(() =>
      stripe.checkout.sessions.retrieve(stripeId, { expand: ["payment_intent"] }),
    );
    const verified = await verifyCheckoutSession(session);
    return verified ?? attempt;
  }

  if (stripeId.startsWith("pi_")) {
    const intent = await callStripe(() => stripe.paymentIntents.retrieve(stripeId));
    const verified = await verifyPaymentIntent(intent);
    return verified ?? attempt;
  }

  throw new UpstreamServiceError("The provider transaction could not be verified.");
}

/** Verifies the Stripe webhook signature before parsing any event data. */
export function constructStripeEvent(
  rawBody: Buffer,
  signatureHeader: string | undefined,
): Stripe.Event {
  const { stripeWebhookSecret } = getEnvironment();
  if (!stripeWebhookSecret || !signatureHeader) {
    throw new ApiError(400, "BAD_REQUEST", "Stripe webhook signature is missing or unverifiable.");
  }

  const stripe = getStripeClient();
  if (!stripe) throw new UpstreamServiceError("Stripe is not configured on this deployment.");
  try {
    return stripe.webhooks.constructEvent(rawBody, signatureHeader, stripeWebhookSecret);
  } catch {
    throw new ApiError(400, "BAD_REQUEST", "Stripe webhook signature is invalid.");
  }
}

/**
 * Processes a signature-verified Stripe event using the same correlation,
 * amount check, and idempotent verification service as manual refresh.
 */
export async function processStripeEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.expired":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      await verifyCheckoutSession(session, event.type);
      return;
    }
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed": {
      const intent = event.data.object as Stripe.PaymentIntent;
      await verifyPaymentIntent(intent, event.type);
      return;
    }
    default:
      return;
  }
}
