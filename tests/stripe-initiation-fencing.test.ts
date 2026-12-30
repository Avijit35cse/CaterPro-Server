import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, MongoServerError, ObjectId } from "mongodb";
import type Stripe from "stripe";
import type { ClientSession } from "mongodb";
import {
  initiateStripeCheckout,
  type InitiateStripeCheckoutInput,
  type PaymentInitiationDeps,
} from "../src/modules/payments/payment-initiation.service.js";
import type {
  BookingPaymentInitiationClaimDocument,
  StoredBookingDocument,
} from "../src/modules/bookings/booking.types.js";
import type {
  PaymentAttemptInsertDocument,
  StoredPaymentAttemptDocument,
} from "../src/modules/payments/payment-attempt.types.js";
import type { MarkPendingPaymentAttemptFailedUpdate } from "../src/modules/payments/payment-attempt.repository.js";
import { isBookingEligibleForPayment } from "../src/modules/payments/payment-rules.js";
import { ApiError, UpstreamServiceError } from "../src/utils/api-error.js";

const BOOKING_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const CUSTOMER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const MANAGER_ID = new ObjectId("cccccccccccccccccccccccc");
const ATTEMPT_A = new ObjectId("dddddddddddddddddddddddd");
const BOOKING_REFERENCE = "CPBK-2026-0001";
const NOW = new Date("2026-12-30T12:00:00.000Z");
const OLD = new Date("2026-12-29T12:00:00.000Z");

interface FakeState {
  booking: StoredBookingDocument;
  attempts: Map<string, StoredPaymentAttemptDocument>;
  sessions: Map<string, Stripe.Checkout.Session>;
  sessionsByInternalTransactionId: Map<string, string>;
  now: Date;
  createSessionCalls: number;
  expireCalls: number;
  retrieveCalls: number;
  transactionAttempts: number;
  lastTransactionSession?: ClientSession;
  consumeSessions: Array<ClientSession | undefined>;
  persistSessions: Array<ClientSession | undefined>;
  expireError?: UpstreamServiceError;
  retrieveError?: UpstreamServiceError;
  failCreateError?: UpstreamServiceError;
  expireLeavesSessionOpen?: boolean;
  injectCommitConflictOnce?: boolean;
  onAfterCreateSession?: (
    attempt: StoredPaymentAttemptDocument,
  ) => Promise<void> | void;
  onAfterCreateAttempt?: (
    attempt: StoredPaymentAttemptDocument,
  ) => Promise<void> | void;
}

function createBooking(
  overrides: Partial<StoredBookingDocument> = {},
): StoredBookingDocument {
  return {
    _id: BOOKING_ID,
    bookingReference: BOOKING_REFERENCE,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    bookingStatus: "Confirmed",
    eventProgress: "Completed",
    bookingPaymentOutcome: "Awaiting Payment",
    pricingSnapshot: {
      totalAmount: Decimal128.fromString("12500.50"),
      currency: "BDT",
    },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as unknown as StoredBookingDocument;
}

function createAttempt(
  id: ObjectId,
  internalTransactionId: string,
  options: {
    status?: StoredPaymentAttemptDocument["attemptStatus"];
    providerSessionId?: string;
    checkoutUrl?: string;
  } = {},
): StoredPaymentAttemptDocument {
  return {
    _id: id,
    internalTransactionId,
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    amount: Decimal128.fromString("12500.50"),
    currency: "BDT",
    provider: "Stripe",
    attemptStatus: options.status ?? "Pending",
    ...(options.providerSessionId
      ? { providerSessionId: options.providerSessionId }
      : {}),
    ...(options.checkoutUrl ? { checkoutUrl: options.checkoutUrl } : {}),
    initiatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as StoredPaymentAttemptDocument;
}

function createState(bookingOverrides: Partial<StoredBookingDocument> = {}): FakeState {
  return {
    booking: createBooking(bookingOverrides),
    attempts: new Map(),
    sessions: new Map(),
    sessionsByInternalTransactionId: new Map(),
    now: new Date(NOW.getTime()),
    createSessionCalls: 0,
    expireCalls: 0,
    retrieveCalls: 0,
    transactionAttempts: 0,
    consumeSessions: [],
    persistSessions: [],
  };
}

function withoutPaymentInitiationClaim(
  booking: StoredBookingDocument,
): StoredBookingDocument {
  const copy = { ...booking } as StoredBookingDocument & {
    paymentInitiationClaim?: BookingPaymentInitiationClaimDocument;
  };
  delete copy.paymentInitiationClaim;
  return copy;
}

function markBookingPaid(state: FakeState): StoredBookingDocument | null {
  const booking = state.booking;
  if (!isBookingEligibleForPayment(booking)) return null;

  state.booking = {
    ...withoutPaymentInitiationClaim(booking),
    paymentCoordinationVersion:
      (booking.paymentCoordinationVersion ?? 0) + 1,
    bookingPaymentOutcome: "Paid",
    verifiedPayment: {
      paymentAttemptId: ATTEMPT_A,
      amount: Decimal128.fromString("12500.50"),
      verifiedAt: state.now,
    },
    updatedAt: state.now,
  } as StoredBookingDocument;
  return state.booking;
}

function claimMatches(
  booking: StoredBookingDocument,
  expectedVersion: number,
  token: string,
  now: Date,
): boolean {
  const claim = booking.paymentInitiationClaim;
  return Boolean(
    claim &&
      claim.token === token &&
      claim.expiresAt.getTime() > now.getTime() &&
      booking.paymentCoordinationVersion === expectedVersion,
  );
}

function createDeps(state: FakeState): PaymentInitiationDeps {
  return {
    now: () => new Date(state.now.getTime()),
    claimLeaseMs: 60_000,
    createClaimToken: () => `claim-${state.booking.paymentCoordinationVersion ?? 0}-${state.createSessionCalls}`,
    claimBookingPaymentInitiation: async (bookingId, customerId, claim) => {
      const booking = state.booking;
      if (
        !booking._id.equals(bookingId) ||
        !booking.customerId.equals(customerId) ||
        !isBookingEligibleForPayment(booking)
      ) {
        return null;
      }
      const existing = booking.paymentInitiationClaim;
      if (existing && existing.expiresAt.getTime() > claim.claimedAt.getTime()) {
        return null;
      }
      state.booking = {
        ...booking,
        paymentCoordinationVersion:
          (booking.paymentCoordinationVersion ?? 0) + 1,
        paymentInitiationClaim: {
          token: claim.token,
          claimedAt: claim.claimedAt,
          expiresAt: claim.expiresAt,
        },
      } as StoredBookingDocument;
      return state.booking;
    },
    renewBookingPaymentInitiationClaim: async (
      bookingId,
      customerId,
      expectedVersion,
      token,
      now,
      expiresAt,
    ) => {
      const booking = state.booking;
      if (
        !booking._id.equals(bookingId) ||
        !booking.customerId.equals(customerId) ||
        !isBookingEligibleForPayment(booking) ||
        !claimMatches(booking, expectedVersion, token, now)
      ) {
        return null;
      }
      state.booking = {
        ...booking,
        paymentInitiationClaim: {
          ...booking.paymentInitiationClaim!,
          expiresAt,
        },
      } as StoredBookingDocument;
      return state.booking;
    },
    releaseBookingPaymentInitiationClaim: async (
      bookingId,
      customerId,
      expectedVersion,
      token,
      now,
    ) => {
      const booking = state.booking;
      if (
        !booking._id.equals(bookingId) ||
        !booking.customerId.equals(customerId) ||
        !isBookingEligibleForPayment(booking) ||
        !claimMatches(booking, expectedVersion, token, now)
      ) {
        return null;
      }
      state.booking = {
        ...withoutPaymentInitiationClaim(booking),
        paymentCoordinationVersion:
          (booking.paymentCoordinationVersion ?? 0) + 1,
      } as StoredBookingDocument;
      return state.booking;
    },
    consumeBookingPaymentInitiationClaim: async (
      bookingId,
      customerId,
      expectedVersion,
      token,
      now,
      repoDeps,
    ) => {
      state.consumeSessions.push(repoDeps?.session);
      const booking = state.booking;
      if (
        !booking._id.equals(bookingId) ||
        !booking.customerId.equals(customerId) ||
        !isBookingEligibleForPayment(booking) ||
        !claimMatches(booking, expectedVersion, token, now)
      ) {
        return null;
      }
      state.booking = {
        ...withoutPaymentInitiationClaim(booking),
        paymentCoordinationVersion:
          (booking.paymentCoordinationVersion ?? 0) + 1,
      } as StoredBookingDocument;
      return state.booking;
    },
    findBookingById: async (bookingId) =>
      state.booking._id.equals(bookingId) ? state.booking : null,
    reserveBookingPaymentInitiationClaimForCleanup: async (
      bookingId,
      customerId,
      expectedVersion,
      token,
      expiresAt,
    ) => {
      const booking = state.booking;
      if (
        !booking._id.equals(bookingId) ||
        !booking.customerId.equals(customerId) ||
        !isBookingEligibleForPayment(booking) ||
        booking.paymentCoordinationVersion !== expectedVersion ||
        booking.paymentInitiationClaim?.token !== token
      ) {
        return null;
      }
      state.booking = {
        ...booking,
        paymentInitiationClaim: {
          ...booking.paymentInitiationClaim!,
          expiresAt,
        },
      } as StoredBookingDocument;
      return state.booking;
    },
    findPaymentAttemptByIdempotencyKey: async (
      customerId,
      bookingId,
      key,
    ) =>
      [...state.attempts.values()].find(
        (attempt) =>
          attempt.customerId.equals(customerId) &&
          attempt.bookingId.equals(bookingId) &&
          attempt.initiationIdempotencyKey === key,
      ) ?? null,
    findPaymentAttemptById: async (attemptId) =>
      state.attempts.get(attemptId.toHexString()) ?? null,
    findPendingStripePaymentAttemptByBookingId: async (bookingId) =>
      [...state.attempts.values()].find(
        (attempt) =>
          attempt.bookingId.equals(bookingId) &&
          attempt.provider === "Stripe" &&
          attempt.attemptStatus === "Pending",
      ) ?? null,
    createPaymentAttempt: async (input: PaymentAttemptInsertDocument) => {
      const pendingExists = [...state.attempts.values()].some(
        (attempt) =>
          attempt.bookingId.equals(input.bookingId) &&
          attempt.provider === "Stripe" &&
          attempt.attemptStatus === "Pending",
      );
      if (pendingExists) {
        throw new MongoServerError({
          message: "E11000 duplicate pending index",
          code: 11000,
        });
      }
      const attempt = {
        _id: new ObjectId(),
        ...input,
      } as unknown as StoredPaymentAttemptDocument;
      state.attempts.set(attempt._id.toHexString(), attempt);
      await state.onAfterCreateAttempt?.(attempt);
      return attempt;
    },
    markAttemptFailedBeforeSession: async (
      attemptId,
      bookingId,
      update: MarkPendingPaymentAttemptFailedUpdate,
    ) => {
      const existing = state.attempts.get(attemptId.toHexString());
      if (
        !existing ||
        !existing.bookingId.equals(bookingId) ||
        existing.provider !== "Stripe" ||
        existing.attemptStatus !== "Pending" ||
        existing.providerSessionId ||
        existing.checkoutUrl
      ) {
        return null;
      }
      const updated = {
        ...existing,
        attemptStatus: "Failed",
        failedAt: update.failedAt,
        updatedAt: update.updatedAt,
        verificationEvents: [
          ...(existing.verificationEvents ?? []),
          ...(update.verificationEvent ? [update.verificationEvent] : []),
        ],
      } as StoredPaymentAttemptDocument;
      state.attempts.set(attemptId.toHexString(), updated);
      return updated;
    },
    setProviderCheckoutSession: async (
      attemptId,
      bookingId,
      providerSessionId,
      checkoutUrl,
      updatedAt,
      repoDeps,
    ) => {
      state.persistSessions.push(repoDeps?.session);
      const existing = state.attempts.get(attemptId.toHexString());
      if (
        !existing ||
        existing.bookingId.equals(bookingId) === false ||
        existing.provider !== "Stripe" ||
        existing.attemptStatus !== "Pending"
      ) {
        return null;
      }
      const updated = {
        ...existing,
        providerSessionId,
        checkoutUrl,
        updatedAt,
      } as StoredPaymentAttemptDocument;
      state.attempts.set(attemptId.toHexString(), updated);
      return updated;
    },
    createCheckoutSession: async (input) => {
      state.createSessionCalls += 1;
      if (state.failCreateError) throw state.failCreateError;

      const existingSessionId = state.sessionsByInternalTransactionId.get(
        input.internalTransactionId,
      );
      if (existingSessionId) {
        return {
          sessionId: existingSessionId,
          checkoutUrl: `https://checkout.stripe.com/c/pay/${existingSessionId}`,
        };
      }

      const sessionId = `cs_test_init_${state.createSessionCalls}`;
      const session = {
        id: sessionId,
        object: "checkout.session",
        mode: "payment",
        status: "open",
        payment_status: "unpaid",
        amount_total: input.amountMinorUnits,
        currency: "bdt",
        client_reference_id: input.internalTransactionId,
        metadata: {
          attemptId: input.attemptId,
          internalTransactionId: input.internalTransactionId,
          bookingId: input.bookingId,
          bookingReference: input.bookingReference,
          customerId: input.customerId,
          managerId: input.managerId,
        },
        payment_method_types: ["card"],
      } as unknown as Stripe.Checkout.Session;
      state.sessions.set(sessionId, session);
      state.sessionsByInternalTransactionId.set(
        input.internalTransactionId,
        sessionId,
      );
      const attempt = state.attempts.get(input.attemptId);
      if (attempt) await state.onAfterCreateSession?.(attempt);
      return {
        sessionId,
        checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      };
    },
    retrieveCheckoutSession: async (sessionId) => {
      state.retrieveCalls += 1;
      if (state.retrieveError) throw state.retrieveError;
      const session = state.sessions.get(sessionId);
      if (!session) throw new Error(`missing fake Stripe session ${sessionId}`);
      return { ...session };
    },
    expireCheckoutSession: async (sessionId) => {
      state.expireCalls += 1;
      if (state.expireError) throw state.expireError;
      const session = state.sessions.get(sessionId);
      if (!session) throw new Error(`missing fake Stripe session ${sessionId}`);
      if (session.status === "open" && !state.expireLeavesSessionOpen) {
        const expired = {
          ...session,
          status: "expired",
          payment_status: "unpaid",
        } as Stripe.Checkout.Session;
        state.sessions.set(sessionId, expired);
        return { ...expired };
      }
      return { ...session };
    },
    reconcilePendingCheckoutSession: async (attempt) => {
      const session = attempt.providerSessionId
        ? state.sessions.get(attempt.providerSessionId)
        : undefined;
      if (session?.status === "open") {
        return { action: "reuse", attempt };
      }
      return { action: "unavailable" };
    },
    runTransaction: async (operation) => {
      const transactionSession = {
        id: "fake-mongo-transaction-session",
      } as unknown as ClientSession;
      state.lastTransactionSession = transactionSession;
      const maxAttempts = state.injectCommitConflictOnce ? 2 : 1;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        state.transactionAttempts += 1;
        const bookingSnapshot = state.booking;
        const attemptsSnapshot = new Map(state.attempts);
        try {
          const result = await operation(transactionSession);
          if (state.injectCommitConflictOnce) {
            // Simulate a commit-time write conflict: roll back this callback's
            // transaction writes, apply a concurrent settlement invalidation,
            // then let the caller retry the callback with the same session.
            state.injectCommitConflictOnce = false;
            state.booking = bookingSnapshot;
            state.attempts = attemptsSnapshot;
            markBookingPaid(state);
            continue;
          }
          return result;
        } catch (error) {
          state.booking = bookingSnapshot;
          state.attempts = attemptsSnapshot;
          throw error;
        }
      }

      throw new Error("fake transaction retry limit exceeded");
    },
  };
}

function initiationInput(
  state: FakeState,
  overrides: Partial<InitiateStripeCheckoutInput> = {},
): InitiateStripeCheckoutInput {
  return {
    booking: state.booking,
    customerId: CUSTOMER_ID,
    customerEmail: "customer@example.test",
    amountMinorUnits: 1_250_050,
    successUrl: "https://client.example.test/payment/returned",
    cancelUrl: "https://client.example.test/payment/cancelled",
    ...overrides,
  };
}

function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409;
}

test("stale initiation after settlement Paid creates no attempt/session and returns no checkout URL", async () => {
  const state = createState();
  const staleBookingSnapshot = state.booking;
  markBookingPaid(state);

  await assert.rejects(
    () =>
      initiateStripeCheckout(
        initiationInput(state, { booking: staleBookingSnapshot }),
        createDeps(state),
      ),
    isConflict,
  );

  assert.equal(state.createSessionCalls, 0);
  assert.equal(state.attempts.size, 0);
  assert.equal(state.sessions.size, 0);
  assert.equal(state.booking.bookingPaymentOutcome, "Paid");
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("settlement invalidates a claimed initiation during Stripe session creation; session expires and is not returned", async () => {
  const state = createState();
  state.onAfterCreateSession = () => {
    markBookingPaid(state);
  };

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), createDeps(state)),
    isConflict,
  );

  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.expireCalls, 1);
  const sessions = [...state.sessions.values()];
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.status, "expired");
  assert.equal(
    [...state.attempts.values()].every(
      (attempt) => attempt.attemptStatus === "Failed",
    ),
    true,
  );
  assert.equal(state.booking.bookingPaymentOutcome, "Paid");
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("settlement after claim but before Stripe creation is caught by pre-create renewal and creates no session", async () => {
  const state = createState();
  state.onAfterCreateAttempt = () => {
    markBookingPaid(state);
  };

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), createDeps(state)),
    isConflict,
  );

  assert.equal(state.createSessionCalls, 0);
  assert.equal(state.expireCalls, 0);
  assert.equal(state.sessions.size, 0);
  assert.equal(
    [...state.attempts.values()].some(
      (attempt) => attempt.attemptStatus === "Pending",
    ),
    false,
  );
  assert.equal(state.booking.bookingPaymentOutcome, "Paid");
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("concurrent initiation requests create one claim and at most one active Checkout Session", async () => {
  const state = createState();
  let signalEntered!: () => void;
  let releaseCreate!: () => void;
  const enteredCreate = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const createBlocked = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  state.onAfterCreateSession = async () => {
    signalEntered();
    await createBlocked;
  };

  const deps = createDeps(state);
  const firstPromise = initiateStripeCheckout(initiationInput(state), deps);
  await enteredCreate;

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), deps),
    isConflict,
  );

  releaseCreate();
  const first = await firstPromise;

  assert.match(first.descriptor.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.expireCalls, 0);
  assert.equal(state.attempts.size, 1);
  assert.equal(state.sessions.size, 1);
  assert.equal([...state.sessions.values()][0]?.status, "open");
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("an expired abandoned claim is recoverable and its no-session pending attempt is failed before a fresh session", async () => {
  const expiredClaim: BookingPaymentInitiationClaimDocument = {
    token: "expired-claim",
    claimedAt: OLD,
    expiresAt: new Date(OLD.getTime() + 60_000),
  };
  const oldAttempt = createAttempt(
    new ObjectId("eeeeeeeeeeeeeeeeeeeeeeee"),
    "CPTX-expired-abandoned-attempt",
  );
  const state = createState({
    paymentCoordinationVersion: 1,
    paymentInitiationClaim: expiredClaim,
  });
  state.attempts.set(oldAttempt._id.toHexString(), oldAttempt);

  const result = await initiateStripeCheckout(
    initiationInput(state),
    createDeps(state),
  );

  assert.match(result.descriptor.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.attempts.get(oldAttempt._id.toHexString())?.attemptStatus, "Failed");
  const liveAttempts = [...state.attempts.values()].filter(
    (attempt) => attempt.attemptStatus === "Pending",
  );
  assert.equal(liveAttempts.length, 1);
  assert.equal(liveAttempts[0]?.providerSessionId, result.descriptor.providerSessionId);
  assert.equal(state.sessions.get(result.descriptor.providerSessionId)?.status, "open");
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("Stripe expire failure after claim invalidation fails closed with no checkout URL or cleanup success claim", async () => {
  const state = createState();
  state.expireError = new UpstreamServiceError(
    "Stripe Checkout Session could not be expired.",
    { code: "NETWORK_ERROR", stage: "stripe.checkout_session_expire" },
  );
  state.onAfterCreateSession = () => {
    markBookingPaid(state);
  };

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), createDeps(state)),
    (error: unknown) => error instanceof UpstreamServiceError,
  );

  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.expireCalls, 1);
  const session = [...state.sessions.values()][0];
  assert.equal(session?.status, "open");
  assert.equal(
    [...state.attempts.values()][0]?.attemptStatus,
    "Pending",
  );
});

test("Stripe retrieval failure during cleanup fails closed without returning a checkout URL", async () => {
  const state = createState();
  state.retrieveError = new UpstreamServiceError(
    "Stripe Checkout Session could not be retrieved.",
    { code: "NETWORK_ERROR", stage: "stripe.checkout_session_retrieve" },
  );
  state.onAfterCreateSession = () => {
    markBookingPaid(state);
  };

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), createDeps(state)),
    (error: unknown) => error instanceof UpstreamServiceError,
  );

  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.expireCalls, 0);
  assert.equal([...state.sessions.values()][0]?.status, "open");
  assert.equal(
    [...state.attempts.values()][0]?.attemptStatus,
    "Pending",
  );
});

test("expire response alone is not trusted; sessions still open after expire are not finalized", async () => {
  const state = createState();
  state.expireLeavesSessionOpen = true;
  state.onAfterCreateSession = () => {
    markBookingPaid(state);
  };

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), createDeps(state)),
    isConflict,
  );

  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.expireCalls, 1);
  assert.equal([...state.sessions.values()][0]?.status, "open");
  assert.equal(
    [...state.attempts.values()][0]?.attemptStatus,
    "Pending",
  );
});

test("a failed initiation releases its claim and a retry recovers without duplicate active sessions", async () => {
  const state = createState();
  state.failCreateError = new UpstreamServiceError(
    "Stripe Checkout could not be created.",
    { code: "NETWORK_ERROR", stage: "stripe.checkout_session_create" },
  );
  const deps = createDeps(state);

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), deps),
    (error: unknown) => error instanceof UpstreamServiceError,
  );

  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.sessions.size, 0);
  assert.equal(state.booking.paymentInitiationClaim, undefined);
  const firstAttempt = [...state.attempts.values()][0];
  assert.equal(firstAttempt?.attemptStatus, "Pending");

  delete state.failCreateError;
  const retry = await initiateStripeCheckout(initiationInput(state), deps);

  assert.equal(state.createSessionCalls, 2);
  assert.equal(state.sessions.size, 1);
  assert.equal(state.sessions.get(retry.descriptor.providerSessionId)?.status, "open");
  assert.equal(state.attempts.get(firstAttempt!._id.toHexString())?.attemptStatus, "Failed");
  const pendingAttempts = [...state.attempts.values()].filter(
    (attempt) => attempt.attemptStatus === "Pending",
  );
  assert.equal(pendingAttempts.length, 1);
  assert.equal(pendingAttempts[0]?.providerSessionId, retry.descriptor.providerSessionId);
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("stale cleanup after lease-expiry idempotent retry leaves the newer finalized session untouched", async () => {
  const state = createState();
  let signalR1Created!: () => void;
  let releaseR1!: () => void;
  const r1Created = new Promise<void>((resolve) => {
    signalR1Created = resolve;
  });
  const r1Blocked = new Promise<void>((resolve) => {
    releaseR1 = resolve;
  });

  state.onAfterCreateSession = async () => {
    signalR1Created();
    await r1Blocked;
  };

  const deps = createDeps(state);
  const idempotencyKey = "idempotent-lease-retry-key";
  const r1Promise = initiateStripeCheckout(
    initiationInput(state, { idempotencyKey }),
    deps,
  );
  await r1Created;

  // R1's lease has expired while it is still waiting before finalization.
  state.now = new Date(state.now.getTime() + 120_000);

  // R2 uses the same key, reuses the same attempt and Stripe idempotently
  // returns the same session S1, which R2 successfully finalizes.
  const r2 = await initiateStripeCheckout(
    initiationInput(state, { idempotencyKey }),
    deps,
  );

  releaseR1();
  await assert.rejects(() => r1Promise, isConflict);

  const sessionId = r2.descriptor.providerSessionId;
  const sharedAttempt = [...state.attempts.values()][0];
  assert.equal(state.createSessionCalls, 2);
  assert.equal(state.sessions.size, 1);
  assert.equal(
    state.sessionsByInternalTransactionId.size,
    1,
  );
  assert.equal(state.sessions.get(sessionId)?.status, "open");
  assert.equal(r2.descriptor.checkoutUrl, `https://checkout.stripe.com/c/pay/${sessionId}`);
  assert.equal(state.expireCalls, 0);
  assert.equal(state.attempts.size, 1);
  assert.equal(sharedAttempt?.attemptStatus, "Pending");
  assert.equal(sharedAttempt?.providerSessionId, sessionId);
  assert.equal(sharedAttempt?.checkoutUrl, r2.descriptor.checkoutUrl);
  assert.equal(state.booking.paymentInitiationClaim, undefined);
});

test("claim consumption and attempt session persistence receive the same transaction session", async () => {
  const state = createState();

  const result = await initiateStripeCheckout(
    initiationInput(state),
    createDeps(state),
  );

  assert.match(result.descriptor.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  assert.ok(state.lastTransactionSession);
  assert.equal(state.consumeSessions.length, 1);
  assert.equal(state.persistSessions.length, 1);
  assert.equal(state.consumeSessions[0], state.lastTransactionSession);
  assert.equal(state.persistSessions[0], state.lastTransactionSession);
  assert.equal(state.consumeSessions[0], state.persistSessions[0]);
});

test("transaction callback retry after a simulated commit conflict rechecks claim invalidation and fails closed", async () => {
  const state = createState();
  state.injectCommitConflictOnce = true;

  await assert.rejects(
    () => initiateStripeCheckout(initiationInput(state), createDeps(state)),
    isConflict,
  );

  assert.equal(state.transactionAttempts, 2);
  assert.equal(state.createSessionCalls, 1);
  assert.equal(state.expireCalls, 1);
  assert.equal(state.sessions.size, 1);
  assert.equal([...state.sessions.values()][0]?.status, "expired");
  assert.equal(state.attempts.size, 1);
  assert.equal([...state.attempts.values()][0]?.attemptStatus, "Failed");
  assert.equal(state.booking.bookingPaymentOutcome, "Paid");
  assert.equal(state.booking.paymentInitiationClaim, undefined);
  assert.equal(state.consumeSessions.length, 2);
  assert.equal(state.consumeSessions[0], state.consumeSessions[1]);
});
