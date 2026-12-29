import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, ObjectId } from "mongodb";
import {
  buildAdminBookingFilter,
  calculateBookingTotal,
  getNextEventProgress,
  isBookingCancellable,
  parseBookingCreationInput,
  validateEventDateRange,
} from "../src/modules/bookings/booking-rules.js";
import { ApiError } from "../src/utils/api-error.js";

const PACKAGE_ID = "0123456789abcdef01234567";
const NOW = new Date("2026-06-15T12:00:00.000Z");

function validBookingBody(overrides: Record<string, unknown> = {}) {
  return {
    packageId: PACKAGE_ID,
    eventType: "Wedding reception",
    eventDate: "2026-06-20T00:00:00.000Z",
    eventLocation: "Dhaka",
    guestCount: 100,
    ...overrides,
  };
}

function expectValidationError(
  action: () => unknown,
  field: string,
): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.equal(error.code, "VALIDATION_ERROR");
    assert.ok(
      error.details?.some((detail) => detail.field === field),
      `expected validation detail for ${field}`,
    );
    return true;
  });
}

test("calculateBookingTotal multiplies the booking-time price by guest count", () => {
  assert.equal(calculateBookingTotal("500", 100).toString(), "50000.00");
  assert.equal(calculateBookingTotal(Decimal128.fromString("1200.50"), 3).toString(), "3601.50");
  assert.equal(calculateBookingTotal("0.1", 3).toString(), "0.30");
  assert.equal(calculateBookingTotal("0.3333", 3).toString(), "1.00");
  assert.equal(calculateBookingTotal("12.3456", 100_000).toString(), "1234560.00");
});

test("calculateBookingTotal rejects invalid guest counts and prices", () => {
  assert.throws(() => calculateBookingTotal("500", 0));
  assert.throws(() => calculateBookingTotal("500", -1));
  assert.throws(() => calculateBookingTotal("500", 1.5));
  assert.throws(() => calculateBookingTotal("not-a-price", 2));
});

test("parseBookingCreationInput accepts valid input including arbitrary non-empty event types", () => {
  for (const eventType of ["Wedding reception", "Corporate dinner", "Mehndi / Holud night"]) {
    const parsed = parseBookingCreationInput(
      validBookingBody({ eventType, specialRequirements: "  Vegetarian options  " }),
      NOW,
    );
    assert.equal(parsed.packageId.toHexString(), PACKAGE_ID);
    assert.equal(parsed.eventType, eventType);
    assert.equal(parsed.eventDate.toISOString(), "2026-06-20T00:00:00.000Z");
    assert.equal(parsed.guestCount, 100);
    assert.equal(parsed.specialRequirements, "Vegetarian options");
  }
});

test("parseBookingCreationInput accepts the current UTC day as an event date", () => {
  const parsed = parseBookingCreationInput(
    validBookingBody({ eventDate: "2026-06-15T00:00:00.000Z" }),
    NOW,
  );
  assert.equal(parsed.eventDate.toISOString(), "2026-06-15T00:00:00.000Z");
});

test("parseBookingCreationInput rejects past and malformed event dates", () => {
  expectValidationError(
    () => parseBookingCreationInput(validBookingBody({ eventDate: "2026-06-14T23:59:59.000Z" }), NOW),
    "eventDate",
  );
  expectValidationError(
    () => parseBookingCreationInput(validBookingBody({ eventDate: "20-06-2026" }), NOW),
    "eventDate",
  );
  expectValidationError(
    () => parseBookingCreationInput(validBookingBody({ eventDate: "not-a-date" }), NOW),
    "eventDate",
  );
});

test("parseBookingCreationInput rejects missing fields and invalid guest counts", () => {
  expectValidationError(
    () => parseBookingCreationInput({ ...validBookingBody(), packageId: undefined }, NOW),
    "packageId",
  );
  expectValidationError(
    () => parseBookingCreationInput(validBookingBody({ packageId: "not-an-object-id" }), NOW),
    "packageId",
  );
  expectValidationError(
    () => parseBookingCreationInput(validBookingBody({ eventType: "   " }), NOW),
    "eventType",
  );
  expectValidationError(
    () => parseBookingCreationInput(validBookingBody({ eventLocation: "" }), NOW),
    "eventLocation",
  );
  for (const guestCount of [0, -5, 1.5, "abc", undefined]) {
    expectValidationError(
      () => parseBookingCreationInput(validBookingBody({ guestCount }), NOW),
      "guestCount",
    );
  }
});

test("parseBookingCreationInput rejects client-supplied price, total, status, and ownership fields", () => {
  for (const field of [
    "pricePerPerson",
    "totalAmount",
    "price",
    "total",
    "bookingStatus",
    "eventProgress",
    "bookingPaymentOutcome",
    "customerId",
    "managerId",
    "role",
    "paid",
  ]) {
    expectValidationError(
      () => parseBookingCreationInput(validBookingBody({ [field]: "tampered" }), NOW),
      field,
    );
  }
});

test("getNextEventProgress enforces the normal sequence and forbids skips or reverse transitions", () => {
  assert.equal(getNextEventProgress("Not Started"), "Preparation");
  assert.equal(getNextEventProgress("Preparation"), "In Progress");
  assert.equal(getNextEventProgress("In Progress"), "Completed");
  assert.equal(getNextEventProgress("Completed"), null);
  assert.equal(getNextEventProgress("Not Applicable"), null);
});

test("isBookingCancellable allows only Pending bookings", () => {
  assert.equal(isBookingCancellable("Pending"), true);
  assert.equal(isBookingCancellable("Confirmed"), false);
  assert.equal(isBookingCancellable("Rejected"), false);
  assert.equal(isBookingCancellable("Cancelled"), false);
});

test("buildAdminBookingFilter builds backend filters for Admin booking search", () => {
  const managerId = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
  const attemptBookingId = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
  const from = new Date("2026-06-01T00:00:00.000Z");
  const to = new Date("2026-06-30T23:59:59.000Z");

  const filter = buildAdminBookingFilter({
    bookingStatus: "Confirmed",
    eventProgress: "Completed",
    paymentOutcome: "Paid",
    eventDateFrom: from,
    eventDateTo: to,
    customerName: "Amina (test)",
    managerId,
    bookingIdsForAttemptStatus: [attemptBookingId],
  });

  assert.deepEqual(filter, {
    $and: [
      { bookingStatus: "Confirmed" },
      { eventProgress: "Completed" },
      { bookingPaymentOutcome: "Paid" },
      { "event.eventDate": { $gte: from, $lte: to } },
      {
        "customerSnapshot.name": {
          $regex: "Amina \\(test\\)",
          $options: "i",
        },
      },
      { managerId },
      { _id: { $in: [attemptBookingId] } },
    ],
  });

  assert.deepEqual(buildAdminBookingFilter({}), {});
  assert.deepEqual(
    buildAdminBookingFilter({ customerName: "Amina" }),
    {
      "customerSnapshot.name": {
        $regex: "Amina",
        $options: "i",
      },
    },
  );
});

test("validateEventDateRange rejects reversed Admin event-date filters", () => {
  const details: Parameters<typeof validateEventDateRange>[2] = [];
  validateEventDateRange(
    new Date("2026-06-30T00:00:00.000Z"),
    new Date("2026-06-01T00:00:00.000Z"),
    details,
  );
  assert.equal(details.length, 1);
  assert.equal(details[0]?.field, "eventDateTo");
  assert.equal(details[0]?.message, "Must be on or after eventDateFrom.");

  const validDetails: Parameters<typeof validateEventDateRange>[2] = [];
  validateEventDateRange(
    new Date("2026-06-01T00:00:00.000Z"),
    new Date("2026-06-30T00:00:00.000Z"),
    validDetails,
  );
  assert.equal(validDetails.length, 0);
});
