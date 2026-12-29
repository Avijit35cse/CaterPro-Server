import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, ObjectId } from "mongodb";
import {
  isBookingEligibleForPayment,
  paymentAttemptBelongsToBooking,
  paymentProfileIssueMessage,
  resolvePaymentProfileContact,
} from "../src/modules/payments/payment-rules.js";

const BOOKING_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const CUSTOMER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const MANAGER_ID = new ObjectId("cccccccccccccccccccccccc");
const OTHER_ID = new ObjectId("dddddddddddddddddddddddd");

function booking(overrides: Record<string, unknown> = {}) {
  return {
    bookingStatus: "Confirmed" as const,
    eventProgress: "Completed" as const,
    bookingPaymentOutcome: "Awaiting Payment" as const,
    verifiedPayment: undefined,
    ...overrides,
  } as Parameters<typeof isBookingEligibleForPayment>[0];
}

test("payment eligibility requires Confirmed, Completed, Awaiting Payment, and no verified payment", () => {
  assert.equal(isBookingEligibleForPayment(booking()), true);

  const ineligible = [
    booking({ bookingStatus: "Pending" }),
    booking({ bookingStatus: "Rejected" }),
    booking({ bookingStatus: "Cancelled" }),
    booking({ eventProgress: "Not Started" }),
    booking({ eventProgress: "Preparation" }),
    booking({ eventProgress: "In Progress" }),
    booking({ bookingPaymentOutcome: "Paid" }),
    booking({
      verifiedPayment: {
        paymentAttemptId: OTHER_ID,
        amount: Decimal128.fromString("100.00"),
        verifiedAt: new Date("2026-12-27T00:00:00.000Z"),
      },
    }),
  ];

  for (const candidate of ineligible) {
    assert.equal(isBookingEligibleForPayment(candidate), false);
  }
});

test("payment attempt ownership matches booking, customer, and manager", () => {
  const attempt = {
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
  };
  const matchingBooking = {
    _id: BOOKING_ID,
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
  };

  assert.equal(paymentAttemptBelongsToBooking(attempt, matchingBooking), true);
  assert.equal(
    paymentAttemptBelongsToBooking({ ...attempt, bookingId: OTHER_ID }, matchingBooking),
    false,
  );
  assert.equal(
    paymentAttemptBelongsToBooking({ ...attempt, customerId: OTHER_ID }, matchingBooking),
    false,
  );
  assert.equal(
    paymentAttemptBelongsToBooking({ ...attempt, managerId: OTHER_ID }, matchingBooking),
    false,
  );
});

test("payment profile validation reports missing contact number separately from missing email", () => {
  const missingContact = resolvePaymentProfileContact({
    email: "customer@example.com",
    profile: {},
  });
  assert.deepEqual(missingContact, {
    ok: false,
    issue: "MissingContactNumber",
  });
  assert.match(paymentProfileIssueMessage("MissingContactNumber"), /contact number/i);
  assert.match(paymentProfileIssueMessage("MissingContactNumber"), /Stripe/i);

  const missingEmail = resolvePaymentProfileContact({
    email: "   ",
    profile: { contactNumber: "01700000000" },
  });
  assert.deepEqual(missingEmail, { ok: false, issue: "MissingEmail" });
  assert.match(paymentProfileIssueMessage("MissingEmail"), /email/i);
  assert.match(paymentProfileIssueMessage("MissingEmail"), /Stripe/i);

  assert.notEqual(
    paymentProfileIssueMessage("MissingContactNumber"),
    paymentProfileIssueMessage("MissingEmail"),
  );
});

test("payment profile validation accepts trimmed contact number and email", () => {
  assert.deepEqual(
    resolvePaymentProfileContact({
      email: "  customer@example.com  ",
      profile: { contactNumber: " 01700000000 " },
    }),
    {
      ok: true,
      contactNumber: "01700000000",
      email: "customer@example.com",
    },
  );
});
