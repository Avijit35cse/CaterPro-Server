import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import express from "express";
import { Decimal128, ObjectId } from "mongodb";
import type Stripe from "stripe";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { isStripeTestModeSecretKey } from "../src/config/env.js";
import { APPROVED_INDEXES } from "../src/config/indexes.js";
import { COLLECTIONS } from "../src/config/collections.js";
import { createStripeWebhookRouter } from "../src/modules/payments/stripe-webhook.routes.js";
import {
  buildStripeCheckoutSessionParams,
  createStripeCheckoutSession,
  expireStripeCheckoutSession,
  parseBdtToMinorUnits,
  retrieveStripeCheckoutSession,
  validateStripeReturnUrl,
  verifyStripeWebhookSignature,
  type StripeCheckoutSessionCreator,
  type StripeCheckoutSessionRetriever,
  type StripeCheckoutSessionExpirer,
  type StripeReturnUrlPolicy,
} from "../src/lib/stripe.js";
import { isReusablePendingStripeAttempt } from "../src/modules/payments/payment-rules.js";
import {
  assertStripeCheckoutSessionPaidAndCorrelated,
  getStripePaymentIntentId,
  type StripeCheckoutSessionEvidence,
} from "../src/modules/payments/stripe-correlation.js";
import {
  ACTIVE_PAYMENT_PROVIDER,
  PAYMENT_PROVIDERS,
  type StoredPaymentAttemptDocument,
} from "../src/modules/payments/payment-attempt.types.js";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";
import { toAdminPaymentAttemptDto, toPaymentAttemptDto } from "../src/modules/shared/dto.js";
import { ApiError, UpstreamServiceError } from "../src/utils/api-error.js";

const ATTEMPT_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const BOOKING_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const CUSTOMER_ID = new ObjectId("cccccccccccccccccccccccc");
const MANAGER_ID = new ObjectId("dddddddddddddddddddddddd");
const INTERNAL_TRANSACTION_ID = "CPTX-0123456789abcdef0123456789ab";
const BOOKING_REFERENCE = "CPBK-2026-0001";
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_123";
const TEST_MODE_NON_PRODUCTION: StripeReturnUrlPolicy = {
  testMode: true,
  production: false,
};

function stripeAttempt() {
  return {
    _id: ATTEMPT_ID,
    internalTransactionId: INTERNAL_TRANSACTION_ID,
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    amount: Decimal128.fromString("12500.50"),
    currency: "BDT",
    provider: "Stripe" as const,
    providerSessionId: "cs_test_123",
    attemptStatus: "Pending" as const,
    initiatedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  } satisfies Partial<StoredPaymentAttemptDocument>;
}

function stripeSession(
  overrides: Partial<StripeCheckoutSessionEvidence> = {},
): StripeCheckoutSessionEvidence {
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

function signStripePayload(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

test("parseBdtToMinorUnits converts exact BDT decimals without floating-point rounding", () => {
  assert.equal(parseBdtToMinorUnits("12500.50"), 1_250_050);
  assert.equal(parseBdtToMinorUnits("12500.5"), 1_250_050);
  assert.equal(parseBdtToMinorUnits(12500.5), 1_250_050);
  assert.equal(parseBdtToMinorUnits("10"), 1_000);
  assert.equal(parseBdtToMinorUnits("500000.00"), 50_000_000);
  assert.equal(parseBdtToMinorUnits("9.99"), null);
  assert.equal(parseBdtToMinorUnits("500000.01"), null);
  assert.equal(parseBdtToMinorUnits("12500.505"), null);
  assert.equal(parseBdtToMinorUnits("-10"), null);
  assert.equal(parseBdtToMinorUnits("NaN"), null);
  assert.equal(parseBdtToMinorUnits(undefined), null);
});

test("buildStripeCheckoutSessionParams creates a hosted card-only full-payment session", () => {
  const params = buildStripeCheckoutSessionParams({
    attemptId: ATTEMPT_ID.toHexString(),
    internalTransactionId: INTERNAL_TRANSACTION_ID,
    bookingId: BOOKING_ID.toHexString(),
    bookingReference: BOOKING_REFERENCE,
    customerId: CUSTOMER_ID.toHexString(),
    managerId: MANAGER_ID.toHexString(),
    amountMinorUnits: 1_250_050,
    customerEmail: "customer@example.test",
    successUrl:
      "https://client.example.test/dashboard/customer/bookings/booking-1?payment=returned",
    cancelUrl:
      "https://client.example.test/dashboard/customer/bookings/booking-1?payment=cancelled",
  });

  assert.equal(params.mode, "payment");
  assert.deepEqual(params.allowed_payment_method_types, ["card"]);
  assert.equal(params.customer_email, "customer@example.test");
  assert.equal(params.client_reference_id, INTERNAL_TRANSACTION_ID);
  assert.deepEqual(params.metadata, {
    attemptId: ATTEMPT_ID.toHexString(),
    internalTransactionId: INTERNAL_TRANSACTION_ID,
    bookingId: BOOKING_ID.toHexString(),
    bookingReference: BOOKING_REFERENCE,
    customerId: CUSTOMER_ID.toHexString(),
    managerId: MANAGER_ID.toHexString(),
  });
  assert.equal(params.line_items?.[0]?.quantity, 1);
  assert.equal(params.line_items?.[0]?.price_data?.currency, "bdt");
  assert.equal(params.line_items?.[0]?.price_data?.unit_amount, 1_250_050);
  assert.match(params.success_url ?? "", /payment=returned$/);
  assert.match(params.cancel_url ?? "", /payment=cancelled$/);
});

test("Stripe return URLs allow localhost HTTP only in non-production Test Mode", () => {
  for (const localUrl of [
    "http://localhost:3000/dashboard/customer/bookings/booking-1?payment=returned",
    "http://127.0.0.1:3000/dashboard/customer/bookings/booking-1?payment=cancelled",
    "http://[::1]:3000/dashboard/customer/bookings/booking-1?payment=returned",
  ]) {
    assert.equal(
      validateStripeReturnUrl(localUrl, "success URL", TEST_MODE_NON_PRODUCTION),
      new URL(localUrl).toString(),
    );
  }

  assert.throws(
    () =>
      validateStripeReturnUrl(
        "http://localhost:3000/dashboard/customer/bookings/booking-1?payment=returned",
        "success URL",
        { testMode: true, production: true },
      ),
    (error: unknown) => error instanceof UpstreamServiceError,
  );
  assert.throws(
    () =>
      validateStripeReturnUrl(
        "http://localhost:3000/dashboard/customer/bookings/booking-1?payment=returned",
        "success URL",
        { testMode: false, production: false },
      ),
    (error: unknown) => error instanceof UpstreamServiceError,
  );
  assert.throws(
    () =>
      validateStripeReturnUrl(
        "http://example.test/dashboard/customer/bookings/booking-1?payment=returned",
        "success URL",
        TEST_MODE_NON_PRODUCTION,
      ),
    (error: unknown) => error instanceof UpstreamServiceError,
  );
  assert.throws(
    () =>
      validateStripeReturnUrl(
        "https://localhost:3000/dashboard/customer/bookings/booking-1?payment=returned#fragment",
        "success URL",
        TEST_MODE_NON_PRODUCTION,
      ),
    (error: unknown) => error instanceof UpstreamServiceError,
  );
  assert.equal(
    validateStripeReturnUrl(
      "https://client.example.test/dashboard/customer/bookings/booking-1?payment=returned",
      "success URL",
      { testMode: false, production: true },
    ),
    "https://client.example.test/dashboard/customer/bookings/booking-1?payment=returned",
  );

  const localParams = buildStripeCheckoutSessionParams(
    {
      attemptId: ATTEMPT_ID.toHexString(),
      internalTransactionId: INTERNAL_TRANSACTION_ID,
      bookingId: BOOKING_ID.toHexString(),
      bookingReference: BOOKING_REFERENCE,
      customerId: CUSTOMER_ID.toHexString(),
      managerId: MANAGER_ID.toHexString(),
      amountMinorUnits: 1_250_050,
      customerEmail: "customer@example.test",
      successUrl:
        "http://localhost:3000/dashboard/customer/bookings/booking-1?payment=returned",
      cancelUrl:
        "http://localhost:3000/dashboard/customer/bookings/booking-1?payment=cancelled",
    },
    TEST_MODE_NON_PRODUCTION,
  );
  assert.equal(
    localParams.success_url,
    "http://localhost:3000/dashboard/customer/bookings/booking-1?payment=returned",
  );
});

test("Stripe secret key validation accepts only Test Mode keys", () => {
  assert.equal(isStripeTestModeSecretKey("sk_test_example"), true);
  assert.equal(isStripeTestModeSecretKey("rk_test_example"), true);
  assert.equal(isStripeTestModeSecretKey("sk_live_example"), false);
  assert.equal(isStripeTestModeSecretKey("rk_live_example"), false);
  assert.equal(isStripeTestModeSecretKey(undefined), false);
});

test("only one Pending Stripe attempt per booking is enforced by a unique partial index", () => {
  const index = APPROVED_INDEXES.find(
    (entry) =>
      entry.collection === COLLECTIONS.paymentAttempts &&
      entry.name === "paymentAttempts_bookingId_stripe_pending_unique",
  );
  assert.ok(index);
  assert.equal(index.options.unique, true);
  assert.deepEqual(index.key, {
    bookingId: 1,
    provider: 1,
    attemptStatus: 1,
  });
  assert.deepEqual(index.options.partialFilterExpression, {
    provider: "Stripe",
    attemptStatus: "Pending",
  });

  assert.equal(
    isReusablePendingStripeAttempt(
      {
        bookingId: BOOKING_ID,
        provider: "Stripe",
        attemptStatus: "Pending",
      },
      BOOKING_ID,
    ),
    true,
  );
  assert.equal(
    isReusablePendingStripeAttempt(
      {
        bookingId: BOOKING_ID,
        provider: "SSLCommerz",
        attemptStatus: "Pending",
      },
      BOOKING_ID,
    ),
    false,
  );
  assert.equal(
    isReusablePendingStripeAttempt(
      {
        bookingId: BOOKING_ID,
        provider: "Stripe",
        attemptStatus: "Paid",
      },
      BOOKING_ID,
    ),
    false,
  );
});

test("retrieveStripeCheckoutSession reads provider state and fails safely", async () => {
  let capturedSessionId: string | undefined;
  const retriever: StripeCheckoutSessionRetriever = {
    retrieve: async (sessionId) => {
      capturedSessionId = sessionId;
      return {
        id: sessionId,
        status: "open",
        payment_status: "unpaid",
      } as Stripe.Checkout.Session;
    },
  };

  const session = await retrieveStripeCheckoutSession(
    "  cs_test_123  ",
    retriever,
  );
  assert.equal(capturedSessionId, "cs_test_123");
  assert.equal(session.status, "open");

  await assert.rejects(
    () =>
      retrieveStripeCheckoutSession("cs_test_missing", {
        retrieve: async () => {
          throw new Error("sensitive provider failure details");
        },
      }),
    (error: unknown) =>
      error instanceof UpstreamServiceError &&
      /could not be retrieved/i.test(error.message) &&
      !error.message.includes("sensitive provider failure details"),
  );

  await assert.rejects(
    () =>
      retrieveStripeCheckoutSession("   ", {
        retrieve: async () => {
          throw new Error("should not be called");
        },
      }),
    (error: unknown) =>
      error instanceof UpstreamServiceError &&
      error.diagnostic.code === "INVALID_INPUT",
  );
});

test("expireStripeCheckoutSession calls Stripe expire and fails safely", async () => {
  let capturedSessionId: string | undefined;
  const expirer: StripeCheckoutSessionExpirer = {
    expire: async (sessionId) => {
      capturedSessionId = sessionId;
      return {
        id: sessionId,
        status: "expired",
        payment_status: "unpaid",
      } as Stripe.Checkout.Session;
    },
  };

  const session = await expireStripeCheckoutSession("  cs_test_123  ", expirer);
  assert.equal(capturedSessionId, "cs_test_123");
  assert.equal(session.status, "expired");

  await assert.rejects(
    () =>
      expireStripeCheckoutSession("cs_test_missing", {
        expire: async () => {
          throw new Error("sensitive provider failure details");
        },
      }),
    (error: unknown) =>
      error instanceof UpstreamServiceError &&
      /could not be expired/i.test(error.message) &&
      !error.message.includes("sensitive provider failure details"),
  );
});

test("createStripeCheckoutSession uses Stripe API idempotency and rejects untrusted URLs", async () => {
  let capturedOptions: Stripe.RequestOptions | undefined;
  let capturedParams: Stripe.Checkout.SessionCreateParams | undefined;
  const creator: StripeCheckoutSessionCreator = {
    create: async (params, options) => {
      capturedParams = params;
      capturedOptions = options;
      return {
        id: "cs_test_123",
        url: CHECKOUT_URL,
      } as Stripe.Checkout.Session;
    },
  };

  const result = await createStripeCheckoutSession(
    {
      attemptId: ATTEMPT_ID.toHexString(),
      internalTransactionId: INTERNAL_TRANSACTION_ID,
      bookingId: BOOKING_ID.toHexString(),
      bookingReference: BOOKING_REFERENCE,
      customerId: CUSTOMER_ID.toHexString(),
      managerId: MANAGER_ID.toHexString(),
      amountMinorUnits: 1_250_050,
      customerEmail: "customer@example.test",
      successUrl:
        "https://client.example.test/dashboard/customer/bookings/booking-1?payment=returned",
      cancelUrl:
        "https://client.example.test/dashboard/customer/bookings/booking-1?payment=cancelled",
    },
    creator,
    TEST_MODE_NON_PRODUCTION,
  );

  assert.deepEqual(result, {
    sessionId: "cs_test_123",
    checkoutUrl: CHECKOUT_URL,
  });
  assert.equal(
    capturedOptions?.idempotencyKey,
    `caterpro-checkout-session:${INTERNAL_TRANSACTION_ID}`,
  );
  assert.deepEqual(capturedParams?.allowed_payment_method_types, ["card"]);

  const untrustedCreator: StripeCheckoutSessionCreator = {
    create: async () =>
      ({
        id: "cs_test_bad",
        url: "https://evil.example/checkout",
      }) as Stripe.Checkout.Session,
  };

  await assert.rejects(
    () =>
      createStripeCheckoutSession(
        {
          attemptId: ATTEMPT_ID.toHexString(),
          internalTransactionId: INTERNAL_TRANSACTION_ID,
          bookingId: BOOKING_ID.toHexString(),
          bookingReference: BOOKING_REFERENCE,
          customerId: CUSTOMER_ID.toHexString(),
          managerId: MANAGER_ID.toHexString(),
          amountMinorUnits: 1_250_050,
          customerEmail: "customer@example.test",
          successUrl:
            "https://client.example.test/dashboard/customer/bookings/booking-1?payment=returned",
          cancelUrl:
            "https://client.example.test/dashboard/customer/bookings/booking-1?payment=cancelled",
        },
        untrustedCreator,
        TEST_MODE_NON_PRODUCTION,
      ),
    (error: unknown) => error instanceof UpstreamServiceError,
  );
});

test("Stripe webhook router verifies raw-body signatures at POST /api/v1/webhooks/stripe", async () => {
  const secret = "whsec_test_route_secret";

  const app = express();
  app.use(
    "/api/v1/webhooks/stripe",
    express.raw({ type: "application/json", limit: "256kb" }),
    createStripeWebhookRouter(
      async () => ({
        received: true,
        outcome: "ignored_unsupported_event",
      }),
      (rawBody, signature) =>
        verifyStripeWebhookSignature(rawBody, signature, secret),
    ),
  );
  app.use(errorHandler);

  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/api/v1/webhooks/stripe`;
    const payload = JSON.stringify({
      id: "evt_route_123",
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_123" } },
    });
    const signature = signStripePayload(payload, secret);

    const valid = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": signature,
      },
      body: payload,
    });
    assert.equal(valid.status, 200);
    const validBody = (await valid.json()) as {
      success: boolean;
      data: { received: boolean; outcome: string };
    };
    assert.equal(validBody.success, true);
    assert.equal(validBody.data.received, true);

    const invalid = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": "t=1,v1=invalid",
      },
      body: payload,
    });
    assert.equal(invalid.status, 400);

    const missing = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    assert.equal(missing.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("verifyStripeWebhookSignature accepts a valid signed raw body and rejects missing or invalid signatures", () => {
  const secret = "whsec_test_secret_for_signature_tests";
  const payload = JSON.stringify({
    id: "evt_test_123",
    type: "checkout.session.completed",
    data: { object: { id: "cs_test_123" } },
  });
  const signature = signStripePayload(payload, secret);

  const event = verifyStripeWebhookSignature(
    Buffer.from(payload, "utf8"),
    signature,
    secret,
  );
  assert.equal(event.id, "evt_test_123");

  assert.throws(
    () => verifyStripeWebhookSignature(Buffer.from(payload, "utf8"), undefined, secret),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      /signature is missing/i.test(error.message),
  );

  assert.throws(
    () =>
      verifyStripeWebhookSignature(
        Buffer.from(payload, "utf8"),
        "t=1,v1=deadbeef",
        secret,
      ),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      /signature is invalid/i.test(error.message),
  );
});

test("assertStripeCheckoutSessionPaidAndCorrelated accepts an exact paid session", () => {
  const booking = { bookingReference: BOOKING_REFERENCE } as Pick<
    StoredBookingDocument,
    "bookingReference"
  >;

  assert.doesNotThrow(() =>
    assertStripeCheckoutSessionPaidAndCorrelated(
      stripeSession(),
      stripeAttempt(),
      booking,
    ),
  );
  assert.equal(getStripePaymentIntentId(stripeSession()), "pi_test_123");
});

test("assertStripeCheckoutSessionPaidAndCorrelated rejects mismatched or unpaid sessions", () => {
  const booking = { bookingReference: BOOKING_REFERENCE } as Pick<
    StoredBookingDocument,
    "bookingReference"
  >;
  const cases: Array<Partial<StripeCheckoutSessionEvidence>> = [
    { id: "cs_test_other" },
    { mode: "setup" },
    { payment_status: "unpaid" },
    { client_reference_id: "CPTX-OTHER" },
    { metadata: null },
    { metadata: { attemptId: ATTEMPT_ID.toHexString() } },
    { currency: "usd" },
    { payment_method_types: ["alipay"] },
    { amount_total: 1_250_049 },
    { amount_total: 1_250_051 },
    { amount_total: null },
  ];

  for (const override of cases) {
    assert.throws(
      () =>
        assertStripeCheckoutSessionPaidAndCorrelated(
          stripeSession(override),
          stripeAttempt(),
          booking,
        ),
      (error: unknown) => error instanceof UpstreamServiceError,
    );
  }
});

test("historical SSLCommerz attempts remain readable while Stripe is the only active provider", () => {
  assert.equal(ACTIVE_PAYMENT_PROVIDER, "Stripe");
  assert.deepEqual([...PAYMENT_PROVIDERS], ["Stripe", "SSLCommerz"]);

  const now = new Date("2026-12-01T00:00:00.000Z");
  const historical = {
    _id: ATTEMPT_ID,
    internalTransactionId: "CPTX-legacy-sslcommerz-0001",
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    amount: Decimal128.fromString("5000.00"),
    currency: "BDT",
    provider: "SSLCommerz",
    providerSessionId: "LEGACY-SESSION-KEY",
    providerTransactionId: "LEGACY-BANK-TXN",
    providerValidationId: "LEGACY-VAL-ID",
    paymentMethod: "VISA",
    attemptStatus: "Paid",
    initiatedAt: now,
    verifiedAt: now,
    verification: {
      verifiedByBackend: true,
      verifiedAmount: Decimal128.fromString("5000.00"),
      bookingReferenceChecked: true,
      internalIdMatched: true,
    },
    createdAt: now,
    updatedAt: now,
  } as unknown as StoredPaymentAttemptDocument;

  const dto = toPaymentAttemptDto(historical);
  assert.equal(dto.provider, "SSLCommerz");
  assert.equal(dto.internalTransactionId, "CPTX-legacy-sslcommerz-0001");
  assert.equal(dto.providerSessionId, "LEGACY-SESSION-KEY");
  assert.equal(dto.providerTransactionId, "LEGACY-BANK-TXN");
  assert.equal(dto.paymentMethod, "VISA");
  assert.equal(dto.attemptStatus, "Paid");
  assert.equal(dto.verification?.verifiedByBackend, true);
  assert.equal("providerValidationId" in dto, false);
});

test("Admin payment attempt DTO adds customer identity without changing non-Admin DTO", () => {
  const attempt = stripeAttempt() as unknown as StoredPaymentAttemptDocument;
  const adminDto = toAdminPaymentAttemptDto(attempt, {
    _id: CUSTOMER_ID,
    name: "Test Customer",
    email: "customer@example.com",
  });
  const nonAdminDto = toPaymentAttemptDto(attempt);

  assert.deepEqual(adminDto.customer, {
    id: CUSTOMER_ID.toHexString(),
    name: "Test Customer",
    email: "customer@example.com",
  });
  assert.equal("customer" in nonAdminDto, false);
  assert.equal(adminDto.attemptStatus, nonAdminDto.attemptStatus);
  assert.equal("providerValidationId" in adminDto, false);
});
