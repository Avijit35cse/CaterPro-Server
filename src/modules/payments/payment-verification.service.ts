import type { ClientSession, ObjectId } from "mongodb";
import type Stripe from "stripe";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import { withMongoTransaction } from "../../data/transaction.js";
import { ApiError, UpstreamServiceError } from "../../utils/api-error.js";
import {
  findBookingById,
  markBookingPaidByVerifiedAttempt,
  type MarkBookingPaidByVerifiedAttemptUpdate,
} from "../bookings/booking.repository.js";
import type { StoredBookingDocument } from "../bookings/booking.types.js";
import {
  recordSystemNotification,
  type SystemNotificationInput,
} from "../notifications/notification.service.js";
import {
  findPaymentAttemptById,
  findPaymentAttemptByProviderSessionId,
  markPendingPaymentAttemptPaidById,
  type MarkPendingPaymentAttemptPaidUpdate,
} from "./payment-attempt.repository.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";
import {
  isBookingEligibleForPayment,
  paymentAttemptBelongsToBooking,
} from "./payment-rules.js";
import {
  assertStripeCheckoutSessionPaidAndCorrelated,
  getStripePaymentIntentId,
} from "./stripe-correlation.js";
import {
  findStripeWebhookEventById,
  insertStripeWebhookEvent,
} from "./stripe-webhook-event.repository.js";
import type {
  StripeWebhookEventInsertDocument,
  StripeWebhookEventOutcome,
  StoredStripeWebhookEventDocument,
} from "./stripe-webhook-event.types.js";

interface RepoDeps {
  readonly session?: ClientSession;
}

export interface StripeWebhookProcessorDeps {
  readonly findEventById: (
    eventId: string,
  ) => Promise<StoredStripeWebhookEventDocument | null>;
  readonly insertEvent: (
    input: StripeWebhookEventInsertDocument,
    deps?: RepoDeps,
  ) => Promise<void>;
  readonly findAttemptByProviderSessionId: (
    providerSessionId: string,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly findAttemptById: (
    attemptId: ObjectId,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly findBookingById: (
    bookingId: ObjectId,
  ) => Promise<StoredBookingDocument | null>;
  readonly markAttemptPaid: (
    attemptId: ObjectId,
    update: MarkPendingPaymentAttemptPaidUpdate,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly markBookingPaid: (
    bookingId: ObjectId,
    update: MarkBookingPaidByVerifiedAttemptUpdate,
    deps?: RepoDeps,
  ) => Promise<StoredBookingDocument | null>;
  readonly runTransaction: <T>(
    operation: (session?: ClientSession) => Promise<T>,
  ) => Promise<T>;
  readonly recordNotification: (
    input: SystemNotificationInput,
  ) => Promise<void>;
}

export type StripeWebhookOutcome =
  | StripeWebhookEventOutcome
  | "duplicate_event";

export interface StripeWebhookProcessingResult {
  readonly received: true;
  readonly outcome: StripeWebhookOutcome;
}

const defaultStripeWebhookDeps: StripeWebhookProcessorDeps = {
  findEventById: (eventId) => findStripeWebhookEventById(eventId),
  insertEvent: (input, deps) => insertStripeWebhookEvent(input, deps),
  findAttemptByProviderSessionId: (providerSessionId) =>
    findPaymentAttemptByProviderSessionId(providerSessionId),
  findAttemptById: (attemptId) => findPaymentAttemptById(attemptId),
  findBookingById: (bookingId) => findBookingById(bookingId),
  markAttemptPaid: (attemptId, update, deps) =>
    markPendingPaymentAttemptPaidById(attemptId, update, deps),
  markBookingPaid: (bookingId, update, deps) =>
    markBookingPaidByVerifiedAttempt(bookingId, update, deps),
  runTransaction: (operation) =>
    withMongoTransaction(operation, { requireTransaction: true }),
  recordNotification: async (input) => {
    await recordSystemNotification(input);
  },
};

function readEventId(event: Stripe.Event): string {
  const eventId = typeof event.id === "string" ? event.id.trim() : "";
  if (!eventId) {
    throw new ApiError(400, "BAD_REQUEST", "Stripe webhook event ID is missing.");
  }
  return eventId;
}

async function recordNonSettlingEvent(
  deps: StripeWebhookProcessorDeps,
  input: StripeWebhookEventInsertDocument,
): Promise<"inserted" | "duplicate"> {
  try {
    await deps.insertEvent(input);
    return "inserted";
  } catch (error) {
    if (isDuplicateKeyError(error)) return "duplicate";
    throw error;
  }
}

export function createStripeWebhookProcessor(
  deps: StripeWebhookProcessorDeps = defaultStripeWebhookDeps,
): (event: Stripe.Event) => Promise<StripeWebhookProcessingResult> {
  return async function processStripeWebhookEvent(
    event: Stripe.Event,
  ): Promise<StripeWebhookProcessingResult> {
    const eventId = readEventId(event);
    const existingEvent = await deps.findEventById(eventId);
    if (existingEvent) {
      return { received: true, outcome: "duplicate_event" };
    }

    if (event.type !== "checkout.session.completed") {
      const recorded = await recordNonSettlingEvent(deps, {
        eventId,
        eventType: event.type,
        outcome: "ignored_unsupported_event",
        processedAt: new Date(),
      });
      return {
        received: true,
        outcome:
          recorded === "duplicate" ? "duplicate_event" : "ignored_unsupported_event",
      };
    }

    const session = event.data.object as Stripe.Checkout.Session;
    const sessionId = typeof session.id === "string" ? session.id.trim() : "";
    if (!sessionId) {
      throw new ApiError(
        400,
        "BAD_REQUEST",
        "Stripe Checkout Session ID is missing.",
      );
    }

    const paymentIntentId = getStripePaymentIntentId(session);
    const eventBase = {
      eventId,
      eventType: event.type,
      checkoutSessionId: sessionId,
      ...(paymentIntentId ? { paymentIntentId } : {}),
    };

    if (session.payment_status !== "paid") {
      const recorded = await recordNonSettlingEvent(deps, {
        ...eventBase,
        outcome: "ignored_unpaid",
        processedAt: new Date(),
      });
      return {
        received: true,
        outcome: recorded === "duplicate" ? "duplicate_event" : "ignored_unpaid",
      };
    }

    const attempt = await deps.findAttemptByProviderSessionId(sessionId);
    if (!attempt) {
      throw new ApiError(
        404,
        "NOT_FOUND",
        "Payment attempt not found for this Stripe Checkout Session.",
      );
    }

    const booking = await deps.findBookingById(attempt.bookingId);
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
        "The Stripe payment attempt does not match the associated booking.",
      );
    }

    assertStripeCheckoutSessionPaidAndCorrelated(session, attempt, booking);

    if (attempt.attemptStatus === "Paid") {
      const recorded = await recordNonSettlingEvent(deps, {
        ...eventBase,
        outcome: "already_paid",
        processedAt: new Date(),
      });
      return {
        received: true,
        outcome: recorded === "duplicate" ? "duplicate_event" : "already_paid",
      };
    }

    if (attempt.attemptStatus !== "Pending") {
      throw new ApiError(
        409,
        "CONFLICT",
        "This payment attempt is no longer eligible for Stripe settlement.",
      );
    }

    if (!isBookingEligibleForPayment(booking)) {
      throw new ApiError(
        409,
        "CONFLICT",
        "This booking already has a verified payment.",
      );
    }

    const now = new Date();
    const verification = {
      verifiedByBackend: true,
      verifiedAmount: attempt.amount,
      bookingReferenceChecked: true,
      internalIdMatched: true,
    };
    const settlementEvent: StripeWebhookEventInsertDocument = {
      ...eventBase,
      outcome: "settled",
      processedAt: now,
    };

    try {
      const settlement = await deps.runTransaction(async (mongoSession) => {
        const repoDeps = mongoSession ? { session: mongoSession } : undefined;

        await deps.insertEvent(settlementEvent, repoDeps);

        const updatedAttempt = await deps.markAttemptPaid(
          attempt._id,
          {
            verifiedAt: now,
            updatedAt: now,
            verification,
            providerSessionId: sessionId,
            ...(paymentIntentId
              ? { providerTransactionId: paymentIntentId }
              : {}),
            paymentMethod: "card",
            verificationEvent: {
              eventType: "stripe_checkout_session_paid",
              eventId,
              checkoutSessionId: sessionId,
              ...(paymentIntentId ? { paymentIntentId } : {}),
              processedAt: now.toISOString(),
              attemptId: attempt._id.toHexString(),
            },
          },
          repoDeps,
        );

        if (!updatedAttempt) {
          throw new ApiError(
            409,
            "CONFLICT",
            "The payment attempt could not be settled. Please verify its status again.",
          );
        }

        const updatedBooking = await deps.markBookingPaid(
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
          repoDeps,
        );

        if (!updatedBooking) {
          throw new ApiError(
            409,
            "CONFLICT",
            "This booking already has a verified payment.",
          );
        }

        return { attempt: updatedAttempt, booking: updatedBooking };
      });

      // Notifications are best-effort after the committed settlement. A
      // notification failure must not make Stripe retry an already-processed
      // event and permanently suppress the notification on duplicate delivery.
      try {
        await deps.recordNotification({
          customerId: settlement.attempt.customerId,
          eventType: "Payment Successful",
          message: `Payment for booking ${settlement.booking.bookingReference} has been verified and recorded.`,
          context: {
            bookingId: settlement.booking._id,
            paymentAttemptId: settlement.attempt._id,
          },
        });
      } catch (notificationError) {
        console.error(
          "[stripe-webhook] Payment notification failed after committed settlement.",
          {
            eventId,
            attemptId: settlement.attempt._id.toHexString(),
            bookingId: settlement.booking._id.toHexString(),
            errorName:
              notificationError instanceof Error
                ? notificationError.name
                : "UnknownError",
          },
        );
      }

      return { received: true, outcome: "settled" };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const duplicateEvent = await deps.findEventById(eventId);
        if (duplicateEvent) {
          return { received: true, outcome: "duplicate_event" };
        }

        const latestAttempt = await deps.findAttemptById(attempt._id);
        if (latestAttempt?.attemptStatus === "Paid") {
          const recorded = await recordNonSettlingEvent(deps, {
            ...eventBase,
            outcome: "already_paid",
            processedAt: new Date(),
          });
          return {
            received: true,
            outcome:
              recorded === "duplicate" ? "duplicate_event" : "already_paid",
          };
        }

        throw new ApiError(
          409,
          "CONFLICT",
          "This booking already has a verified payment.",
        );
      }

      if (
        error instanceof UpstreamServiceError ||
        error instanceof ApiError
      ) {
        throw error;
      }

      throw new UpstreamServiceError(
        "Stripe webhook settlement could not be completed.",
        {
          code: "UNKNOWN",
          stage: "stripe.webhook_processing",
        },
      );
    }
  };
}

export const processStripeWebhookEvent = createStripeWebhookProcessor();
