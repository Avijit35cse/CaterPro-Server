import type { ClientSession, ObjectId } from "mongodb";
import type Stripe from "stripe";
import {
  expireStripeCheckoutSession,
  retrieveStripeCheckoutSession,
} from "../../lib/stripe.js";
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
import { notifyPaymentSuccessfulByEmail } from "../notifications/email.service.js";
import type { PaymentSuccessfulEmailInput } from "../notifications/email.types.js";
import {
  findPaymentAttemptById,
  findPaymentAttemptByProviderSessionId,
  findPendingStripePaymentAttemptsByBookingId,
  markPendingPaymentAttemptFailedById,
  markPendingPaymentAttemptPaidById,
  type MarkPendingPaymentAttemptFailedUpdate,
  type MarkPendingPaymentAttemptPaidUpdate,
} from "./payment-attempt.repository.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";
import {
  isBookingEligibleForPayment,
  paymentAttemptBelongsToBooking,
} from "./payment-rules.js";
import {
  assertStripeCheckoutSessionFailureCorrelated,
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

export interface StripeSettlementDeps {
  readonly findEventById: (
    eventId: string,
  ) => Promise<StoredStripeWebhookEventDocument | null>;
  readonly insertEvent: (
    input: StripeWebhookEventInsertDocument,
    deps?: RepoDeps,
  ) => Promise<void>;
  readonly findAttemptById: (
    attemptId: ObjectId,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly findPendingStripeAttemptsByBookingId: (
    bookingId: ObjectId,
    excludeAttemptId?: ObjectId,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument[]>;
  readonly findBookingById: (
    bookingId: ObjectId,
  ) => Promise<StoredBookingDocument | null>;
  readonly retrieveCheckoutSession: (
    sessionId: string,
  ) => Promise<Stripe.Checkout.Session>;
  readonly expireCheckoutSession: (
    sessionId: string,
  ) => Promise<Stripe.Checkout.Session>;
  readonly markAttemptPaid: (
    attemptId: ObjectId,
    update: MarkPendingPaymentAttemptPaidUpdate,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly markAttemptFailed: (
    attemptId: ObjectId,
    update: MarkPendingPaymentAttemptFailedUpdate,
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
  readonly sendPaymentSuccessfulEmail?: (
    input: PaymentSuccessfulEmailInput,
  ) => Promise<void>;
}

export interface StripeWebhookProcessorDeps extends StripeSettlementDeps {
  readonly findAttemptByProviderSessionId: (
    providerSessionId: string,
  ) => Promise<StoredPaymentAttemptDocument | null>;
}

export type StripePendingReconciliationDeps = StripeSettlementDeps;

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
  findAttemptById: (attemptId, deps) =>
    findPaymentAttemptById(attemptId, deps),
  findPendingStripeAttemptsByBookingId: (
    bookingId,
    excludeAttemptId,
    deps,
  ) =>
    findPendingStripePaymentAttemptsByBookingId(
      bookingId,
      excludeAttemptId,
      deps,
    ),
  findBookingById: (bookingId) => findBookingById(bookingId),
  retrieveCheckoutSession: (sessionId) =>
    retrieveStripeCheckoutSession(sessionId),
  expireCheckoutSession: (sessionId) =>
    expireStripeCheckoutSession(sessionId),
  markAttemptPaid: (attemptId, update, deps) =>
    markPendingPaymentAttemptPaidById(attemptId, update, deps),
  markAttemptFailed: (attemptId, update, deps) =>
    markPendingPaymentAttemptFailedById(attemptId, update, deps),
  markBookingPaid: (bookingId, update, deps) =>
    markBookingPaidByVerifiedAttempt(bookingId, update, deps),
  runTransaction: (operation) =>
    withMongoTransaction(operation, { requireTransaction: true }),
  recordNotification: async (input) => {
    await recordSystemNotification(input);
  },
  sendPaymentSuccessfulEmail: async (input) => {
    await notifyPaymentSuccessfulByEmail(input);
  },
};

const defaultStripePendingReconciliationDeps: StripePendingReconciliationDeps = {
  ...defaultStripeWebhookDeps,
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

export type VerifiedStripeSettlementOutcome =
  | "settled"
  | "already_paid"
  | "duplicate_event";

export class StripeDuplicatePaymentError extends ApiError {
  readonly duplicateCapture = true;

  constructor() {
    super(
      409,
      "CONFLICT",
      "Multiple paid Stripe Checkout Sessions were detected for this booking. Automatic settlement was stopped for manual reconciliation.",
      [{ field: "payment", message: "DUPLICATE_STRIPE_PAYMENT" }],
    );
    this.name = "StripeDuplicatePaymentError";
  }
}

/**
 * Ensures a competing Pending Stripe attempt can no longer be paid before an
 * older attempt is settled. Stripe API calls stay outside MongoDB transactions.
 */
async function prepareCompetingPendingStripeAttemptsForSettlement(
  bookingId: ObjectId,
  settledAttemptId: ObjectId,
  deps: StripeSettlementDeps,
): Promise<readonly StoredPaymentAttemptDocument[]> {
  const pendingAttempts = await deps.findPendingStripeAttemptsByBookingId(
    bookingId,
    settledAttemptId,
  );
  const prepared: StoredPaymentAttemptDocument[] = [];

  for (const candidate of pendingAttempts) {
    if (candidate.provider !== "Stripe" || candidate.attemptStatus !== "Pending") {
      continue;
    }
    if (
      typeof candidate.providerSessionId !== "string" ||
      candidate.providerSessionId.trim().length === 0 ||
      typeof candidate.checkoutUrl !== "string" ||
      candidate.checkoutUrl.trim().length === 0
    ) {
      throw new ApiError(
        409,
        "CONFLICT",
        "A competing pending Stripe payment attempt cannot be verified yet. Please retry.",
      );
    }

    const initialSession = await deps.retrieveCheckoutSession(
      candidate.providerSessionId,
    );
    assertStripeCheckoutSessionFailureCorrelated(initialSession, candidate);

    if (initialSession.status === "expired") {
      prepared.push(candidate);
      continue;
    }

    if (initialSession.status === "complete") {
      if (initialSession.payment_status === "paid") {
        throw new StripeDuplicatePaymentError();
      }
      throw new ApiError(
        409,
        "CONFLICT",
        "A competing Stripe Checkout Session is complete but not paid; automatic settlement was stopped.",
      );
    }

    if (initialSession.status !== "open") {
      throw new ApiError(
        409,
        "CONFLICT",
        "A competing Stripe Checkout Session has an unknown status; automatic settlement was stopped.",
      );
    }

    await deps.expireCheckoutSession(initialSession.id);
    // Never trust the expire request alone. Confirm the actual provider state.
    const confirmedSession = await deps.retrieveCheckoutSession(initialSession.id);
    assertStripeCheckoutSessionFailureCorrelated(confirmedSession, candidate);

    if (confirmedSession.status === "expired") {
      prepared.push(candidate);
      continue;
    }
    if (
      confirmedSession.status === "complete" &&
      confirmedSession.payment_status === "paid"
    ) {
      throw new StripeDuplicatePaymentError();
    }

    throw new ApiError(
      409,
      "CONFLICT",
      "The competing Stripe Checkout Session could not be confirmed expired; automatic settlement was stopped.",
    );
  }

  return prepared;
}

export interface VerifiedStripeSettlementInput {
  readonly attempt: StoredPaymentAttemptDocument;
  readonly booking: StoredBookingDocument;
  readonly session: Stripe.Checkout.Session;
  readonly eventId: string;
  readonly eventType: string;
}

/**
 * Shared verified settlement path used by both signed webhook processing and
 * pending-session reconciliation. A Paid/Failed attempt is only settled after
 * exact paid-session correlation, booking eligibility, and an idempotent
 * MongoDB transaction. A Failed attempt may be reconciled only when Stripe
 * proves that same Checkout Session is paid; arbitrary Failed attempts remain
 * unsettled.
 */
export async function settleVerifiedStripeCheckoutSession(
  input: VerifiedStripeSettlementInput,
  deps: StripeSettlementDeps = defaultStripeWebhookDeps,
): Promise<VerifiedStripeSettlementOutcome> {
  const { attempt, booking, session, eventId, eventType } = input;

  assertStripeCheckoutSessionPaidAndCorrelated(session, attempt, booking);

  if (attempt.attemptStatus === "Paid") {
    return "already_paid";
  }

  if (attempt.attemptStatus !== "Pending" && attempt.attemptStatus !== "Failed") {
    throw new ApiError(
      409,
      "CONFLICT",
      "This payment attempt is no longer eligible for Stripe settlement.",
    );
  }

  if (!isBookingEligibleForPayment(booking)) {
    const latestAttempt = await deps.findAttemptById(attempt._id);
    if (latestAttempt?.attemptStatus === "Paid") {
      return "already_paid";
    }
    if (
      booking.bookingPaymentOutcome === "Paid" ||
      booking.verifiedPayment !== undefined
    ) {
      throw new StripeDuplicatePaymentError();
    }
    throw new ApiError(
      409,
      "CONFLICT",
      "This booking is not eligible for payment settlement.",
    );
  }

  const competingAttempts =
    await prepareCompetingPendingStripeAttemptsForSettlement(
      booking._id,
      attempt._id,
      deps,
    );

  const now = new Date();
  const sessionId = session.id;
  const paymentIntentId = getStripePaymentIntentId(session);
  const verification = {
    verifiedByBackend: true,
    verifiedAmount: attempt.amount,
    bookingReferenceChecked: true,
    internalIdMatched: true,
  };
  const settlementEvent: StripeWebhookEventInsertDocument = {
    eventId,
    eventType,
    checkoutSessionId: sessionId,
    ...(paymentIntentId ? { paymentIntentId } : {}),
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

      for (const competingAttempt of competingAttempts) {
        const failedCompeting = await deps.markAttemptFailed(
          competingAttempt._id,
          {
            failedAt: now,
            updatedAt: now,
            verificationEvent: {
              eventType: "stripe_checkout_session_expired_competing",
              checkoutSessionId: competingAttempt.providerSessionId,
              processedAt: now.toISOString(),
              attemptId: competingAttempt._id.toHexString(),
              settledAttemptId: attempt._id.toHexString(),
              eventId,
            },
          },
          repoDeps,
        );

        if (!failedCompeting) {
          const latestCompeting = await deps.findAttemptById(
            competingAttempt._id,
            repoDeps,
          );
          if (latestCompeting?.attemptStatus === "Paid") {
            throw new StripeDuplicatePaymentError();
          }
          if (latestCompeting?.attemptStatus !== "Failed") {
            throw new ApiError(
              409,
              "CONFLICT",
              "A competing Stripe payment attempt changed state during settlement.",
            );
          }
        }
      }

      const remainingPending = await deps.findPendingStripeAttemptsByBookingId(
        booking._id,
        attempt._id,
        repoDeps,
      );
      if (remainingPending.length > 0) {
        throw new ApiError(
          409,
          "CONFLICT",
          "A competing Stripe payment attempt appeared during settlement. Please retry.",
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

    // Email is best-effort too; a failed send must not undo or fail the
    // already-committed verified payment settlement.
    try {
      await deps.sendPaymentSuccessfulEmail?.({
        booking: settlement.booking,
        attempt: settlement.attempt,
      });
    } catch (emailError) {
      console.error(
        "[stripe-webhook] Payment email failed after committed settlement.",
        {
          eventId,
          attemptId: settlement.attempt._id.toHexString(),
          bookingId: settlement.booking._id.toHexString(),
          errorName:
            emailError instanceof Error ? emailError.name : "UnknownError",
        },
      );
    }

    return "settled";
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const duplicateEvent = await deps.findEventById(eventId);
      if (duplicateEvent) {
        return "duplicate_event";
      }

      const latestAttempt = await deps.findAttemptById(attempt._id);
      if (latestAttempt?.attemptStatus === "Paid") {
        return "already_paid";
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
}

export type PendingStripeReconciliationResult =
  | { readonly action: "reuse"; readonly attempt: StoredPaymentAttemptDocument }
  | { readonly action: "expired"; readonly attempt: StoredPaymentAttemptDocument }
  | {
      readonly action: "settled";
      readonly outcome: VerifiedStripeSettlementOutcome;
      readonly attempt: StoredPaymentAttemptDocument;
    }
  | { readonly action: "not_paid"; readonly attempt: StoredPaymentAttemptDocument }
  | { readonly action: "unavailable" };

/**
 * Retrieves the existing Stripe Checkout Session before a pending attempt is
 * reused, expired, or replaced. Only a Stripe-confirmed expired session may be
 * marked Failed. Open or unverified sessions never create a replacement.
 */
export async function reconcilePendingStripeCheckoutSession(
  attempt: StoredPaymentAttemptDocument,
  deps: StripePendingReconciliationDeps = defaultStripePendingReconciliationDeps,
): Promise<PendingStripeReconciliationResult> {
  if (
    attempt.provider !== "Stripe" ||
    attempt.attemptStatus !== "Pending" ||
    typeof attempt.providerSessionId !== "string" ||
    attempt.providerSessionId.trim().length === 0 ||
    typeof attempt.checkoutUrl !== "string" ||
    attempt.checkoutUrl.trim().length === 0
  ) {
    throw new ApiError(
      409,
      "CONFLICT",
      "Only a Pending Stripe Checkout Session can be reconciled.",
    );
  }

  let session: Stripe.Checkout.Session;
  try {
    session = await deps.retrieveCheckoutSession(attempt.providerSessionId);
  } catch {
    return { action: "unavailable" };
  }

  assertStripeCheckoutSessionFailureCorrelated(session, attempt);

  if (session.status === "open") {
    return { action: "reuse", attempt };
  }

  if (session.status === "expired") {
    const now = new Date();
    const failed = await deps.markAttemptFailed(attempt._id, {
      failedAt: now,
      updatedAt: now,
      verificationEvent: {
        eventType: "stripe_checkout_session_expired_reconciled",
        checkoutSessionId: attempt.providerSessionId,
        processedAt: now.toISOString(),
        attemptId: attempt._id.toHexString(),
      },
    });

    if (failed) {
      return { action: "expired", attempt: failed };
    }

    const latestAttempt = await deps.findAttemptById(attempt._id);
    if (latestAttempt?.attemptStatus === "Paid") {
      return {
        action: "settled",
        outcome: "already_paid",
        attempt: latestAttempt,
      };
    }
    if (latestAttempt?.attemptStatus === "Failed") {
      return { action: "expired", attempt: latestAttempt };
    }

    throw new ApiError(
      409,
      "CONFLICT",
      "The pending payment attempt status changed while reconciling Stripe Checkout.",
    );
  }

  if (session.status !== "complete") {
    return { action: "unavailable" };
  }

  if (session.payment_status !== "paid") {
    return { action: "not_paid", attempt };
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

  if (!isBookingEligibleForPayment(booking)) {
    const latestAttempt = await deps.findAttemptById(attempt._id);
    if (latestAttempt?.attemptStatus === "Paid") {
      return {
        action: "settled",
        outcome: "already_paid",
        attempt: latestAttempt,
      };
    }

    throw new ApiError(
      409,
      "CONFLICT",
      "This booking already has a verified payment.",
    );
  }

  const outcome = await settleVerifiedStripeCheckoutSession(
    {
      attempt,
      booking,
      session,
      eventId: `reconcile:${session.id}`,
      eventType: "checkout.session.reconciled_paid",
    },
    deps,
  );

  const latestAttempt = (await deps.findAttemptById(attempt._id)) ?? attempt;
  return { action: "settled", outcome, attempt: latestAttempt };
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
      if (
        event.type === "checkout.session.expired" ||
        event.type === "checkout.session.async_payment_failed"
      ) {
        const session = event.data.object as Stripe.Checkout.Session;
        const sessionId = typeof session.id === "string" ? session.id.trim() : "";
        if (!sessionId) {
          throw new ApiError(
            400,
            "BAD_REQUEST",
            "Stripe Checkout Session ID is missing.",
          );
        }

        const eventBase = {
          eventId,
          eventType: event.type,
          checkoutSessionId: sessionId,
        };
        const attempt = await deps.findAttemptByProviderSessionId(sessionId);
        if (!attempt) {
          const recorded = await recordNonSettlingEvent(deps, {
            ...eventBase,
            outcome: "ignored_unsupported_event",
            processedAt: new Date(),
          });
          return {
            received: true,
            outcome:
              recorded === "duplicate"
                ? "duplicate_event"
                : "ignored_unsupported_event",
          };
        }

        assertStripeCheckoutSessionFailureCorrelated(session, attempt);

        if (attempt.attemptStatus !== "Pending") {
          const recorded = await recordNonSettlingEvent(deps, {
            ...eventBase,
            outcome: "ignored_not_pending",
            processedAt: new Date(),
          });
          return {
            received: true,
            outcome:
              recorded === "duplicate"
                ? "duplicate_event"
                : "ignored_not_pending",
          };
        }

        const now = new Date();
        const updated = await deps.markAttemptFailed(attempt._id, {
          failedAt: now,
          updatedAt: now,
          verificationEvent: {
            eventType:
              event.type === "checkout.session.expired"
                ? "stripe_checkout_session_expired"
                : "stripe_checkout_session_async_payment_failed",
            eventId,
            checkoutSessionId: sessionId,
            processedAt: now.toISOString(),
            attemptId: attempt._id.toHexString(),
          },
        });

        if (!updated) {
          const latestAttempt = await deps.findAttemptById(attempt._id);
          if (latestAttempt && latestAttempt.attemptStatus !== "Pending") {
            const recorded = await recordNonSettlingEvent(deps, {
              ...eventBase,
              outcome: "ignored_not_pending",
              processedAt: now,
            });
            return {
              received: true,
              outcome:
                recorded === "duplicate"
                  ? "duplicate_event"
                  : "ignored_not_pending",
            };
          }

          throw new ApiError(
            409,
            "CONFLICT",
            "The payment attempt could not be marked failed.",
          );
        }

        const recorded = await recordNonSettlingEvent(deps, {
          ...eventBase,
          outcome: "marked_failed",
          processedAt: now,
        });
        return {
          received: true,
          outcome:
            recorded === "duplicate" ? "duplicate_event" : "marked_failed",
        };
      }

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

    const settlementOutcome = await settleVerifiedStripeCheckoutSession(
      {
        attempt,
        booking,
        session,
        eventId,
        eventType: event.type,
      },
      deps,
    );

    if (settlementOutcome === "settled") {
      return { received: true, outcome: "settled" };
    }

    if (settlementOutcome === "duplicate_event") {
      return { received: true, outcome: "duplicate_event" };
    }

    const recorded = await recordNonSettlingEvent(deps, {
      ...eventBase,
      outcome: "already_paid",
      processedAt: new Date(),
    });
    return {
      received: true,
      outcome: recorded === "duplicate" ? "duplicate_event" : "already_paid",
    };

  };
}

export const processStripeWebhookEvent = createStripeWebhookProcessor();
