import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, MongoServerError, ObjectId } from "mongodb";
import type Stripe from "stripe";
import type { ClientSession } from "mongodb";
import {
  createStripeWebhookProcessor,
  type StripeWebhookProcessorDeps,
} from "../src/modules/payments/payment-verification.service.js";
import type {
  StoredPaymentAttemptDocument,
} from "../src/modules/payments/payment-attempt.types.js";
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
import {
  bookingPaymentAttemptsRouter,
  paymentAttemptsRouter,
  customerPaymentAttemptsRouter,
  managerPaymentAttemptsRouter,
  adminPaymentAttemptsRouter,
} from "../src/modules/payments/payment.routes.js";
import { ApiError, UpstreamServiceError } from "../src/utils/api-error.js";

const ATTEMPT_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const BOOKING_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const CUSTOMER_ID = new ObjectId("cccccccccccccccccccccccc");
const MANAGER_ID = new ObjectId("dddddddddddddddddddddddd");
const INTERNAL_TRANSACTION_ID = "CPTX-0123456789abcdef0123456789ab";
const BOOKING_REFERENCE = "CPBK-2026-0001";
const NOW = new Date("2026-12-30T12:00:00.000Z");

interface FakeState {
  attempts: Map<string, StoredPaymentAttemptDocument>;
  bookings: Map<string, StoredBookingDocument>;
  events: Map<string, StripeWebhookEventInsertDocument>;
  notifications: SystemNotificationInput[];
}

function createFakeState(): FakeState {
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
    attemptStatus: "Pending",
    initiatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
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
  };
}

function createDeps(
  state: FakeState,
  overrides: Partial<StripeWebhookProcessorDeps> = {},
): StripeWebhookProcessorDeps {
  let transactionQueue = Promise.resolve();
  return {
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
    findAttemptByProviderSessionId: async (providerSessionId) => {
      for (const attempt of state.attempts.values()) {
        if (attempt.providerSessionId === providerSessionId) return attempt;
      }
      return null;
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
    retrieveCheckoutSession: async () => {
      throw new Error("Unexpected Stripe retrieve in webhook test default deps");
    },
    expireCheckoutSession: async () => {
      throw new Error("Unexpected Stripe expire in webhook test default deps");
    },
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
        ...(update.providerSessionId
          ? { providerSessionId: update.providerSessionId }
          : {}),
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
        ...(update.verificationEvent
          ? {
              verificationEvents: [
                ...(existing.verificationEvents ?? []),
                update.verificationEvent,
              ],
            }
          : {}),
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
        existing.bookingStatus !== "Confirmed" ||
        existing.eventProgress !== "Completed" ||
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

function stripeSessionObject(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "cs_test_123",
    mode: "payment",
    payment_status: "paid",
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
  };
}

function stripeEvent(
  overrides: {
    id?: string;
    type?: string;
    object?: Record<string, unknown>;
  } = {},
): Stripe.Event {
  return {
    id: overrides.id ?? "evt_test_123",
    type: overrides.type ?? "checkout.session.completed",
    created: Math.floor(NOW.getTime() / 1000),
    livemode: false,
    data: {
      object: overrides.object ?? stripeSessionObject(),
    },
  } as unknown as Stripe.Event;
}

test("paid checkout.session.completed settles attempt and booking atomically and notifies once", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(stripeEvent());

  assert.deepEqual(result, { received: true, outcome: "settled" });
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString());
  const booking = state.bookings.get(BOOKING_ID.toHexString());
  assert.equal(attempt?.attemptStatus, "Paid");
  assert.equal(attempt?.providerTransactionId, "pi_test_123");
  assert.equal(attempt?.paymentMethod, "card");
  assert.equal(attempt?.verification?.verifiedByBackend, true);
  assert.equal(booking?.bookingPaymentOutcome, "Paid");
  assert.ok(booking?.verifiedPayment);
  assert.equal(state.events.size, 1);
  assert.equal(state.events.get("evt_test_123")?.outcome, "settled");
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0]?.eventType, "Payment Successful");
});

test("notification failure after committed settlement is sanitized and does not fail the webhook", async () => {
  const state = createFakeState();
  const logs: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };

  try {
    const processor = createStripeWebhookProcessor(
      createDeps(state, {
        recordNotification: async () => {
          throw new Error("sensitive-notification-detail");
        },
      }),
    );

    const first = await processor(stripeEvent());
    assert.deepEqual(first, { received: true, outcome: "settled" });
    assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Paid");
    assert.equal(
      state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
      "Paid",
    );
    assert.equal(state.events.get("evt_test_123")?.outcome, "settled");
    assert.equal(logs.length, 1);
    assert.match(
      logs[0] ?? "",
      /Payment notification failed after committed settlement/,
    );
    assert.equal(logs.join("\n").includes("sensitive-notification-detail"), false);

    const retry = await processor(stripeEvent());
    assert.deepEqual(retry, { received: true, outcome: "duplicate_event" });
  } finally {
    console.error = originalConsoleError;
  }
});

test("unpaid completed session is rejected without changing payment records", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(
    stripeEvent({
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );

  assert.deepEqual(result, { received: true, outcome: "ignored_unpaid" });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.notifications.length, 0);
  assert.equal(state.events.get("evt_test_123")?.outcome, "ignored_unpaid");
});

test("unknown event types do not mutate payment records", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(
    stripeEvent({ id: "evt_unsupported", type: "payment_intent.created" }),
  );

  assert.deepEqual(result, {
    received: true,
    outcome: "ignored_unsupported_event",
  });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.notifications.length, 0);
  assert.equal(state.events.get("evt_unsupported")?.outcome, "ignored_unsupported_event");
});

test("expired Checkout Session marks a Pending attempt Failed without changing booking or notifying", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(
    stripeEvent({
      id: "evt_expired",
      type: "checkout.session.expired",
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );

  assert.deepEqual(result, { received: true, outcome: "marked_failed" });
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString());
  assert.equal(attempt?.attemptStatus, "Failed");
  assert.ok(attempt?.failedAt);
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.notifications.length, 0);
  assert.equal(state.events.get("evt_expired")?.outcome, "marked_failed");

  const duplicate = await processor(
    stripeEvent({
      id: "evt_expired",
      type: "checkout.session.expired",
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );
  assert.deepEqual(duplicate, { received: true, outcome: "duplicate_event" });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Failed");
});

test("delayed valid paid completed webhook reconciles a legitimately expired attempt", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const expired = await processor(
    stripeEvent({
      id: "evt_expired_before_paid",
      type: "checkout.session.expired",
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );
  assert.deepEqual(expired, { received: true, outcome: "marked_failed" });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Failed");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );

  const settled = await processor(
    stripeEvent({
      id: "evt_delayed_paid",
      type: "checkout.session.completed",
      object: stripeSessionObject({ payment_status: "paid" }),
    }),
  );
  assert.deepEqual(settled, { received: true, outcome: "settled" });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Paid");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Paid",
  );
  assert.equal(state.notifications.length, 1);
  assert.equal(state.events.get("evt_delayed_paid")?.outcome, "settled");

  const replay = await processor(
    stripeEvent({
      id: "evt_delayed_paid",
      type: "checkout.session.completed",
      object: stripeSessionObject({ payment_status: "paid" }),
    }),
  );
  assert.deepEqual(replay, { received: true, outcome: "duplicate_event" });
  assert.equal(state.notifications.length, 1);
});

test("a Failed attempt is not settled by a mismatched paid webhook", async () => {
  const state = createFakeState();
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString())!;
  state.attempts.set(ATTEMPT_ID.toHexString(), {
    ...attempt,
    attemptStatus: "Failed",
    failedAt: NOW,
  } as StoredPaymentAttemptDocument);
  const processor = createStripeWebhookProcessor(createDeps(state));

  await assert.rejects(() =>
    processor(
      stripeEvent({
        id: "evt_failed_wrong_amount",
        object: stripeSessionObject({ amount_total: 1_250_051 }),
      }),
    ),
  );
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Failed");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("async payment failure marks a Pending attempt Failed without changing booking", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(
    stripeEvent({
      id: "evt_async_failed",
      type: "checkout.session.async_payment_failed",
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );

  assert.deepEqual(result, { received: true, outcome: "marked_failed" });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Failed");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.notifications.length, 0);
});

test("expired event for an already Paid attempt is ignored without mutation", async () => {
  const state = createFakeState();
  const paidAttempt = {
    ...state.attempts.get(ATTEMPT_ID.toHexString())!,
    attemptStatus: "Paid",
    verifiedAt: NOW,
  } as StoredPaymentAttemptDocument;
  state.attempts.set(ATTEMPT_ID.toHexString(), paidAttempt);
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(
    stripeEvent({
      id: "evt_expired_paid",
      type: "checkout.session.expired",
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );

  assert.deepEqual(result, { received: true, outcome: "ignored_not_pending" });
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Paid");
  assert.equal(state.events.get("evt_expired_paid")?.outcome, "ignored_not_pending");
});

test("expired event with mismatched correlation is rejected without mutation", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  await assert.rejects(
    () =>
      processor(
        stripeEvent({
          id: "evt_expired_mismatch",
          type: "checkout.session.expired",
          object: stripeSessionObject({
            payment_status: "unpaid",
            client_reference_id: "CPTX-wrong",
          }),
        }),
      ),
    (error: unknown) =>
      error instanceof UpstreamServiceError &&
      error.diagnostic.code === "PROVIDER_REJECTED",
  );
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.events.has("evt_expired_mismatch"), false);
});

test("duplicate event delivery is idempotent and does not duplicate payment or notification", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const first = await processor(stripeEvent());
  const second = await processor(stripeEvent());

  assert.equal(first.outcome, "settled");
  assert.equal(second.outcome, "duplicate_event");
  assert.equal(state.notifications.length, 1);
  assert.equal(state.events.size, 1);
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Paid");
});

test("concurrent duplicate event delivery results in one settlement", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(createDeps(state));

  const results = await Promise.all([
    processor(stripeEvent()),
    processor(stripeEvent()),
  ]);

  assert.deepEqual(
    results.map((result) => result.outcome).sort(),
    ["duplicate_event", "settled"],
  );
  assert.equal(state.notifications.length, 1);
  assert.equal(state.events.size, 1);
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Paid");
});

test("already-paid attempt is acknowledged without a second settlement or notification", async () => {
  const state = createFakeState();
  const attempt = state.attempts.get(ATTEMPT_ID.toHexString())!;
  state.attempts.set(ATTEMPT_ID.toHexString(), {
    ...attempt,
    attemptStatus: "Paid",
  } as StoredPaymentAttemptDocument);
  const processor = createStripeWebhookProcessor(createDeps(state));

  const result = await processor(stripeEvent({ id: "evt_second" }));

  assert.deepEqual(result, { received: true, outcome: "already_paid" });
  assert.equal(state.notifications.length, 0);
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
});

test("already-paid booking blocks settlement of a pending attempt", async () => {
  const state = createFakeState();
  const booking = state.bookings.get(BOOKING_ID.toHexString())!;
  state.bookings.set(BOOKING_ID.toHexString(), {
    ...booking,
    bookingPaymentOutcome: "Paid",
    verifiedPayment: {
      paymentAttemptId: new ObjectId(),
      amount: Decimal128.fromString("12500.50"),
      verifiedAt: NOW,
    },
  } as StoredBookingDocument);
  const processor = createStripeWebhookProcessor(createDeps(state));

  await assert.rejects(
    () => processor(stripeEvent()),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );
  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("transaction rollback restores attempt, booking, and event record when booking update fails", async () => {
  const state = createFakeState();
  const processor = createStripeWebhookProcessor(
    createDeps(state, {
      markBookingPaid: async () => null,
    }),
  );

  await assert.rejects(
    () => processor(stripeEvent()),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );

  assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("wrong session, amount, currency, or metadata correlation is rejected without mutation", async () => {
  const cases: Array<Record<string, unknown>> = [
    { id: "cs_other" },
    { amount_total: 1_250_051 },
    { currency: "usd" },
    {
      metadata: {
        attemptId: ATTEMPT_ID.toHexString(),
        internalTransactionId: INTERNAL_TRANSACTION_ID,
        bookingId: BOOKING_ID.toHexString(),
        bookingReference: "CPBK-OTHER",
        customerId: CUSTOMER_ID.toHexString(),
        managerId: MANAGER_ID.toHexString(),
      },
    },
  ];

  for (const override of cases) {
    const state = createFakeState();
    const processor = createStripeWebhookProcessor(createDeps(state));

    await assert.rejects(() =>
      processor(stripeEvent({ object: stripeSessionObject(override) })),
    );
    assert.equal(state.attempts.get(ATTEMPT_ID.toHexString())?.attemptStatus, "Pending");
    assert.equal(state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome, "Awaiting Payment");
    assert.equal(state.events.size, 0);
    assert.equal(state.notifications.length, 0);
  }
});

function routeMethods(router: unknown): Array<{ path: string; methods: string[] }> {
  const stack =
    (router as { stack?: Array<{ route?: { path?: string; methods?: Record<string, boolean> } }> })
      .stack ?? [];
  return stack
    .filter((layer) => layer.route?.path)
    .map((layer) => ({
      path: layer.route!.path!,
      methods: Object.entries(layer.route!.methods ?? {})
        .filter(([, enabled]) => enabled)
        .map(([method]) => method.toLowerCase())
        .sort(),
    }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.methods.join(",").localeCompare(b.methods.join(",")));
}

test("payment routers expose no Manager/Admin manual Paid or active SSLCommerz verification route", () => {
  assert.deepEqual(routeMethods(paymentAttemptsRouter), [
    { path: "/:attemptId", methods: ["get"] },
  ]);
  assert.deepEqual(routeMethods(customerPaymentAttemptsRouter), [
    { path: "/payment-attempts", methods: ["get"] },
  ]);
  assert.deepEqual(routeMethods(managerPaymentAttemptsRouter), [
    { path: "/payment-attempts", methods: ["get"] },
  ]);
  assert.deepEqual(routeMethods(adminPaymentAttemptsRouter), [
    { path: "/payment-attempts", methods: ["get"] },
  ]);
  assert.deepEqual(routeMethods(bookingPaymentAttemptsRouter), [
    { path: "/:bookingId/payment-attempts", methods: ["get"] },
    { path: "/:bookingId/payment-attempts", methods: ["post"] },
  ].sort((a, b) => a.methods.join(",").localeCompare(b.methods.join(","))));
});

test("verified payment triggers payment email only after committed settlement and only once", async () => {
  const state = createFakeState();
  const observed: Array<{
    bookingOutcome: string | undefined;
    verifiedPaymentPresent: boolean;
    attemptStatus: string | undefined;
    verifiedByBackend: boolean | undefined;
  }> = [];
  const processor = createStripeWebhookProcessor(
    createDeps(state, {
      sendPaymentSuccessfulEmail: async ({ booking, attempt }) => {
        observed.push({
          bookingOutcome: booking.bookingPaymentOutcome,
          verifiedPaymentPresent: booking.verifiedPayment !== undefined,
          attemptStatus: attempt.attemptStatus,
          verifiedByBackend: attempt.verification?.verifiedByBackend,
        });
      },
    }),
  );

  const first = await processor(stripeEvent());
  assert.deepEqual(first, { received: true, outcome: "settled" });
  assert.deepEqual(observed, [
    {
      bookingOutcome: "Paid",
      verifiedPaymentPresent: true,
      attemptStatus: "Paid",
      verifiedByBackend: true,
    },
  ]);

  const retry = await processor(stripeEvent());
  assert.deepEqual(retry, { received: true, outcome: "duplicate_event" });
  assert.equal(observed.length, 1);
});

test("unverified payment events never trigger payment email", async () => {
  const state = createFakeState();
  let emailCalls = 0;
  const processor = createStripeWebhookProcessor(
    createDeps(state, {
      sendPaymentSuccessfulEmail: async () => {
        emailCalls += 1;
      },
    }),
  );

  const result = await processor(
    stripeEvent({
      object: stripeSessionObject({ payment_status: "unpaid" }),
    }),
  );

  assert.deepEqual(result, { received: true, outcome: "ignored_unpaid" });
  assert.equal(emailCalls, 0);
});

test("payment email failure after committed settlement is sanitized and does not fail the webhook", async () => {
  const state = createFakeState();
  const logs: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };

  try {
    const processor = createStripeWebhookProcessor(
      createDeps(state, {
        sendPaymentSuccessfulEmail: async () => {
          throw new Error("smtp-credential-should-not-log");
        },
      }),
    );

    const first = await processor(stripeEvent());
    assert.deepEqual(first, { received: true, outcome: "settled" });
    assert.equal(
      state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
      "Paid",
    );
    assert.equal(state.events.get("evt_test_123")?.outcome, "settled");
    assert.equal(
      logs.some((line) => line.includes("Payment email failed after committed settlement")),
      true,
    );
    assert.equal(logs.join("\n").includes("smtp-credential-should-not-log"), false);

    const retry = await processor(stripeEvent());
    assert.deepEqual(retry, { received: true, outcome: "duplicate_event" });
  } finally {
    console.error = originalConsoleError;
  }
});
