import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, MongoServerError, ObjectId } from "mongodb";
import type Stripe from "stripe";
import type { ClientSession } from "mongodb";
import {
  createStripeWebhookProcessor,
  StripeDuplicatePaymentError,
  type StripeWebhookProcessorDeps,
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

const ATTEMPT_A = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const ATTEMPT_B = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const BOOKING_ID = new ObjectId("cccccccccccccccccccccccc");
const CUSTOMER_ID = new ObjectId("dddddddddddddddddddddddd");
const MANAGER_ID = new ObjectId("eeeeeeeeeeeeeeeeeeeeeeee");
const INTERNAL_A = "CPTX-aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const INTERNAL_B = "CPTX-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOOKING_REFERENCE = "CPBK-2026-0001";
const SESSION_A = "cs_test_attempt_a";
const SESSION_B = "cs_test_attempt_b";
const NOW = new Date("2026-12-30T12:00:00.000Z");

interface FakeState {
  attempts: Map<string, StoredPaymentAttemptDocument>;
  bookings: Map<string, StoredBookingDocument>;
  sessions: Map<string, Stripe.Checkout.Session>;
  events: Map<string, StripeWebhookEventInsertDocument>;
  notifications: SystemNotificationInput[];
  expireError?: UpstreamServiceError;
  retrieveCalls: number;
  expireCalls: number;
}

function attemptDocument(
  id: ObjectId,
  internalTransactionId: string,
  sessionId: string,
  status: StoredPaymentAttemptDocument["attemptStatus"],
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
    providerSessionId: sessionId,
    checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
    attemptStatus: status,
    ...(status === "Failed" ? { failedAt: NOW } : {}),
    initiatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as StoredPaymentAttemptDocument;
}

function sessionObject(
  attemptId: ObjectId,
  internalTransactionId: string,
  sessionId: string,
  status: Stripe.Checkout.Session.Status,
  paymentStatus: Stripe.Checkout.Session.PaymentStatus,
): Stripe.Checkout.Session {
  return {
    id: sessionId,
    object: "checkout.session",
    mode: "payment",
    status,
    payment_status: paymentStatus,
    amount_total: 1_250_050,
    currency: "bdt",
    client_reference_id: internalTransactionId,
    metadata: {
      attemptId: attemptId.toHexString(),
      internalTransactionId,
      bookingId: BOOKING_ID.toHexString(),
      bookingReference: BOOKING_REFERENCE,
      customerId: CUSTOMER_ID.toHexString(),
      managerId: MANAGER_ID.toHexString(),
    },
    payment_intent: `pi_${sessionId}`,
    payment_method_types: ["card"],
  } as unknown as Stripe.Checkout.Session;
}

function createState(options: {
  attemptAStatus?: StoredPaymentAttemptDocument["attemptStatus"];
  attemptBStatus?: StoredPaymentAttemptDocument["attemptStatus"];
  attemptBExists?: boolean;
  sessionA?: Pick<Stripe.Checkout.Session, "status" | "payment_status">;
  sessionB?: Pick<Stripe.Checkout.Session, "status" | "payment_status">;
} = {}): FakeState {
  const attemptA = attemptDocument(
    ATTEMPT_A,
    INTERNAL_A,
    SESSION_A,
    options.attemptAStatus ?? "Failed",
  );
  const attempts = new Map([[ATTEMPT_A.toHexString(), attemptA]]);
  const sessions = new Map<string, Stripe.Checkout.Session>([
    [
      SESSION_A,
      sessionObject(
        ATTEMPT_A,
        INTERNAL_A,
        SESSION_A,
        options.sessionA?.status ?? "complete",
        options.sessionA?.payment_status ?? "paid",
      ),
    ],
  ]);

  if (options.attemptBExists !== false) {
    const attemptB = attemptDocument(
      ATTEMPT_B,
      INTERNAL_B,
      SESSION_B,
      options.attemptBStatus ?? "Pending",
    );
    attempts.set(ATTEMPT_B.toHexString(), attemptB);
    sessions.set(
      SESSION_B,
      sessionObject(
        ATTEMPT_B,
        INTERNAL_B,
        SESSION_B,
        options.sessionB?.status ?? "open",
        options.sessionB?.payment_status ?? "unpaid",
      ),
    );
  }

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
    attempts,
    bookings: new Map([[BOOKING_ID.toHexString(), booking]]),
    sessions,
    events: new Map(),
    notifications: [],
    retrieveCalls: 0,
    expireCalls: 0,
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
        throw new MongoServerError({ message: "E11000 duplicate key", code: 11000 });
      }
      state.events.set(input.eventId, input);
    },
    findAttemptByProviderSessionId: async (providerSessionId) =>
      [...state.attempts.values()].find(
        (attempt) => attempt.providerSessionId === providerSessionId,
      ) ?? null,
    findAttemptById: async (attemptId) =>
      state.attempts.get(attemptId.toHexString()) ?? null,
    findPendingStripeAttemptsByBookingId: async (bookingId, excludeAttemptId) =>
      [...state.attempts.values()].filter(
        (attempt) =>
          attempt.bookingId.equals(bookingId) &&
          attempt.provider === "Stripe" &&
          attempt.attemptStatus === "Pending" &&
          (!excludeAttemptId || !attempt._id.equals(excludeAttemptId)),
      ),
    findBookingById: async (bookingId) =>
      state.bookings.get(bookingId.toHexString()) ?? null,
    retrieveCheckoutSession: async (sessionId) => {
      state.retrieveCalls += 1;
      const session = state.sessions.get(sessionId);
      if (!session) throw new Error("missing fake Stripe session");
      return { ...session };
    },
    expireCheckoutSession: async (sessionId) => {
      state.expireCalls += 1;
      if (state.expireError) throw state.expireError;
      const session = state.sessions.get(sessionId);
      if (!session) throw new Error("missing fake Stripe session");
      if (session.status === "open") {
        state.sessions.set(sessionId, {
          ...session,
          status: "expired",
          payment_status: "unpaid",
        });
      }
      return { ...state.sessions.get(sessionId)! };
    },
    markAttemptPaid: async (
      attemptId,
      update: MarkPendingPaymentAttemptPaidUpdate,
    ) => {
      const existing = state.attempts.get(attemptId.toHexString());
      if (
        !existing ||
        existing.provider !== "Stripe" ||
        (existing.attemptStatus !== "Pending" &&
          existing.attemptStatus !== "Failed")
      ) {
        return null;
      }
      const alreadyPaid = [...state.attempts.values()].some(
        (attempt) =>
          !attempt._id.equals(attemptId) &&
          attempt.bookingId.equals(existing.bookingId) &&
          attempt.attemptStatus === "Paid",
      );
      if (alreadyPaid) {
        throw new MongoServerError({ message: "E11000 duplicate paid key", code: 11000 });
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
        const attemptsSnapshot = new Map(state.attempts);
        const bookingsSnapshot = new Map(state.bookings);
        const eventsSnapshot = new Map(state.events);
        try {
          return await operation(undefined as ClientSession | undefined);
        } catch (error) {
          state.attempts = attemptsSnapshot;
          state.bookings = bookingsSnapshot;
          state.events = eventsSnapshot;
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

function eventForSession(
  id: string,
  type: "checkout.session.completed" | "checkout.session.expired",
  session: Stripe.Checkout.Session,
): Stripe.Event {
  return {
    id,
    type,
    created: Math.floor(NOW.getTime() / 1000),
    livemode: false,
    data: { object: session },
  } as unknown as Stripe.Event;
}

test("delayed paid A settles only after expiring and failing competing open B", async () => {
  const state = createState();
  const processor = createStripeWebhookProcessor(createDeps(state));
  const sessionA = state.sessions.get(SESSION_A)!;

  const settled = await processor(
    eventForSession("evt_a_paid", "checkout.session.completed", sessionA),
  );

  assert.deepEqual(settled, { received: true, outcome: "settled" });
  assert.equal(state.expireCalls, 1);
  assert.equal(state.sessions.get(SESSION_B)?.status, "expired");
  assert.equal(state.attempts.get(ATTEMPT_A.toHexString())?.attemptStatus, "Paid");
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Failed");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Paid",
  );
  assert.equal(state.notifications.length, 1);

  const replay = await processor(
    eventForSession("evt_a_paid", "checkout.session.completed", sessionA),
  );
  assert.deepEqual(replay, { received: true, outcome: "duplicate_event" });
  assert.equal(state.notifications.length, 1);
  assert.equal(state.events.size, 1);
});

test("competing B expire API failure fails closed before A settlement", async () => {
  const state = createState();
  state.expireError = new UpstreamServiceError(
    "Stripe Checkout Session could not be expired.",
    { code: "NETWORK_ERROR", stage: "stripe.checkout_session_expire" },
  );
  const processor = createStripeWebhookProcessor(createDeps(state));

  await assert.rejects(
    () =>
      processor(
        eventForSession(
          "evt_a_expire_failure",
          "checkout.session.completed",
          state.sessions.get(SESSION_A)!,
        ),
      ),
    (error: unknown) => error instanceof UpstreamServiceError,
  );

  assert.equal(state.expireCalls, 1);
  assert.equal(state.attempts.get(ATTEMPT_A.toHexString())?.attemptStatus, "Failed");
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Pending");
  assert.equal(state.sessions.get(SESSION_B)?.status, "open");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("competing B complete and paid stops settlement with duplicate-capture exception", async () => {
  const state = createState({
    sessionB: { status: "complete", payment_status: "paid" },
  });
  const processor = createStripeWebhookProcessor(createDeps(state));

  await assert.rejects(
    () =>
      processor(
        eventForSession(
          "evt_a_duplicate_capture",
          "checkout.session.completed",
          state.sessions.get(SESSION_A)!,
        ),
      ),
    (error: unknown) =>
      error instanceof StripeDuplicatePaymentError &&
      error.duplicateCapture === true &&
      error.status === 409,
  );

  assert.equal(state.expireCalls, 0);
  assert.equal(state.attempts.get(ATTEMPT_A.toHexString())?.attemptStatus, "Failed");
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Pending");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);

  // B remains the one legitimately paid session and can settle normally.
  const bSettled = await processor(
    eventForSession(
      "evt_b_paid",
      "checkout.session.completed",
      state.sessions.get(SESSION_B)!,
    ),
  );
  assert.deepEqual(bSettled, { received: true, outcome: "settled" });
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Paid");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Paid",
  );
  assert.equal(state.notifications.length, 1);
});

test("competing B complete but unpaid fails closed without mutation", async () => {
  const state = createState({
    sessionB: { status: "complete", payment_status: "unpaid" },
  });
  const processor = createStripeWebhookProcessor(createDeps(state));

  await assert.rejects(
    () =>
      processor(
        eventForSession(
          "evt_a_complete_unpaid_b",
          "checkout.session.completed",
          state.sessions.get(SESSION_A)!,
        ),
      ),
    (error: unknown) =>
      error instanceof Error &&
      /complete but not paid/i.test(error.message),
  );

  assert.equal(state.expireCalls, 0);
  assert.equal(state.attempts.get(ATTEMPT_A.toHexString())?.attemptStatus, "Failed");
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Pending");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Awaiting Payment",
  );
  assert.equal(state.events.size, 0);
  assert.equal(state.notifications.length, 0);
});

test("concurrent B expiry webhook and A completed webhook settle A once and leave B Failed", async () => {
  const state = createState({
    sessionB: { status: "expired", payment_status: "unpaid" },
  });
  const processor = createStripeWebhookProcessor(createDeps(state));
  const sessionB = state.sessions.get(SESSION_B)!;

  const [resultA, resultB] = await Promise.allSettled([
    processor(
      eventForSession(
        "evt_a_vs_expired_b",
        "checkout.session.completed",
        state.sessions.get(SESSION_A)!,
      ),
    ),
    processor(
      eventForSession("evt_b_expired", "checkout.session.expired", sessionB),
    ),
  ]);

  assert.equal(resultA.status, "fulfilled");
  assert.deepEqual(resultA.value, { received: true, outcome: "settled" });
  assert.equal(resultB.status, "fulfilled");
  assert.equal(state.attempts.get(ATTEMPT_A.toHexString())?.attemptStatus, "Paid");
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Failed");
  assert.equal(state.sessions.get(SESSION_B)?.status, "expired");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Paid",
  );
  assert.equal(state.notifications.length, 1);
});

test("concurrent A and B completed webhooks settle at most one paid attempt and flag duplicate capture", async () => {
  const state = createState({
    sessionB: { status: "complete", payment_status: "paid" },
  });
  const processor = createStripeWebhookProcessor(createDeps(state));

  const [resultA, resultB] = await Promise.allSettled([
    processor(
      eventForSession(
        "evt_a_concurrent_duplicate",
        "checkout.session.completed",
        state.sessions.get(SESSION_A)!,
      ),
    ),
    processor(
      eventForSession(
        "evt_b_concurrent_paid",
        "checkout.session.completed",
        state.sessions.get(SESSION_B)!,
      ),
    ),
  ]);

  assert.equal(resultB.status, "fulfilled");
  assert.deepEqual(resultB.value, { received: true, outcome: "settled" });
  assert.equal(resultA.status, "rejected");
  assert.ok(resultA.reason instanceof StripeDuplicatePaymentError);
  assert.equal(state.attempts.get(ATTEMPT_A.toHexString())?.attemptStatus, "Failed");
  assert.equal(state.attempts.get(ATTEMPT_B.toHexString())?.attemptStatus, "Paid");
  assert.equal(
    state.bookings.get(BOOKING_ID.toHexString())?.bookingPaymentOutcome,
    "Paid",
  );
  assert.equal(state.notifications.length, 1);
});
