import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, MongoServerError, ObjectId } from "mongodb";
import type Stripe from "stripe";
import type { ClientSession } from "mongodb";
import {
  reconcilePendingStripeCheckoutSession,
  type StripePendingReconciliationDeps,
} from "../src/modules/payments/payment-verification.service.js";
import type { StoredPaymentAttemptDocument } from "../src/modules/payments/payment-attempt.types.js";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";
import type {
  StripeWebhookEventInsertDocument,
  StoredStripeWebhookEventDocument,
} from "../src/modules/payments/stripe-webhook-event.types.js";
import type {
  MarkPendingPaymentAttemptFailedUpdate,
  MarkPendingPaymentAttemptPaidUpdate,
} from "../src/modules/payments/payment-attempt.repository.js";
import type { MarkBookingPaidByVerifiedAttemptUpdate } from "../src/modules/bookings/booking.repository.js";
import type { SystemNotificationInput } from "../src/modules/notifications/notification.service.js";
import { UpstreamServiceError } from "../src/utils/api-error.js";

const ATTEMPT_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const BOOKING_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const CUSTOMER_ID = new ObjectId("cccccccccccccccccccccccc");
const MANAGER_ID = new ObjectId("dddddddddddddddddddddddd");
const INTERNAL_TRANSACTION_ID = "CPTX-0123456789abcdef0123456789ab";
const BOOKING_REFERENCE = "CPBK-2026-0001";
const NOW = new Date("2026-12-30T12:00:00.000Z");
const OLD_UPDATED_AT = new Date("2026-12-28T12:00:00.000Z");

interface FakeState {
  attempts: Map<string, StoredPaymentAttemptDocument>;
  bookings: Map<string, StoredBookingDocument>;
  events: Map<string, StripeWebhookEventInsertDocument>;
  notifications: SystemNotificationInput[];
  retrieveCalls: number;
  markFailedCalls: number;
}

function createState(
  overrides: { attemptUpdatedAt?: Date; attemptStatus?: StoredPaymentAttemptDocument["attemptStatus"] } = {},
): FakeState {
  const attempt = {
    _id: ATTEMPT_ID,
    internalTransactionId: INTERNAL_TRANSACTION_ID,
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    amount: Decimal128.fromString("12500.50"),
    currency: "BDT",
    provider: "Stripe",
    providerSessionId: "cs_test_123",
    checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
    attemptStatus: overrides.attemptStatus ?? "Pending",
    ...(overrides.attemptStatus === "Failed" ? { failedAt: NOW } : {}),
    initiatedAt: NOW,
    createdAt: NOW,
    updatedAt: overrides.attemptUpdatedAt ?? NOW,
  } as unknown as StoredPaymentAttemptDocument;

  const booking = {
    _id: BOOKING_ID,
    bookingReference: BOOKING_REFERENCE,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    bookingStatus: "Confirmed",
    eventProgress: "Completed",
    bookingPaymentOutcome: "Awaiting Payment",
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as StoredBookingDocument;

  return {
    attempts: new Map([[ATTEMPT_ID.toHexString(), attempt]]),
    bookings: new Map([[BOOKING_ID.toHexString(), booking]]),
    events: new Map(),
    notifications: [],
    retrieveCalls: 0,
    markFailedCalls: 0,
  };
}

function session(
  status: "open" | "complete" | "expired",
  paymentStatus: "paid" | "unpaid" | "no_payment_required",
  overrides: Record<string, unknown> = {},
): Stripe.Checkout.Session {
  return {
    id: "cs_test_123",
    object: "checkout.session",
    mode: "payment",
    status,
    payment_status: paymentStatus,
    amount_total: 1_250_050,
    currency: "bdt",
    client_reference_id: INTERNAL_TRANSACTION_ID,
    metadata: {
      attemptId: ATTEMPT_ID.toHexString(),
      internalTransactionId: INTERNAL_TRANSACTION_ID,
      bookingId: BOOKING_ID.toHexString(),
      bookingReference: BOOKING_REFERENCE,
      customerId: CUSTOMER_ID.toHexString(),
      managerId: MANAGER_ID.toHexString(),
    },
    payment_intent: "pi_test_123",
    payment_method_types: ["card"],
    ...overrides,
  } as unknown as Stripe.Checkout.Session;
}

function createDeps(
  state: FakeState,
  retrieve: (sessionId: string) => Promise<Stripe.Checkout.Session>,
  overrides: Partial<StripePendingReconciliationDeps> = {},
): StripePendingReconciliationDeps {
  let transactionQueue = Promise.resolve();
  return {
    retrieveCheckoutSession: async (sessionId) => {
      state.retrieveCalls += 1;
      return retrieve(sessionId);
    },
    expireCheckoutSession: async () => {
      throw new Error("Unexpected Stripe expire in reconciliation test default deps");
    },
    findEventById: async (eventId) => {
      const event = state.events.get(eventId);
      return event
        ? ({ ...event, _id: new ObjectId() } as StoredStripeWebhookEventDocument)
        : null;
    },
    insertEvent: async (input) => {
      await Promise.resolve();
      if (state.events.has(input.eventId)) {
        throw new MongoServerError({
          message: "E11000 duplicate key",
          code: 11000,
        });
      }
      state.events.set(input.eventId, input);
    },
    findAttemptById: async (attemptId) =>
      state.attempts.get(attemptId.toHexString()) ?? null,
    findPendingStripeAttemptsByBookingId: async (
      bookingId,
      excludeAttemptId,
    ) =>
      [...state.attempts.values()].filter(
        (attempt) =>
          attempt.bookingId.equals(bookingId) &&
          attempt.provider === "Stripe" &&
          attempt.attemptStatus === "Pending" &&
          (!excludeAttemptId || !attempt._id.equals(excludeAttemptId)),
      ),
    findBookingById: async (bookingId) =>
      state.bookings.get(bookingId.toHexString()) ?? null,
    markAttemptPaid: async (
      attemptId,
      update: MarkPendingPaymentAttemptPaidUpdate,
    ) => {
      const existing = state.attempts.get(attemptId.toHexString());
      if (
        !existing ||
        (existing.attemptStatus !== "Pending" &&
          existing.attemptStatus !== "Failed")
      ) {
        return null;
      }
      const updated = {
        ...existing,
        attemptStatus: "Paid",
        verifiedAt: update.verifiedAt,
        updatedAt: update.updatedAt,
        ...(update.verification ? { verification: update.verification } : {}),
        ...(update.providerTransactionId
          ? { providerTransactionId: update.providerTransactionId }
          : {}),
        ...(update.paymentMethod ? { paymentMethod: update.paymentMethod } : {}),
        ...(update.verificationEvent
          ? { verificationEvents: [update.verificationEvent] }
          : {}),
      } as StoredPaymentAttemptDocument;
      state.attempts.set(attemptId.toHexString(), updated);
      return updated;
    },
    markAttemptFailed: async (
      attemptId,
      update: MarkPendingPaymentAttemptFailedUpdate,
    ) => {
      state.markFailedCalls += 1;
      const existing = state.attempts.get(attemptId.toHexString());
      if (
        !existing ||
        existing.provider !== "Stripe" ||
        existing.attemptStatus !== "Pending"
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
    markBookingPaid: async (
      bookingId,
      update: MarkBookingPaidByVerifiedAttemptUpdate,
    ) => {
      const existing = state.bookings.get(bookingId.toHexString());
      if (
        !existing ||
        existing.bookingPaymentOutcome !== "Awaiting Payment" ||
        existing.verifiedPayment !== undefined
      ) {
        return null;
      }
      const updated = {
        ...existing,
        bookingPaymentOutcome: "Paid",
        verifiedPayment: update.verifiedPayment,
        updatedAt: update.updatedAt,
      } as StoredBookingDocument;
      state.bookings.set(bookingId.toHexString(), updated);
      return updated;
    },
    runTransaction: async (operation) => {
      const previous = transactionQueue;
      let release!: () => void;
      transactionQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        const attemptSnapshot = new Map(state.attempts);
        const bookingSnapshot = new Map(state.bookings);
        const eventSnapshot = new Map(state.events);
        try {
          return await operation(undefined as ClientSession | undefined);
        } catch (error) {
          state.attempts = attemptSnapshot;
          state.bookings = bookingSnapshot;
          state.events = eventSnapshot;
          throw error;
        }
      } finally {
        release();
      }
    },
    recordNotification: async (input) => {
      state.notifications.push(input);
    },
    ...overrides,
  };
}

test("an old Pending attempt with an open Stripe session is reused without failing or replacing it", async () => {
  const state = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
  const deps = createDeps(state, async () => session("open", "unpaid"));

  const result = await reconcilePendingStripeCheckoutSession(
    state.attempts.get(ATTEMPT_ID.toHexString())!,
    deps,
  );

  assert.equal(result.action, "reuse");
  assert.equal(state.retrieveCalls, 1);
  assert.equal(state.markFailedCalls, 0);
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("duplicate checkout initiation reuses one open Stripe session without creating another", async () => {
  const state = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
  const deps = createDeps(state, async () => session("open", "unpaid"));
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString())!;

  const first = await reconcilePendingStripeCheckoutSession(attempt, deps);
  const second = await reconcilePendingStripeCheckoutSession(attempt, deps);

  assert.equal(first.action, "reuse");
  assert.equal(second.action, "reuse");
  assert.equal(state.retrieveCalls, 2);
  assert.equal(state.markFailedCalls, 0);
  assert.equal(state.attempts.size, 1);
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("paid complete session with delayed webhook reconciles the existing attempt and booking", async () => {
  const state = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
  const deps = createDeps(state, async () => session("complete", "paid"));
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString())!;

  const result = await reconcilePendingStripeCheckoutSession(attempt, deps);

  assert.equal(result.action, "settled");
  assert.equal(result.outcome, "settled");
  assert.equal(state.markFailedCalls, 0);
  assert.equal(state.attempts.size, 1);
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Paid");
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.verification?.verifiedByBackend, true);
  assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Paid");
  assert.equal(state.events.size, 1);
  assert.equal(state.events.get("reconcile:cs_test_123")?.outcome, "settled");
  assert.equal(state.notifications.length, 1);
});

test("complete Checkout Session without paid status is not treated as Paid", async () => {
  const state = createState();
  const deps = createDeps(state, async () => session("complete", "unpaid"));

  const result = await reconcilePendingStripeCheckoutSession(
    state.attempts.get(ATTEMPT_ID.toHexString())!,
    deps,
  );

  assert.equal(result.action, "not_paid");
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("Stripe-confirmed expired session marks only the Pending attempt Failed", async () => {
  const state = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
  const deps = createDeps(state, async () => session("expired", "unpaid"));

  const result = await reconcilePendingStripeCheckoutSession(
    state.attempts.get(ATTEMPT_ID.toHexString())!,
    deps,
  );

  assert.equal(result.action, "expired");
  assert.equal(state.markFailedCalls, 1);
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString());
  assert.equal(attempt?.attemptStatus, "Failed");
  assert.ok(attempt?.failedAt);
  assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("Stripe retrieval failure leaves the attempt Pending and creates no replacement state", async () => {
  const state = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
  const deps = createDeps(state, async () => {
    throw new Error("stripe network unavailable");
  });

  const result = await reconcilePendingStripeCheckoutSession(
    state.attempts.get(ATTEMPT_ID.toHexString())!,
    deps,
  );

  assert.equal(result.action, "unavailable");
  assert.equal(state.retrieveCalls, 1);
  assert.equal(state.markFailedCalls, 0);
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("wrong session, amount, currency, or metadata correlation never expires or settles a pending attempt", async () => {
  const cases: Array<Partial<Stripe.Checkout.Session>> = [
    { id: "cs_test_other" },
    { amount_total: 1_250_051 },
    { currency: "usd" },
    { metadata: null },
    { payment_method_types: ["alipay"] },
  ];

  for (const override of cases) {
    const state = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
    const deps = createDeps(state, async () =>
      session("complete", "paid", override as Record<string, unknown>),
    );

    await assert.rejects(
      () =>
        reconcilePendingStripeCheckoutSession(
          state.attempts.get(ATTEMPT_ID.toHexString())!,
          deps,
        ),
      (error: unknown) => error instanceof UpstreamServiceError,
    );
    assert.equal(state.markFailedCalls, 0);
    assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
    assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
    assert.equal(state.events.size, 0);
    assert.equal(state.notifications.length, 0);
  }
});

test("a Failed attempt is not made Paid by pending reconciliation; delayed verified webhook owns that path", async () => {
  const expiredState = createState({ attemptUpdatedAt: OLD_UPDATED_AT });
  const expiredAttempt = await reconcilePendingStripeCheckoutSession(
    expiredState.attempts.get(ATTEMPT_ID.toHexString())!,
    createDeps(expiredState, async () => session("expired", "unpaid")),
  );
  assert.equal(expiredAttempt.action, "expired");

  const failedAttempt = expiredState.attempts.get(ATTEMPT_ID.toHexString())!;
  assert.equal(failedAttempt.attemptStatus, "Failed");

  await assert.rejects(
    () =>
      reconcilePendingStripeCheckoutSession(failedAttempt, {
        ...createDeps(expiredState, async () => session("complete", "paid")),
      }),
    (error: unknown) =>
      error instanceof Error &&
      /Only a Pending Stripe Checkout Session can be reconciled/i.test(error.message),
  );

  assert.equal(expiredState.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Failed");
  assert.equal(expiredState.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
});
