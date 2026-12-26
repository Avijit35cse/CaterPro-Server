import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";
import { VERIFIED_PAID_MATCH } from "../src/data/aggregations.js";
import {
  buildConfirmedEventProgressFilter,
  buildPendingDecisionFilter,
  getNextEventProgress,
  isBookingDecidable,
  resolveBookingDecision,
} from "../src/modules/bookings/booking-rules.js";
import { assertAllowedBodyKeys } from "../src/modules/shared/validation.js";

const MANAGER_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const OTHER_MANAGER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const BOOKING_ID = new ObjectId("0123456789abcdef01234567");

test("event progress accepts only the exact confirmed sequence", () => {
  let progress: "Not Started" | "Preparation" | "In Progress" | "Completed" = "Not Started";
  const visited: string[] = [progress];

  while (true) {
    const next = getNextEventProgress(progress);
    if (!next) break;
    progress = next;
    visited.push(progress);
  }

  assert.deepEqual(visited, ["Not Started", "Preparation", "In Progress", "Completed"]);
});

test("event progress rejects skips, repeats, reverse transitions, and non-confirmed states", () => {
  // Skips are impossible because only one next value is ever returned.
  assert.equal(getNextEventProgress("Not Started"), "Preparation");
  assert.notEqual(getNextEventProgress("Not Started"), "In Progress");
  assert.notEqual(getNextEventProgress("Not Started"), "Completed");
  assert.notEqual(getNextEventProgress("Preparation"), "Completed");

  // Repeats and reverse moves have no allowed forward transition to themselves.
  for (const current of ["Preparation", "In Progress", "Completed", "Not Applicable"] as const) {
    const next = getNextEventProgress(current);
    assert.notEqual(next, current);
  }
  assert.equal(getNextEventProgress("Completed"), null);
  assert.equal(getNextEventProgress("Not Applicable"), null);
});

test("accept/reject eligibility allows only Pending requests and prevents repeated decisions", () => {
  assert.equal(isBookingDecidable("Pending"), true);
  for (const status of ["Confirmed", "Rejected", "Cancelled"] as const) {
    assert.equal(isBookingDecidable(status), false);
  }
});

test("Accept confirms with Not Started; Reject rejects with Not Applicable", () => {
  assert.deepEqual(resolveBookingDecision("Accept"), {
    bookingStatus: "Confirmed",
    eventProgress: "Not Started",
  });
  assert.deepEqual(resolveBookingDecision("Reject"), {
    bookingStatus: "Rejected",
    eventProgress: "Not Applicable",
  });
});

test("manager ownership filters always include trusted managerId and required state", () => {
  const decisionFilter = buildPendingDecisionFilter(BOOKING_ID, MANAGER_ID);
  assert.equal(decisionFilter._id, BOOKING_ID);
  assert.equal(decisionFilter.managerId, MANAGER_ID);
  assert.notEqual(decisionFilter.managerId, OTHER_MANAGER_ID);
  assert.equal(decisionFilter.bookingStatus, "Pending");

  const progressFilter = buildConfirmedEventProgressFilter(BOOKING_ID, MANAGER_ID, "Preparation");
  assert.equal(progressFilter._id, BOOKING_ID);
  assert.equal(progressFilter.managerId, MANAGER_ID);
  assert.equal(progressFilter.bookingStatus, "Confirmed");
  assert.equal(progressFilter.eventProgress, "Preparation");
});

test("verified revenue filter accepts only Paid attempts verified by backend", () => {
  assert.equal(VERIFIED_PAID_MATCH.attemptStatus, "Paid");
  assert.equal(VERIFIED_PAID_MATCH["verification.verifiedByBackend"], true);

  const attempts = [
    { attemptStatus: "Paid", verification: { verifiedByBackend: true }, amount: 1000 },
    { attemptStatus: "Paid", verification: { verifiedByBackend: false }, amount: 2000 },
    { attemptStatus: "Failed", verification: { verifiedByBackend: true }, amount: 3000 },
    { attemptStatus: "Pending", verification: {}, amount: 4000 },
    { attemptStatus: "Refunded", verification: { verifiedByBackend: true }, amount: 5000 },
  ];
  const included = attempts.filter(
    (attempt) =>
      attempt.attemptStatus === VERIFIED_PAID_MATCH.attemptStatus &&
      attempt.verification.verifiedByBackend === VERIFIED_PAID_MATCH["verification.verifiedByBackend"],
  );
  assert.equal(included.length, 1);
  assert.equal(
    included.reduce((total, attempt) => total + attempt.amount, 0),
    1000,
  );
});

test("manager decision/progress payloads reject client-supplied price, ownership, or payment fields", () => {
  for (const field of [
    "pricePerPerson",
    "totalAmount",
    "managerId",
    "role",
    "bookingPaymentOutcome",
    "paymentStatus",
    "bookingStatus",
    "customerId",
  ]) {
    const details: Parameters<typeof assertAllowedBodyKeys>[2] = [];
    assertAllowedBodyKeys({ decision: "Accept", [field]: "tampered" }, ["decision"], details);
    assert.ok(
      details.some((detail) => detail.field === field),
      `expected ${field} to be rejected`,
    );
  }

  const progressAllowedDetails: Parameters<typeof assertAllowedBodyKeys>[2] = [];
  assertAllowedBodyKeys({ eventProgress: "Completed" }, ["eventProgress"], progressAllowedDetails);
  assert.deepEqual(progressAllowedDetails, []);

  const progressDetails: Parameters<typeof assertAllowedBodyKeys>[2] = [];
  assertAllowedBodyKeys(
    { eventProgress: "Completed", bookingStatus: "Completed", price: 1 },
    ["eventProgress"],
    progressDetails,
  );
  assert.deepEqual(
    progressDetails.map((detail) => detail.field).sort(),
    ["bookingStatus", "price"],
  );
});
