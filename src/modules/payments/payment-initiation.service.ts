import { randomBytes } from "node:crypto";
import type { ClientSession, ObjectId } from "mongodb";
import type Stripe from "stripe";
import {
  createStripeCheckoutSession,
  expireStripeCheckoutSession,
  parseBdtToMinorUnits,
  retrieveStripeCheckoutSession,
  type StripeCheckoutSessionInput,
  type StripeCheckoutSessionResult,
} from "../../lib/stripe.js";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import { withMongoTransaction } from "../../data/transaction.js";
import { ApiError, UpstreamServiceError } from "../../utils/api-error.js";
import {
  claimBookingPaymentInitiation,
  consumeBookingPaymentInitiationClaimForCheckout,
  findBookingById,
  releaseBookingPaymentInitiationClaim,
  renewBookingPaymentInitiationClaim,
  reserveBookingPaymentInitiationClaimForCleanup,
} from "../bookings/booking.repository.js";
import type {
  BookingPaymentInitiationClaimDocument,
  StoredBookingDocument,
} from "../bookings/booking.types.js";
import {
  createPaymentAttempt,
  findPaymentAttemptById,
  findPaymentAttemptByIdempotencyKey,
  findPendingStripePaymentAttemptByBookingId,
  markPendingPaymentAttemptFailedBeforeSessionById,
  setProviderCheckoutSessionForBookingAttemptById,
  type MarkPendingPaymentAttemptFailedUpdate,
} from "./payment-attempt.repository.js";
import {
  ACTIVE_PAYMENT_PROVIDER,
  type PaymentAttemptInsertDocument,
  type StoredPaymentAttemptDocument,
} from "./payment-attempt.types.js";
import {
  isBookingEligibleForPayment,
  isReusablePendingStripeAttempt,
} from "./payment-rules.js";
import {
  reconcilePendingStripeCheckoutSession,
  StripeDuplicatePaymentError,
  type PendingStripeReconciliationResult,
} from "./payment-verification.service.js";
import { assertStripeCheckoutSessionFailureCorrelated } from "./stripe-correlation.js";

export const PAYMENT_INITIATION_CLAIM_LEASE_MS = 2 * 60 * 1000;

const MAX_CHECKOUT_ATTEMPT_ROTATIONS = 2;

export interface PaymentCheckoutDescriptor {
  readonly checkoutUrl: string;
  readonly providerSessionId: string;
}

interface RepoDeps {
  readonly session?: ClientSession;
}

export interface PaymentInitiationDeps {
  readonly now: () => Date;
  readonly claimLeaseMs: number;
  readonly createClaimToken: () => string;
  readonly claimBookingPaymentInitiation: (
    bookingId: ObjectId,
    customerId: ObjectId,
    claim: BookingPaymentInitiationClaimDocument,
  ) => Promise<StoredBookingDocument | null>;
  readonly renewBookingPaymentInitiationClaim: (
    bookingId: ObjectId,
    customerId: ObjectId,
    expectedVersion: number,
    token: string,
    now: Date,
    expiresAt: Date,
  ) => Promise<StoredBookingDocument | null>;
  readonly releaseBookingPaymentInitiationClaim: (
    bookingId: ObjectId,
    customerId: ObjectId,
    expectedVersion: number,
    token: string,
    now: Date,
  ) => Promise<StoredBookingDocument | null>;
  readonly consumeBookingPaymentInitiationClaim: (
    bookingId: ObjectId,
    customerId: ObjectId,
    expectedVersion: number,
    token: string,
    now: Date,
    deps?: RepoDeps,
  ) => Promise<StoredBookingDocument | null>;
  readonly findBookingById: (
    bookingId: ObjectId,
  ) => Promise<StoredBookingDocument | null>;
  readonly reserveBookingPaymentInitiationClaimForCleanup: (
    bookingId: ObjectId,
    customerId: ObjectId,
    expectedVersion: number,
    token: string,
    expiresAt: Date,
  ) => Promise<StoredBookingDocument | null>;
  readonly findPaymentAttemptByIdempotencyKey: (
    customerId: ObjectId,
    bookingId: ObjectId,
    initiationIdempotencyKey: string,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly findPaymentAttemptById: (
    attemptId: ObjectId,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly findPendingStripePaymentAttemptByBookingId: (
    bookingId: ObjectId,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly createPaymentAttempt: (
    input: PaymentAttemptInsertDocument,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument>;
  readonly markAttemptFailedBeforeSession: (
    attemptId: ObjectId,
    bookingId: ObjectId,
    update: MarkPendingPaymentAttemptFailedUpdate,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly setProviderCheckoutSession: (
    attemptId: ObjectId,
    bookingId: ObjectId,
    providerSessionId: string,
    checkoutUrl: string,
    updatedAt: Date,
    deps?: RepoDeps,
  ) => Promise<StoredPaymentAttemptDocument | null>;
  readonly createCheckoutSession: (
    input: StripeCheckoutSessionInput,
  ) => Promise<StripeCheckoutSessionResult>;
  readonly retrieveCheckoutSession: (
    sessionId: string,
  ) => Promise<Stripe.Checkout.Session>;
  readonly expireCheckoutSession: (
    sessionId: string,
  ) => Promise<Stripe.Checkout.Session>;
  readonly reconcilePendingCheckoutSession: (
    attempt: StoredPaymentAttemptDocument,
  ) => Promise<PendingStripeReconciliationResult>;
  readonly runTransaction: <T>(
    operation: (session?: ClientSession) => Promise<T>,
  ) => Promise<T>;
}

const defaultPaymentInitiationDeps: PaymentInitiationDeps = {
  now: () => new Date(),
  claimLeaseMs: PAYMENT_INITIATION_CLAIM_LEASE_MS,
  createClaimToken: () => randomBytes(16).toString("hex"),
  claimBookingPaymentInitiation,
  renewBookingPaymentInitiationClaim,
  releaseBookingPaymentInitiationClaim,
  consumeBookingPaymentInitiationClaim:
    consumeBookingPaymentInitiationClaimForCheckout,
  findBookingById,
  reserveBookingPaymentInitiationClaimForCleanup,
  findPaymentAttemptByIdempotencyKey,
  findPaymentAttemptById,
  findPendingStripePaymentAttemptByBookingId,
  createPaymentAttempt,
  markAttemptFailedBeforeSession:
    markPendingPaymentAttemptFailedBeforeSessionById,
  setProviderCheckoutSession: setProviderCheckoutSessionForBookingAttemptById,
  createCheckoutSession: (input) => createStripeCheckoutSession(input),
  retrieveCheckoutSession: (sessionId) =>
    retrieveStripeCheckoutSession(sessionId),
  expireCheckoutSession: (sessionId) => expireStripeCheckoutSession(sessionId),
  reconcilePendingCheckoutSession: (attempt) =>
    reconcilePendingStripeCheckoutSession(attempt),
  runTransaction: (operation) =>
    withMongoTransaction(operation, { requireTransaction: true }),
};

export interface InitiateStripeCheckoutInput {
  readonly booking: StoredBookingDocument;
  readonly customerId: ObjectId;
  readonly idempotencyKey?: string;
  readonly customerEmail: string;
  readonly amountMinorUnits: number;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

export interface InitiateStripeCheckoutResult {
  readonly attempt: StoredPaymentAttemptDocument;
  readonly descriptor: PaymentCheckoutDescriptor;
  readonly reusedExisting: boolean;
}

function correlateReturnedSession(
  session: Stripe.Checkout.Session,
  attempt: StoredPaymentAttemptDocument,
  expectedSessionId: string,
): void {
  assertStripeCheckoutSessionFailureCorrelated(session, {
    ...attempt,
    providerSessionId: expectedSessionId,
  });
}

async function markAttemptFailedAfterConfirmedExpiry(
  attempt: StoredPaymentAttemptDocument,
  sessionId: string,
  reason: string,
  deps: PaymentInitiationDeps,
): Promise<void> {
  const now = deps.now();
  const failed = await deps.markAttemptFailedBeforeSession(
    attempt._id,
    attempt.bookingId,
    {
      failedAt: now,
      updatedAt: now,
      verificationEvent: {
        eventType: reason,
        checkoutSessionId: sessionId,
        processedAt: now.toISOString(),
        attemptId: attempt._id.toHexString(),
      },
    },
  );

  if (!failed) {
    const latest = await deps.findPaymentAttemptById(attempt._id);
    if (latest?.attemptStatus === "Paid") {
      throw new StripeDuplicatePaymentError();
    }
    if (latest?.providerSessionId || latest?.checkoutUrl) {
      throw new ApiError(
        409,
        "CONFLICT",
        "The payment attempt already has a persisted Checkout Session and was not marked failed.",
      );
    }
    if (!latest) {
      throw new ApiError(
        409,
        "CONFLICT",
        "The payment attempt disappeared while confirming session expiry.",
      );
    }
    if (latest.attemptStatus === "Pending") {
      throw new ApiError(
        409,
        "CONFLICT",
        "The payment attempt could not be marked failed after session expiry.",
      );
    }
  }
}

/**
 * Establishes exclusive cleanup ownership before expiring an unfinalized
 * session. A newer claim/finalized session makes cleanup unsafe: fail closed
 * without touching Stripe. While the old still-current claim is leased for
 * cleanup, new claims/finalizations are blocked on the same booking document.
 */
async function establishCleanupOwnership(
  attempt: StoredPaymentAttemptDocument,
  sessionId: string,
  claimVersion: number,
  claimToken: string,
  deps: PaymentInitiationDeps,
): Promise<void> {
  const currentAttempt = await deps.findPaymentAttemptById(attempt._id);
  if (!currentAttempt) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The payment attempt no longer exists; the Stripe Checkout Session was left untouched.",
    );
  }
  if (currentAttempt.attemptStatus === "Paid") {
    throw new StripeDuplicatePaymentError();
  }
  if (currentAttempt.providerSessionId || currentAttempt.checkoutUrl) {
    if (currentAttempt.providerSessionId === sessionId) {
      throw new ApiError(
        409,
        "CONFLICT",
        "The Stripe Checkout Session was already finalized by another valid payment initiation request.",
      );
    }
    throw new ApiError(
      409,
      "CONFLICT",
      "The payment attempt already has a persisted Checkout Session; cleanup left it untouched.",
    );
  }

  const booking = await deps.findBookingById(attempt.bookingId);
  if (!booking) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The associated booking no longer exists; cleanup was stopped without touching Stripe.",
    );
  }

  // If the booking is no longer eligible, neither a newer initiation claim nor
  // finalization can succeed, so the unfinalized session is safe to expire.
  if (!isBookingEligibleForPayment(booking)) {
    return;
  }

  const now = deps.now();
  const reserved = await deps.reserveBookingPaymentInitiationClaimForCleanup(
    attempt.bookingId,
    attempt.customerId,
    claimVersion,
    claimToken,
    new Date(now.getTime() + deps.claimLeaseMs),
  );
  if (!reserved) {
    // Reservation can lose either to a newer claim/finalization or to
    // settlement making the booking ineligible. Re-check both documents before
    // deciding whether the session is safe to expire.
    const latestAttempt = await deps.findPaymentAttemptById(attempt._id);
    if (
      !latestAttempt ||
      latestAttempt.attemptStatus === "Paid" ||
      latestAttempt.providerSessionId ||
      latestAttempt.checkoutUrl
    ) {
      throw new ApiError(
        409,
        "CONFLICT",
        "Payment initiation ownership changed and the attempt now has a persisted session; cleanup left the Stripe Checkout Session untouched.",
      );
    }
    const latestBooking = await deps.findBookingById(attempt.bookingId);
    if (!latestBooking) {
      throw new ApiError(
        409,
        "CONFLICT",
        "The associated booking could not be revalidated; cleanup was stopped without touching Stripe.",
      );
    }
    if (!isBookingEligibleForPayment(latestBooking)) {
      return;
    }
    throw new ApiError(
      409,
      "CONFLICT",
      "Payment initiation ownership changed; cleanup did not expire the potentially valid Stripe Checkout Session.",
    );
  }
}

/**
 * Expires an already-created session that could not be attached to the pending
 * attempt. Never trusts the expire response alone: retrieve confirms expiry
 * before the attempt becomes Failed. Any provider failure fails closed.
 */
async function expireUnfinalizedCheckoutSession(
  attempt: StoredPaymentAttemptDocument,
  sessionId: string,
  reason: string,
  deps: PaymentInitiationDeps,
): Promise<void> {
  let current: Stripe.Checkout.Session;
  try {
    current = await deps.retrieveCheckoutSession(sessionId);
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;
    throw new UpstreamServiceError(
      "Stripe Checkout Session could not be retrieved for safe expiry confirmation.",
      { code: "UNKNOWN", stage: "stripe.checkout_session_retrieve" },
    );
  }

  correlateReturnedSession(current, attempt, sessionId);

  if (current.status === "expired") {
    await markAttemptFailedAfterConfirmedExpiry(
      attempt,
      sessionId,
      reason,
      deps,
    );
    return;
  }

  if (current.status === "complete") {
    if (current.payment_status === "paid") {
      throw new StripeDuplicatePaymentError();
    }
    throw new ApiError(
      409,
      "CONFLICT",
      "An unfinalized Stripe Checkout Session is complete but not paid; manual review is required.",
    );
  }

  if (current.status !== "open") {
    throw new ApiError(
      409,
      "CONFLICT",
      "An unfinalized Stripe Checkout Session has an unknown status; automatic cleanup was stopped.",
    );
  }

  try {
    await deps.expireCheckoutSession(sessionId);
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;
    throw new UpstreamServiceError(
      "Stripe Checkout Session could not be expired after claim invalidation.",
      { code: "UNKNOWN", stage: "stripe.checkout_session_expire" },
    );
  }

  let confirmed: Stripe.Checkout.Session;
  try {
    confirmed = await deps.retrieveCheckoutSession(sessionId);
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;
    throw new UpstreamServiceError(
      "Stripe Checkout Session expiry could not be confirmed.",
      { code: "UNKNOWN", stage: "stripe.checkout_session_retrieve" },
    );
  }

  correlateReturnedSession(confirmed, attempt, sessionId);

  if (confirmed.status === "expired") {
    await markAttemptFailedAfterConfirmedExpiry(
      attempt,
      sessionId,
      reason,
      deps,
    );
    return;
  }

  if (
    confirmed.status === "complete" &&
    confirmed.payment_status === "paid"
  ) {
    throw new StripeDuplicatePaymentError();
  }

  throw new ApiError(
    409,
    "CONFLICT",
    "The unfinalized Stripe Checkout Session could not be confirmed expired; settlement did not proceed.",
  );
}

/**
 * Protected payment initiation:
 * 1. Acquire a conditional booking-level claim/version lease.
 * 2. Create/reuse a Pending attempt while holding that claim.
 * 3. Revalidate and renew the claim immediately before Stripe creates a session.
 * 4. Consume the claim + persist the session atomically only if the claim is
 *    still valid and the booking is still eligible.
 * 5. If finalization loses to settlement/invalidation, expire the new Stripe
 *    session and fail closed without returning its checkout URL.
 */
export async function initiateStripeCheckout(
  input: InitiateStripeCheckoutInput,
  deps: PaymentInitiationDeps = defaultPaymentInitiationDeps,
): Promise<InitiateStripeCheckoutResult> {
  if (!isBookingEligibleForPayment(input.booking)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "Payment requires your own Confirmed, Completed booking with no verified successful payment.",
    );
  }

  const claimTime = deps.now();
  const claimToken = deps.createClaimToken();
  const claimedBooking = await deps.claimBookingPaymentInitiation(
    input.booking._id,
    input.customerId,
    {
      token: claimToken,
      claimedAt: claimTime,
      expiresAt: new Date(claimTime.getTime() + deps.claimLeaseMs),
    },
  );

  if (!claimedBooking) {
    throw new ApiError(
      409,
      "CONFLICT",
      "Payment for this booking cannot be initiated right now. It may already be paid or another payment initiation is in progress.",
    );
  }

  const claimVersion = claimedBooking.paymentCoordinationVersion ?? 0;
  let releaseClaimOnExit = true;
  let attemptCreatedByClaim = false;

  try {
    if (!isBookingEligibleForPayment(claimedBooking)) {
      throw new ApiError(
        409,
        "CONFLICT",
        "This booking is no longer eligible for payment.",
      );
    }

    let attempt: StoredPaymentAttemptDocument | null = null;
    let reusedExisting = false;
    let attemptFromIdempotencyKey = false;

    if (input.idempotencyKey) {
      attempt = await deps.findPaymentAttemptByIdempotencyKey(
        input.customerId,
        claimedBooking._id,
        input.idempotencyKey,
      );
      if (attempt) {
        reusedExisting = true;
        attemptFromIdempotencyKey = true;
      }
    }

    if (!attempt) {
      const pendingAttempt =
        await deps.findPendingStripePaymentAttemptByBookingId(
          claimedBooking._id,
        );
      if (
        pendingAttempt &&
        isReusablePendingStripeAttempt(pendingAttempt, claimedBooking._id)
      ) {
        attempt = pendingAttempt;
        reusedExisting = true;
      }
    }

    if (
      attempt &&
      !attemptFromIdempotencyKey &&
      !(attempt.providerSessionId && attempt.checkoutUrl)
    ) {
      const now = deps.now();
      const abandonedAttemptId = attempt._id;
      const failedAbandoned = await deps.markAttemptFailedBeforeSession(
        abandonedAttemptId,
        claimedBooking._id,
        {
          failedAt: now,
          updatedAt: now,
          verificationEvent: {
            eventType: "stripe_checkout_abandoned_before_session",
            processedAt: now.toISOString(),
            attemptId: abandonedAttemptId.toHexString(),
          },
        },
      );

      if (!failedAbandoned) {
        const latestAttempt =
          await deps.findPaymentAttemptById(abandonedAttemptId);
        if (latestAttempt?.attemptStatus === "Paid") {
          throw new ApiError(
            409,
            "CONFLICT",
            "Payment for this booking has already been confirmed.",
          );
        }
        if (latestAttempt?.attemptStatus !== "Failed") {
          throw new ApiError(
            409,
            "CONFLICT",
            "A pending payment attempt could not be safely recovered. Please retry.",
          );
        }
      }

      attempt = null;
      reusedExisting = false;
    }

    for (
      let rotation = 0;
      rotation <= MAX_CHECKOUT_ATTEMPT_ROTATIONS;
      rotation += 1
    ) {
      if (!attempt) {
        const now = deps.now();
        const internalTransactionId = `CPTX-${randomBytes(12).toString("hex")}`;

        try {
          attempt = await deps.createPaymentAttempt({
            internalTransactionId,
            bookingId: claimedBooking._id,
            customerId: input.customerId,
            managerId: claimedBooking.managerId,
            amount: claimedBooking.pricingSnapshot.totalAmount,
            currency: claimedBooking.pricingSnapshot.currency,
            provider: ACTIVE_PAYMENT_PROVIDER,
            attemptStatus: "Pending",
            initiatedAt: now,
            createdAt: now,
            updatedAt: now,
            ...(input.idempotencyKey
              ? { initiationIdempotencyKey: input.idempotencyKey }
              : {}),
          });
          attemptCreatedByClaim = true;
          attemptFromIdempotencyKey = false;
        } catch (error) {
          if (isDuplicateKeyError(error)) {
            let existing: StoredPaymentAttemptDocument | null = null;
            if (input.idempotencyKey) {
              existing = await deps.findPaymentAttemptByIdempotencyKey(
                input.customerId,
                claimedBooking._id,
                input.idempotencyKey,
              );
            }
            if (!existing) {
              existing =
                await deps.findPendingStripePaymentAttemptByBookingId(
                  claimedBooking._id,
                );
            }
            if (!existing) throw error;
            attempt = existing;
            reusedExisting = true;
            attemptCreatedByClaim = false;
            attemptFromIdempotencyKey = Boolean(input.idempotencyKey);
          } else {
            throw error;
          }
        }
      }

      if (!attempt) {
        throw new ApiError(
          409,
          "CONFLICT",
          "The payment attempt could not be created.",
        );
      }

      if (attempt.provider !== ACTIVE_PAYMENT_PROVIDER) {
        throw new ApiError(
          409,
          "CONFLICT",
          "This payment attempt is not eligible for Stripe checkout.",
        );
      }

      if (attempt.attemptStatus !== "Pending") {
        throw new ApiError(
          409,
          "CONFLICT",
          "This payment attempt is no longer pending.",
        );
      }

      if (attempt.providerSessionId && attempt.checkoutUrl) {
        const reconciliation =
          await deps.reconcilePendingCheckoutSession(attempt);

        if (reconciliation.action === "reuse") {
          if (
            !reconciliation.attempt.providerSessionId ||
            !reconciliation.attempt.checkoutUrl
          ) {
            throw new ApiError(
              409,
              "CONFLICT",
              "The existing Stripe Checkout Session is unavailable.",
            );
          }

          const released = await deps.releaseBookingPaymentInitiationClaim(
            claimedBooking._id,
            input.customerId,
            claimVersion,
            claimToken,
            deps.now(),
          );
          if (!released) {
            throw new ApiError(
              409,
              "CONFLICT",
              "Payment initiation claim is no longer valid. The booking may already be paid.",
            );
          }

          releaseClaimOnExit = false;
          return {
            attempt: reconciliation.attempt,
            descriptor: {
              checkoutUrl: reconciliation.attempt.checkoutUrl,
              providerSessionId: reconciliation.attempt.providerSessionId,
            },
            reusedExisting: true,
          };
        }

        if (reconciliation.action === "settled") {
          throw new ApiError(
            409,
            "CONFLICT",
            "Payment for this booking has already been confirmed.",
          );
        }

        if (reconciliation.action === "not_paid") {
          throw new ApiError(
            409,
            "CONFLICT",
            "Stripe Checkout is complete but payment is not confirmed yet. Wait for Stripe confirmation and try again.",
          );
        }

        if (reconciliation.action === "unavailable") {
          throw new UpstreamServiceError(
            "Stripe Checkout could not be verified. The existing payment attempt remains pending and no replacement session was created.",
            {
              code: "NETWORK_ERROR",
              stage: "stripe.checkout_session_retrieve",
            },
          );
        }

        attempt = null;
        reusedExisting = false;
        attemptCreatedByClaim = false;
        attemptFromIdempotencyKey = false;
        continue;
      }

      const attemptAmountMinorUnits = parseBdtToMinorUnits(
        attempt.amount.toString(),
      );
      if (attemptAmountMinorUnits === null) {
        throw new ApiError(
          409,
          "CONFLICT",
          "The payment attempt amount is outside the supported Stripe BDT range.",
        );
      }

      // Revalidate and extend the exact claim immediately before the external
      // Stripe call. This write serializes with settlement on the booking doc.
      const renewNow = deps.now();
      const renewed = await deps.renewBookingPaymentInitiationClaim(
        claimedBooking._id,
        input.customerId,
        claimVersion,
        claimToken,
        renewNow,
        new Date(renewNow.getTime() + deps.claimLeaseMs),
      );
      if (!renewed) {
        if (attemptCreatedByClaim) {
          await deps.markAttemptFailedBeforeSession(
            attempt._id,
            claimedBooking._id,
            {
              failedAt: renewNow,
              updatedAt: renewNow,
              verificationEvent: {
                eventType: "stripe_checkout_claim_invalidated_before_session",
                processedAt: renewNow.toISOString(),
                attemptId: attempt._id.toHexString(),
              },
            },
          );
        }
        throw new ApiError(
          409,
          "CONFLICT",
          "Payment initiation claim is no longer valid. No Stripe Checkout Session was created.",
        );
      }

      const stripeSession = await deps.createCheckoutSession({
        attemptId: attempt._id.toHexString(),
        internalTransactionId: attempt.internalTransactionId,
        bookingId: claimedBooking._id.toHexString(),
        bookingReference: claimedBooking.bookingReference,
        customerId: input.customerId.toHexString(),
        managerId: claimedBooking.managerId.toHexString(),
        amountMinorUnits: attemptAmountMinorUnits,
        customerEmail: input.customerEmail,
        successUrl: input.successUrl,
        cancelUrl: input.cancelUrl,
      });

      const descriptor: PaymentCheckoutDescriptor = {
        checkoutUrl: stripeSession.checkoutUrl,
        providerSessionId: stripeSession.sessionId,
      };

      const attemptIdToFinalize = attempt._id;
      let finalizedAttempt: StoredPaymentAttemptDocument;
      try {
        const finalized = await deps.runTransaction(async (mongoSession) => {
          const finalizeNow = deps.now();
          const repoDeps = mongoSession ? { session: mongoSession } : undefined;
          const consumedBooking =
            await deps.consumeBookingPaymentInitiationClaim(
              claimedBooking._id,
              input.customerId,
              claimVersion,
              claimToken,
              finalizeNow,
              repoDeps,
            );
          if (!consumedBooking) {
            throw new ApiError(
              409,
              "CONFLICT",
              "Payment initiation claim was invalidated before the Stripe Checkout Session could be finalized.",
            );
          }

          const updatedAttempt = await deps.setProviderCheckoutSession(
            attemptIdToFinalize,
            claimedBooking._id,
            descriptor.providerSessionId,
            descriptor.checkoutUrl,
            finalizeNow,
            repoDeps,
          );
          if (!updatedAttempt) {
            throw new ApiError(
              409,
              "CONFLICT",
              "The payment attempt could not be finalized.",
            );
          }

          return updatedAttempt;
        });

        finalizedAttempt = finalized;
      } catch (finalizeError) {
        try {
          await establishCleanupOwnership(
            attempt,
            descriptor.providerSessionId,
            claimVersion,
            claimToken,
            deps,
          );
          await expireUnfinalizedCheckoutSession(
            attempt,
            descriptor.providerSessionId,
            "stripe_checkout_unfinalized_session_expired",
            deps,
          );
        } catch (cleanupError) {
          releaseClaimOnExit = false;
          throw cleanupError;
        }

        if (
          finalizeError instanceof ApiError ||
          finalizeError instanceof UpstreamServiceError
        ) {
          throw finalizeError;
        }
        throw new UpstreamServiceError(
          "Stripe Checkout Session could not be finalized after claim validation.",
          {
            code: "PERSISTENCE_FAILED",
            stage: "payment.session_persist",
          },
        );
      }

      releaseClaimOnExit = false;
      return {
        attempt: finalizedAttempt,
        descriptor,
        reusedExisting,
      };
    }

    throw new ApiError(
      409,
      "CONFLICT",
      "The payment attempt could not be prepared. Please try again.",
    );
  } finally {
    if (releaseClaimOnExit) {
      try {
        await deps.releaseBookingPaymentInitiationClaim(
          claimedBooking._id,
          input.customerId,
          claimVersion,
          claimToken,
          deps.now(),
        );
      } catch {
        // Claim release is best-effort on failure paths; the lease expiry still
        // bounds any lock left by a failed cleanup.
      }
    }
  }
}
