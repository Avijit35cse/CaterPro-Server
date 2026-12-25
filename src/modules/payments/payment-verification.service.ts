import { ObjectId } from "mongodb";
import { withMongoTransaction } from "../../data/transaction.js";
import { validateSSLCommerzTransaction } from "../../lib/sslcommerz.js";
import { ApiError, UpstreamServiceError } from "../../utils/api-error.js";
import {
  assertSSLCommerzValidation,
  isSSLCommerzRiskReviewRequired,
  isSSLCommerzValidationFailed,
  isSSLCommerzValidationSuccessful,
} from "./sslcommerz-correlation.js";
import {
  findBookingById,
  markBookingPaidByVerifiedAttempt,
} from "../bookings/booking.repository.js";
import { recordSystemNotification } from "../notifications/notification.service.js";
import {
  appendPendingPaymentAttemptEventById,
  findPaymentAttemptById,
  findPaymentAttemptByInternalTransactionId,
  findPaymentAttemptByProviderValidationId,
  markPendingPaymentAttemptFailedById,
  markPendingPaymentAttemptPaidById,
  setProviderValidationIdById,
} from "./payment-attempt.repository.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";

export type SSLCommerzNotificationChannel = "success" | "fail" | "cancel" | "ipn";

export interface SSLCommerzNotificationPayload {
  readonly val_id?: unknown;
  readonly tran_id?: unknown;
}

export interface VerifiedSSLCommerzPaymentEvidence {
  readonly providerValidationId: string;
  readonly providerTransactionId?: string;
  readonly providerSessionId?: string;
  readonly paymentMethod?: string;
  readonly channel?: SSLCommerzNotificationChannel;
}

interface ValidationOutcome {
  readonly attempt: StoredPaymentAttemptDocument;
  readonly bookingId: ObjectId;
  readonly newlySettled: boolean;
  readonly outcome: "settled" | "already_paid" | "failed" | "risk_review";
}

function readValidationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 100 ? trimmed : undefined;
}

function readTransactionIdHint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : undefined;
}

/** Verified-success transition; idempotent when already Paid (BR-PAY-003/005/013/014). */
async function confirmPaidAttempt(
  attempt: StoredPaymentAttemptDocument,
  evidence: VerifiedSSLCommerzPaymentEvidence,
  channel?: SSLCommerzNotificationChannel,
): Promise<{ readonly attempt: StoredPaymentAttemptDocument; readonly settledNow: boolean }> {
  const booking = await findBookingById(attempt.bookingId);
  if (!booking) {
    throw new ApiError(404, "NOT_FOUND", "The associated booking does not exist.");
  }
  if (
    booking.bookingStatus !== "Confirmed" ||
    booking.eventProgress !== "Completed"
  ) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The booking is no longer eligible for payment settlement.",
    );
  }

  if (attempt.attemptStatus === "Paid") {
    return { attempt, settledNow: false };
  }

  const verification = {
    verifiedByBackend: true,
    verifiedAmount: attempt.amount,
    bookingReferenceChecked: true,
    internalIdMatched: true,
  };
  const now = new Date();

  // Payment settlement must be transactional; no silent standalone fallback.
  const settlement = await withMongoTransaction(
    async (session) => {
      const updatedAttempt = await markPendingPaymentAttemptPaidById(
        attempt._id,
        {
          verifiedAt: now,
          updatedAt: now,
          verification,
          providerValidationId: evidence.providerValidationId,
          ...(evidence.providerTransactionId
            ? { providerTransactionId: evidence.providerTransactionId }
            : {}),
          ...(evidence.providerSessionId
            ? { providerSessionId: evidence.providerSessionId }
            : {}),
          ...(evidence.paymentMethod
            ? { paymentMethod: evidence.paymentMethod }
            : {}),
          verificationEvent: {
            eventType: "sslcommerz_payment_validated",
            ...(channel ? { channel } : {}),
            valId: evidence.providerValidationId,
            processedAt: now.toISOString(),
            attemptId: attempt._id.toHexString(),
          },
        },
        session ? { session } : undefined,
      );

      if (!updatedAttempt) {
        return {
          attempt: (await findPaymentAttemptById(attempt._id)) ?? attempt,
          settledNow: false,
        };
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
        // Another verified attempt already settled this booking; the transaction
        // rolls back this attempt's Paid transition.
        throw new ApiError(409, "CONFLICT", "This booking already has a verified payment.");
      }

      return { attempt: updatedAttempt, settledNow: true };
    },
    { requireTransaction: true },
  );

  if (settlement.settledNow) {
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

  return settlement;
}

/**
 * Validates a provider `val_id` directly with SSLCommerz and applies the result.
 * Callback fields are never trusted as authority; the provider validation response
 * must independently match the attempt, booking reference, amount, and currency.
 */
async function settleFromValidatedReference(
  valId: string,
  attempt: StoredPaymentAttemptDocument,
  channel?: SSLCommerzNotificationChannel,
): Promise<ValidationOutcome> {
  const booking = await findBookingById(attempt.bookingId);
  if (!booking) {
    throw new ApiError(404, "NOT_FOUND", "The associated booking does not exist.");
  }

  if (attempt.attemptStatus !== "Pending") {
    return {
      attempt,
      bookingId: booking._id,
      newlySettled: false,
      outcome: attempt.attemptStatus === "Paid" ? "already_paid" : "failed",
    };
  }

  const validation = await validateSSLCommerzTransaction(valId);
  assertSSLCommerzValidation(validation, valId, attempt, booking.bookingReference);

  const now = new Date();

  if (isSSLCommerzValidationSuccessful(validation)) {
    if (isSSLCommerzRiskReviewRequired(validation)) {
      const updated =
        (await appendPendingPaymentAttemptEventById(
          attempt._id,
          {
            eventType: "sslcommerz_risk_review_required",
            ...(channel ? { channel } : {}),
            valId,
            riskLevel: validation.risk_level,
            processedAt: now.toISOString(),
          },
          now,
        )) ?? attempt;

      return {
        attempt: updated,
        bookingId: booking._id,
        newlySettled: false,
        outcome: "risk_review",
      };
    }

    const paymentMethod = validation.payment_method ?? validation.card_type;
    const evidence: VerifiedSSLCommerzPaymentEvidence = {
      providerValidationId: valId,
      providerTransactionId: validation.bank_tran_id ?? valId,
      ...(attempt.providerSessionId
        ? { providerSessionId: attempt.providerSessionId }
        : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(channel ? { channel } : {}),
    };
    const result = await confirmPaidAttempt(attempt, evidence, channel);

    return {
      attempt: result.attempt,
      bookingId: booking._id,
      newlySettled: result.settledNow,
      outcome: result.settledNow ? "settled" : "already_paid",
    };
  }

  if (isSSLCommerzValidationFailed(validation)) {
    const failed = await markPendingPaymentAttemptFailedById(attempt._id, {
      failedAt: now,
      updatedAt: now,
      verificationEvent: {
        eventType: "sslcommerz_transaction_failed",
        ...(channel ? { channel } : {}),
        valId,
        providerStatus: validation.status,
        processedAt: now.toISOString(),
      },
    });

    return {
      attempt: failed ?? (await findPaymentAttemptById(attempt._id)) ?? attempt,
      bookingId: booking._id,
      newlySettled: false,
      outcome: "failed",
    };
  }

  throw new UpstreamServiceError("SSLCommerz transaction status is not conclusive.");
}

/** Processes a callback/IPN payload using only server-side provider validation. */
export async function processSSLCommerzNotification(
  payload: SSLCommerzNotificationPayload,
  channel: SSLCommerzNotificationChannel,
): Promise<{ readonly outcome: ValidationOutcome["outcome"]; readonly bookingId: ObjectId }> {
  const valId = readValidationId(payload.val_id);
  if (!valId) {
    throw new ApiError(
      400,
      "BAD_REQUEST",
      "SSLCommerz validation reference is missing.",
    );
  }

  const tranId = readTransactionIdHint(payload.tran_id);
  const attempt = tranId
    ? await findPaymentAttemptByInternalTransactionId(tranId)
    : await findPaymentAttemptByProviderValidationId(valId);

  if (!attempt) {
    throw new ApiError(404, "NOT_FOUND", "Payment attempt not found.");
  }

  if (attempt.provider !== "SSLCommerz") {
    throw new ApiError(409, "CONFLICT", "Payment attempt belongs to a different provider.");
  }

  // Persist the val_id hint so a later client-triggered verification can reuse it.
  if (attempt.attemptStatus === "Pending" && attempt.providerValidationId !== valId) {
    await setProviderValidationIdById(attempt._id, valId, new Date());
  }

  const result = await settleFromValidatedReference(valId, attempt, channel);
  return { outcome: result.outcome, bookingId: result.bookingId };
}

/** Called by the Customer verification endpoint after the SSLCommerz redirect. */
export async function refreshAttemptFromSSLCommerz(
  attempt: StoredPaymentAttemptDocument,
  validationIdHint?: string,
): Promise<StoredPaymentAttemptDocument> {
  if (attempt.attemptStatus !== "Pending") return attempt;

  const valId = attempt.providerValidationId ?? readValidationId(validationIdHint);
  if (!valId) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The payment provider has not confirmed this attempt yet.",
    );
  }

  if (!attempt.providerValidationId) {
    await setProviderValidationIdById(attempt._id, valId, new Date());
  }

  const result = await settleFromValidatedReference(valId, attempt);
  return result.attempt;
}
