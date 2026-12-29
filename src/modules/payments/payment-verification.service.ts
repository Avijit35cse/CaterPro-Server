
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
import {
  isBookingEligibleForPayment,
  paymentAttemptBelongsToBooking,
} from "./payment-rules.js";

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

  return trimmed.length > 0 && trimmed.length <= 100
    ? trimmed
    : undefined;
}

function readTransactionIdHint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();

  return trimmed.length > 0 && trimmed.length <= 64
    ? trimmed
    : undefined;
}

/**
 * Applies a verified successful payment.
 *
 * Both the payment attempt and booking are updated in one MongoDB transaction.
 * A standalone MongoDB deployment must fail closed.
 */
async function confirmPaidAttempt(
  attempt: StoredPaymentAttemptDocument,
  evidence: VerifiedSSLCommerzPaymentEvidence,
  channel?: SSLCommerzNotificationChannel,
): Promise<{
  readonly attempt: StoredPaymentAttemptDocument;
  readonly settledNow: boolean;
}> {
  const booking = await findBookingById(attempt.bookingId);

  if (!booking) {
    throw new ApiError(
      404,
      "NOT_FOUND",
      "The associated booking does not exist.",
    );
  }

  if (!paymentAttemptBelongsToBooking(attempt, booking)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The payment attempt does not match the associated booking.",
    );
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
    return {
      attempt,
      settledNow: false,
    };
  }

  if (!isBookingEligibleForPayment(booking)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "This booking already has a verified payment.",
    );
  }

  const now = new Date();

  // These checks are true because assertSSLCommerzValidation()
  // has already verified the exact amount and correlation references.
  const verification = {
    verifiedByBackend: true,
    verifiedAmount: attempt.amount,
    bookingReferenceChecked: true,
    internalIdMatched: true,
  };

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
            ? {
                providerTransactionId: evidence.providerTransactionId,
              }
            : {}),
          ...(evidence.providerSessionId
            ? {
                providerSessionId: evidence.providerSessionId,
              }
            : {}),
          ...(evidence.paymentMethod
            ? {
                paymentMethod: evidence.paymentMethod,
              }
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
          attemptUpdated: false,
          attempt: attempt,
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
        // The transaction rolls back the attempt update as well.
        throw new ApiError(
          409,
          "CONFLICT",
          "This booking already has a verified payment.",
        );
      }

      return {
        attemptUpdated: true,
        attempt: updatedAttempt,
        settledNow: true,
      };
    },
    { requireTransaction: true },
  );

  if (!settlement.attemptUpdated) {
    // A concurrent request may have settled this attempt.
    // Read the final state after the transaction has finished.
    const latestAttempt =
      (await findPaymentAttemptById(attempt._id)) ?? attempt;

    if (latestAttempt.attemptStatus === "Paid") {
      return {
        attempt: latestAttempt,
        settledNow: false,
      };
    }

    if (latestAttempt.attemptStatus === "Failed") {
      throw new ApiError(
        409,
        "CONFLICT",
        "This payment attempt is no longer eligible for settlement.",
      );
    }

    throw new ApiError(
      409,
      "CONFLICT",
      "The payment attempt could not be settled. Please verify its status again.",
    );
  }

  if (settlement.settledNow) {
    // Notifications are sent only after the MongoDB transaction commits.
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

  return {
    attempt: settlement.attempt,
    settledNow: settlement.settledNow,
  };
}

/**
 * Validates a provider val_id directly with SSLCommerz.
 *
 * Callback fields are never trusted as payment authority.
 * The provider response must match the trusted attempt and booking.
 */
async function settleFromValidatedReference(
  valId: string,
  attempt: StoredPaymentAttemptDocument,
  channel?: SSLCommerzNotificationChannel,
): Promise<ValidationOutcome> {
  const booking = await findBookingById(attempt.bookingId);

  if (!booking) {
    throw new ApiError(
      404,
      "NOT_FOUND",
      "The associated booking does not exist.",
    );
  }

  if (!paymentAttemptBelongsToBooking(attempt, booking)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The payment attempt does not match the associated booking.",
    );
  }

  if (attempt.attemptStatus !== "Pending") {
    return {
      attempt,
      bookingId: booking._id,
      newlySettled: false,
      outcome:
        attempt.attemptStatus === "Paid"
          ? "already_paid"
          : "failed",
    };
  }

  if (!isBookingEligibleForPayment(booking)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The booking is no longer eligible for payment settlement.",
    );
  }

  // Always validate directly with the payment provider.
  const validation = await validateSSLCommerzTransaction(valId);

  // Requires exact val_id, tran_id, value_a, value_b, amount and BDT.
  assertSSLCommerzValidation(
    validation,
    valId,
    attempt,
    booking.bookingReference,
  );

  const now = new Date();

  // Store the validation reference only after its provider response
  // has passed all correlation and amount checks.
  await setProviderValidationIdById(
    attempt._id,
    valId,
    now,
  );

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
            statusChanged: false,
          },
          now,
        )) ?? (await findPaymentAttemptById(attempt._id)) ?? attempt;

      if (updated.attemptStatus === "Paid") {
        return {
          attempt: updated,
          bookingId: booking._id,
          newlySettled: false,
          outcome: "already_paid",
        };
      }

      if (updated.attemptStatus === "Failed") {
        return {
          attempt: updated,
          bookingId: booking._id,
          newlySettled: false,
          outcome: "failed",
        };
      }

      return {
        attempt: updated,
        bookingId: booking._id,
        newlySettled: false,
        outcome: "risk_review",
      };
    }

    const paymentMethod =
      validation.payment_method ?? validation.card_type;

    const evidence: VerifiedSSLCommerzPaymentEvidence = {
      providerValidationId: valId,

      // bank_tran_id is the provider's bank transaction ID.
      // val_id is stored separately as providerValidationId.
      ...(validation.bank_tran_id
        ? {
            providerTransactionId: validation.bank_tran_id,
          }
        : {}),

      ...(attempt.providerSessionId
        ? {
            providerSessionId: attempt.providerSessionId,
          }
        : {}),

      ...(paymentMethod
        ? {
            paymentMethod,
          }
        : {}),

      ...(channel
        ? {
            channel,
          }
        : {}),
    };

    const result = await confirmPaidAttempt(
      attempt,
      evidence,
      channel,
    );

    return {
      attempt: result.attempt,
      bookingId: booking._id,
      newlySettled: result.settledNow,
      outcome: result.settledNow
        ? "settled"
        : "already_paid",
    };
  }

  if (isSSLCommerzValidationFailed(validation)) {
    const failed = await markPendingPaymentAttemptFailedById(
      attempt._id,
      {
        failedAt: now,
        updatedAt: now,
        verificationEvent: {
          eventType: "sslcommerz_transaction_failed",
          ...(channel ? { channel } : {}),
          valId,
          providerStatus: validation.status,
          processedAt: now.toISOString(),
        },
      },
    );

    const latest =
      failed ?? (await findPaymentAttemptById(attempt._id)) ?? attempt;

    if (latest.attemptStatus === "Paid") {
      return {
        attempt: latest,
        bookingId: booking._id,
        newlySettled: false,
        outcome: "already_paid",
      };
    }

    return {
      attempt: latest,
      bookingId: booking._id,
      newlySettled: false,
      outcome: "failed",
    };
  }

  // Unknown provider statuses must not be treated as success or failure.
  throw new UpstreamServiceError(
    "SSLCommerz transaction status is not conclusive.",
  );
}

/**
 * Processes an SSLCommerz callback or IPN.
 * Provider validation is mandatory before any payment state transition.
 */
export async function processSSLCommerzNotification(
  payload: SSLCommerzNotificationPayload,
  channel: SSLCommerzNotificationChannel,
): Promise<{
  readonly outcome: ValidationOutcome["outcome"];
  readonly bookingId: ObjectId;
}> {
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
    throw new ApiError(
      404,
      "NOT_FOUND",
      "Payment attempt not found.",
    );
  }

  if (attempt.provider !== "SSLCommerz") {
    throw new ApiError(
      409,
      "CONFLICT",
      "Payment attempt belongs to a different provider.",
    );
  }

  const result = await settleFromValidatedReference(
    valId,
    attempt,
    channel,
  );

  return {
    outcome: result.outcome,
    bookingId: result.bookingId,
  };
}

/**
 * Called by the authenticated Customer verification endpoint
 * after returning from SSLCommerz checkout.
 */
export async function refreshAttemptFromSSLCommerz(
  attempt: StoredPaymentAttemptDocument,
  validationIdHint?: string,
): Promise<StoredPaymentAttemptDocument> {
  if (attempt.attemptStatus !== "Pending") {
    return attempt;
  }

  const valId =
    attempt.providerValidationId ??
    readValidationId(validationIdHint);

  if (!valId) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The payment provider has not confirmed this attempt yet.",
    );
  }

  const result = await settleFromValidatedReference(
    valId,
    attempt,
  );

  return result.attempt;
}
