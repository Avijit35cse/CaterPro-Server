import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, Int32, ObjectId } from "mongodb";
import type { ServerEnvironment } from "../src/config/env.js";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";
import type { StoredPaymentAttemptDocument } from "../src/modules/payments/payment-attempt.types.js";
import {
  resolveSmtpConfiguration,
  type SmtpConfiguration,
} from "../src/modules/notifications/email.config.js";
import {
  notifyBookingSubmittedByEmail,
  notifyPaymentSuccessfulByEmail,
  type EmailServiceDeps,
} from "../src/modules/notifications/email.service.js";
import type {
  EmailDeliveryClaimInput,
} from "../src/modules/notifications/email.types.js";
import { isValidEmailAddress } from "../src/modules/notifications/email.validation.js";

const BOOKING_ID = new ObjectId("111111111111111111111111");
const ATTEMPT_ID = new ObjectId("222222222222222222222222");
const CUSTOMER_ID = new ObjectId("333333333333333333333333");
const MANAGER_ID = new ObjectId("444444444444444444444444");
const PACKAGE_ID = new ObjectId("555555555555555555555555");
const NOW = new Date("2026-12-31T10:00:00.000Z");
const EVENT_DATE = new Date("2027-01-15T00:00:00.000Z");
const BOOKING_REFERENCE = "CP-20261231-ABC123";

const READY_CONFIG: SmtpConfiguration = {
  host: "smtp.gmail.com",
  port: 587,
  secure: false,
  requireTls: true,
  user: "sender@example.com",
  pass: "test-app-password-not-real",
  from: "sender@example.com",
  replyTo: "reply@example.com",
};

const FAKE_ENV = {} as ServerEnvironment;

function createBooking(options: { readonly verified?: boolean } = {}): StoredBookingDocument {
  const verified = options.verified ?? false;
  return {
    _id: BOOKING_ID,
    bookingReference: BOOKING_REFERENCE,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    packageId: PACKAGE_ID,
    pricingSnapshot: {
      pricePerPerson: Decimal128.fromString("1500.00"),
      guestCount: new Int32(100),
      totalAmount: Decimal128.fromString("150000.00"),
      currency: "BDT",
      calculatedAt: NOW,
    },
    event: {
      eventDate: EVENT_DATE,
      eventType: "Wedding",
      location: "Dhaka",
    },
    bookingStatus: "Confirmed",
    eventProgress: "Not Started",
    bookingPaymentOutcome: verified ? "Paid" : "Awaiting Payment",
    ...(verified
      ? {
          verifiedPayment: {
            paymentAttemptId: ATTEMPT_ID,
            amount: Decimal128.fromString("150000.00"),
            verifiedAt: NOW,
          },
        }
      : {}),
    packageSnapshot: {
      packageName: "Gold Wedding Package",
      menuItems: [],
    },
    customerSnapshot: { name: "Test Customer" },
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as StoredBookingDocument;
}

function createPaidAttempt(
  options: { readonly verifiedByBackend?: boolean } = {},
): StoredPaymentAttemptDocument {
  return {
    _id: ATTEMPT_ID,
    internalTransactionId: "CPTX-0123456789abcdef0123456789ab",
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    amount: Decimal128.fromString("150000.00"),
    currency: "BDT",
    provider: "Stripe",
    attemptStatus: "Paid",
    paymentMethod: "card",
    verifiedAt: NOW,
    verification: {
      verifiedByBackend: options.verifiedByBackend ?? true,
    },
    initiatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as StoredPaymentAttemptDocument;
}

interface SentMail {
  readonly from?: string;
  readonly to?: string;
  readonly replyTo?: string;
  readonly subject?: string;
  readonly html?: string;
  readonly text?: string;
}

interface Harness {
  readonly sent: SentMail[];
  readonly claims: Set<string>;
  readonly logs: Array<{
    readonly message: string;
    readonly metadata: Readonly<Record<string, string | number | boolean>>;
  }>;
  readonly overrides: Partial<EmailServiceDeps>;
  releaseCount: number;
  shouldFailSend: boolean;
  findUserCalls: number;
}

function createHarness(): Harness {
  const sent: SentMail[] = [];
  const claims = new Set<string>();
  const logs: Harness["logs"] = [];
  const harness: Harness = {
    sent,
    claims,
    logs,
    releaseCount: 0,
    shouldFailSend: false,
    findUserCalls: 0,
    overrides: {},
  };

  const overrides: Partial<EmailServiceDeps> = {
    getEnvironment: () => FAKE_ENV,
    resolveConfiguration: () => ({ status: "ready", config: READY_CONFIG }),
    createTransport: () => ({
      sendMail: async (message) => {
        if (harness.shouldFailSend) {
          const error = new Error("smtp-password-should-not-appear-in-logs");
          Object.assign(error, { code: "EAUTH" });
          throw error;
        }
        sent.push(message as SentMail);
        return { accepted: [message.to], rejected: [] };
      },
    }),
    claimDelivery: async (input: EmailDeliveryClaimInput) => {
      if (claims.has(input.dedupeKey)) return false;
      claims.add(input.dedupeKey);
      return true;
    },
    markDeliverySent: async () => undefined,
    releaseDelivery: async (dedupeKey) => {
      harness.releaseCount += 1;
      claims.delete(dedupeKey);
    },
    findUserById: async () => {
      harness.findUserCalls += 1;
      return {
        _id: CUSTOMER_ID,
        authUserId: "auth-user",
        email: "customer@example.com",
        name: "Test Customer",
        role: "Customer",
        createdAt: NOW,
        updatedAt: NOW,
      } as never;
    },
    now: () => NOW,
    reportError: (message, metadata) => {
      logs.push({ message, metadata });
    },
  };

  return Object.assign(harness, { overrides });
}

test("SMTP configuration resolves disabled, incomplete, invalid, and STARTTLS/TLS states safely", () => {
  assert.deepEqual(resolveSmtpConfiguration({}), { status: "disabled" });
  assert.deepEqual(
    resolveSmtpConfiguration({ smtpHost: "smtp.gmail.com", smtpPort: 587 }),
    {
      status: "incomplete",
      missing: ["SMTP_USER", "SMTP_PASS", "EMAIL_FROM"],
    },
  );

  const ready = resolveSmtpConfiguration({
    smtpHost: "smtp.gmail.com",
    smtpPort: 587,
    smtpUser: "sender@example.com",
    smtpPass: "test-app-password-not-real",
    emailFrom: "sender@example.com",
    emailReplyTo: "reply@example.com",
  });
  assert.deepEqual(ready, {
    status: "ready",
    config: READY_CONFIG,
  });

  assert.equal(
    resolveSmtpConfiguration({
      smtpHost: "mail.example.com",
      smtpPort: 587,
      smtpUser: "sender@example.com",
      smtpPass: "test-app-password-not-real",
      emailFrom: "sender@example.com",
    }).status,
    "invalid",
  );
  assert.equal(
    resolveSmtpConfiguration({
      smtpHost: "smtp.gmail.com",
      smtpPort: 25,
      smtpUser: "sender@example.com",
      smtpPass: "test-app-password-not-real",
      emailFrom: "sender@example.com",
    }).status,
    "invalid",
  );
});

test("recipient email validation rejects malformed and header-injection addresses", () => {
  assert.equal(isValidEmailAddress("customer@example.com"), true);
  assert.equal(isValidEmailAddress("not-an-email"), false);
  assert.equal(isValidEmailAddress("customer@example.com\r\nBcc: attacker@example.com"), false);
  assert.equal(isValidEmailAddress(" customer@example.com"), false);
});

test("booking submitted email is sent once with branded escaped booking details", async () => {
  const harness = createHarness();
  const booking = createBooking();
  const input = {
    booking,
    customer: {
      name: "A <b>Customer</b>",
      email: "customer@example.com",
    },
  };

  const first = await notifyBookingSubmittedByEmail(input, harness.overrides);
  assert.equal(first, "sent");
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0]?.to, "customer@example.com");
  assert.equal(harness.sent[0]?.replyTo, "reply@example.com");
  assert.match(harness.sent[0]?.subject ?? "", /Booking request received/);
  assert.match(harness.sent[0]?.subject ?? "", new RegExp(BOOKING_REFERENCE));
  assert.match(harness.sent[0]?.html ?? "", /Gold Wedding Package/);
  assert.match(harness.sent[0]?.html ?? "", /BDT 150,000\.00/);
  assert.match(harness.sent[0]?.html ?? "", /2027-01-15 UTC/);
  assert.match(harness.sent[0]?.html ?? "", /A &lt;b&gt;Customer&lt;\/b&gt;/);
  assert.equal(harness.sent[0]?.html?.includes("<b>Customer</b>"), false);

  const duplicate = await notifyBookingSubmittedByEmail(input, harness.overrides);
  assert.equal(duplicate, "duplicate");
  assert.equal(harness.sent.length, 1);
});

test("invalid recipient skips booking submitted email without claiming delivery", async () => {
  const harness = createHarness();
  const outcome = await notifyBookingSubmittedByEmail(
    {
      booking: createBooking(),
      customer: { name: "Customer", email: "invalid-recipient" },
    },
    harness.overrides,
  );

  assert.equal(outcome, "invalid_recipient");
  assert.equal(harness.sent.length, 0);
  assert.equal(harness.claims.size, 0);
  assert.equal(harness.logs.length, 1);
  assert.equal(JSON.stringify(harness.logs).includes("invalid-recipient"), false);
});

test("SMTP failure never throws, logs only safe metadata, and releases the claim", async () => {
  const harness = createHarness();
  const input = {
    booking: createBooking(),
    customer: { name: "Customer", email: "customer@example.com" },
  };

  harness.shouldFailSend = true;
  const failed = await notifyBookingSubmittedByEmail(input, harness.overrides);
  assert.equal(failed, "failed");
  assert.equal(harness.sent.length, 0);
  assert.equal(harness.releaseCount, 1);
  assert.equal(harness.claims.size, 0);
  assert.equal(harness.logs.length, 1);
  assert.equal(harness.logs[0]?.metadata.errorName, "Error");
  assert.equal(harness.logs[0]?.metadata.errorCode, "EAUTH");
  const serializedLogs = JSON.stringify(harness.logs);
  assert.equal(serializedLogs.includes("smtp-password-should-not-appear-in-logs"), false);
  assert.equal(serializedLogs.includes(READY_CONFIG.pass), false);
  assert.equal(serializedLogs.includes("customer@example.com"), false);

  harness.shouldFailSend = false;
  const retried = await notifyBookingSubmittedByEmail(input, harness.overrides);
  assert.equal(retried, "sent");
  assert.equal(harness.sent.length, 1);
});

test("payment email is sent only for server-verified paid bookings", async () => {
  const harness = createHarness();
  const unverifiedBooking = createBooking({ verified: false });
  const notEligible = await notifyPaymentSuccessfulByEmail(
    {
      booking: unverifiedBooking,
      attempt: createPaidAttempt(),
    },
    harness.overrides,
  );
  assert.equal(notEligible, "not_eligible");
  assert.equal(harness.sent.length, 0);
  assert.equal(harness.findUserCalls, 0);

  const unverifiedBackend = await notifyPaymentSuccessfulByEmail(
    {
      booking: createBooking({ verified: true }),
      attempt: createPaidAttempt({ verifiedByBackend: false }),
    },
    harness.overrides,
  );
  assert.equal(unverifiedBackend, "not_eligible");
  assert.equal(harness.sent.length, 0);

  const verified = await notifyPaymentSuccessfulByEmail(
    {
      booking: createBooking({ verified: true }),
      attempt: createPaidAttempt(),
    },
    harness.overrides,
  );
  assert.equal(verified, "sent");
  assert.equal(harness.findUserCalls, 1);
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0]?.to, "customer@example.com");
  assert.match(harness.sent[0]?.subject ?? "", /Payment verified/);
  assert.match(harness.sent[0]?.subject ?? "", new RegExp(BOOKING_REFERENCE));
  assert.match(harness.sent[0]?.html ?? "", /BDT 150,000\.00/);
  assert.match(harness.sent[0]?.html ?? "", /Payment has been verified/i);
});

test("payment email duplicate calls are skipped by stable delivery dedupe key", async () => {
  const harness = createHarness();
  const input = {
    booking: createBooking({ verified: true }),
    attempt: createPaidAttempt(),
  };

  assert.equal(
    await notifyPaymentSuccessfulByEmail(input, harness.overrides),
    "sent",
  );
  assert.equal(
    await notifyPaymentSuccessfulByEmail(input, harness.overrides),
    "duplicate",
  );
  assert.equal(harness.sent.length, 1);
});
