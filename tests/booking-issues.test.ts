import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import { Decimal128, ObjectId } from "mongodb";
import { requireRole } from "../src/middlewares/authorize.middleware.js";
import {
  buildAdminIssueNoteUpdate,
  buildAdminIssueStatusUpdate,
  buildBookingIssueInsert,
  buildBookingIssueListFilter,
  isBookingOwnedByCustomer,
  MAX_BOOKING_ISSUE_DESCRIPTION_LENGTH,
  MAX_BOOKING_ISSUE_NOTE_LENGTH,
  parseBookingIssueInput,
  parseBookingIssueNoteInput,
  parseBookingIssueStatusInput,
  resolveBookingIssueStatus,
} from "../src/modules/booking-issues/booking-issue-rules.js";
import type {
  BookingIssueDocument,
  StoredBookingIssueDocument,
} from "../src/modules/booking-issues/booking-issue.types.js";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";
import {
  toBookingIssueCreatedDto,
  toBookingIssueDto,
} from "../src/modules/shared/dto.js";
import { ApiError } from "../src/utils/api-error.js";

const CUSTOMER_A = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const CUSTOMER_B = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const ADMIN_ID = new ObjectId("cccccccccccccccccccccccc");
const BOOKING_ID = new ObjectId("dddddddddddddddddddddddd");
const ISSUE_ID = new ObjectId("eeeeeeeeeeeeeeeeeeeeeeee");
const NOW = new Date("2026-12-30T10:00:00.000Z");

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

function runRoleCheck(
  requiredRole: "Customer" | "Admin",
  role?: "Customer" | "Catering Manager" | "Admin",
): { readonly nextCalls: number; readonly error: unknown } {
  let nextCalls = 0;
  let error: unknown;
  const req = {
    auth: role
      ? { trustedUserId: "a".repeat(24), trustedRole: role }
      : undefined,
  } as unknown as Request;
  const res = {} as Response;
  const next: NextFunction = (nextError?: unknown) => {
    nextCalls += 1;
    error = nextError;
  };

  requireRole(requiredRole)(req, res, next);
  return { nextCalls, error };
}

function issueDocument(
  overrides: Partial<StoredBookingIssueDocument> = {},
): StoredBookingIssueDocument {
  return {
    _id: ISSUE_ID,
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_A,
    description: "The event address in this booking is incorrect.",
    status: "Open",
    statusHistory: [],
    adminNotes: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function bookingDocument(): StoredBookingDocument {
  return {
    _id: BOOKING_ID,
    bookingReference: "CP-20261230-ABC123",
    customerId: CUSTOMER_A,
    managerId: new ObjectId("ffffffffffffffffffffffff"),
    packageId: new ObjectId("111111111111111111111111"),
    pricingSnapshot: {
      pricePerPerson: Decimal128.fromString("850"),
      guestCount: 100,
      totalAmount: Decimal128.fromString("85000.00"),
      currency: "BDT",
      calculatedAt: NOW,
    },
    event: {
      eventDate: new Date("2027-01-15T00:00:00.000Z"),
      eventType: "Wedding reception",
      location: "Dhaka",
    },
    bookingStatus: "Confirmed",
    eventProgress: "In Progress",
    bookingPaymentOutcome: "Awaiting Payment",
    packageSnapshot: {
      packageName: "Wedding Feast",
      menuItems: [],
    },
    customerSnapshot: { name: "Amina Rahman" },
    createdAt: NOW,
    updatedAt: NOW,
  } as StoredBookingDocument;
}

test("booking issue input trims valid free-text descriptions and Admin notes", () => {
  assert.deepEqual(
    parseBookingIssueInput({ description: "  The event address is incorrect.  " }),
    { description: "The event address is incorrect." },
  );
  assert.deepEqual(
    parseBookingIssueNoteInput({ note: "  Contacted the customer for clarification.  " }),
    { note: "Contacted the customer for clarification." },
  );
});

test("invalid booking issue descriptions and Admin notes are rejected", () => {
  for (const description of [undefined, "", "   ", 42, "x".repeat(MAX_BOOKING_ISSUE_DESCRIPTION_LENGTH + 1)]) {
    expectValidationError(() => parseBookingIssueInput({ description }), "description");
  }
  for (const note of [undefined, "", "   ", 42, "x".repeat(MAX_BOOKING_ISSUE_NOTE_LENGTH + 1)]) {
    expectValidationError(() => parseBookingIssueNoteInput({ note }), "note");
  }
});

test("issue reporting rejects privileged status, ownership, payment, and account fields", () => {
  for (const field of [
    "bookingId",
    "bookingStatus",
    "eventProgress",
    "bookingPaymentOutcome",
    "paymentStatus",
    "customerId",
    "managerId",
    "role",
    "status",
    "amount",
    "totalAmount",
    "verifiedPayment",
    "adminNotes",
  ]) {
    expectValidationError(
      () => parseBookingIssueInput({ description: "A valid issue", [field]: "tampered" }),
      field,
    );
  }

  for (const field of [
    "bookingId",
    "bookingStatus",
    "eventProgress",
    "bookingPaymentOutcome",
    "paymentStatus",
    "customerId",
    "managerId",
    "role",
    "status",
    "amount",
    "adminNotes",
    "recordedBy",
    "recordedAt",
  ]) {
    expectValidationError(
      () => parseBookingIssueNoteInput({ note: "Reviewed the issue", [field]: "tampered" }),
      field,
    );
  }
});

test("Admin issue status input accepts only Open or Resolved and rejects extra fields", () => {
  assert.deepEqual(parseBookingIssueStatusInput({ status: "Open" }), { status: "Open" });
  assert.deepEqual(parseBookingIssueStatusInput({ status: "Resolved" }), { status: "Resolved" });

  for (const status of [undefined, "", "Pending", "Closed", 1]) {
    expectValidationError(() => parseBookingIssueStatusInput({ status }), "status");
  }
  for (const field of [
    "bookingId",
    "bookingStatus",
    "eventProgress",
    "bookingPaymentOutcome",
    "paymentStatus",
    "customerId",
    "role",
    "amount",
    "adminNotes",
  ]) {
    expectValidationError(
      () => parseBookingIssueStatusInput({ status: "Resolved", [field]: "tampered" }),
      field,
    );
  }
});

test("only Customers can submit booking issue reports", () => {
  const customer = runRoleCheck("Customer", "Customer");
  assert.equal(customer.nextCalls, 1);
  assert.equal(customer.error, undefined);

  for (const role of ["Catering Manager", "Admin"] as const) {
    const blocked = runRoleCheck("Customer", role);
    assert.equal(blocked.nextCalls, 1);
    assert.ok(blocked.error instanceof ApiError);
    assert.equal(blocked.error.status, 403);
  }

  const unauthenticated = runRoleCheck("Customer");
  assert.equal(unauthenticated.nextCalls, 1);
  assert.ok(unauthenticated.error instanceof ApiError);
  assert.equal(unauthenticated.error.status, 401);
});

test("only Admins can access booking issue management endpoints", () => {
  const admin = runRoleCheck("Admin", "Admin");
  assert.equal(admin.nextCalls, 1);
  assert.equal(admin.error, undefined);

  for (const role of ["Customer", "Catering Manager"] as const) {
    const blocked = runRoleCheck("Admin", role);
    assert.equal(blocked.nextCalls, 1);
    assert.ok(blocked.error instanceof ApiError);
    assert.equal(blocked.error.status, 403);
  }

  const unauthenticated = runRoleCheck("Admin");
  assert.equal(unauthenticated.nextCalls, 1);
  assert.ok(unauthenticated.error instanceof ApiError);
  assert.equal(unauthenticated.error.status, 401);
});

test("a booking is reportable only by the Customer who owns it", () => {
  const booking = bookingDocument();
  assert.equal(isBookingOwnedByCustomer(booking, CUSTOMER_A), true);
  assert.equal(isBookingOwnedByCustomer(booking, CUSTOMER_B), false);
});

test("Admin issue list filter supports booking and Open/Resolved status filters", () => {
  assert.deepEqual(buildBookingIssueListFilter(), {});
  assert.deepEqual(buildBookingIssueListFilter({ bookingId: BOOKING_ID }), {
    bookingId: BOOKING_ID,
  });
  assert.deepEqual(buildBookingIssueListFilter({ status: "Open" }), {
    $or: [{ status: "Open" }, { status: { $exists: false } }],
  });
  assert.deepEqual(buildBookingIssueListFilter({ status: "Resolved" }), {
    status: "Resolved",
  });
  assert.deepEqual(
    buildBookingIssueListFilter({ bookingId: BOOKING_ID, status: "Open" }),
    {
      $and: [
        { bookingId: BOOKING_ID },
        { $or: [{ status: "Open" }, { status: { $exists: false } }] },
      ],
    },
  );
  const serialized = JSON.stringify(buildBookingIssueListFilter({ bookingId: BOOKING_ID }));
  assert.equal(serialized.includes("bookingPaymentOutcome"), false);
  assert.equal(serialized.includes("verifiedPayment"), false);
});

test("repeated reports are separate issue records and never carry booking or payment mutations", () => {
  const first = buildBookingIssueInsert({
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_A,
    description: "The event address is incorrect.",
    now: NOW,
  });
  const second = buildBookingIssueInsert({
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_A,
    description: "The event address is incorrect.",
    now: NOW,
  });

  assert.notStrictEqual(first, second);
  assert.equal((first as BookingIssueDocument).bookingId, BOOKING_ID);
  assert.equal((second as BookingIssueDocument).bookingId, BOOKING_ID);
  assert.deepEqual(Object.keys(first).sort(), [
    "adminNotes",
    "bookingId",
    "createdAt",
    "customerId",
    "description",
    "status",
    "statusHistory",
    "updatedAt",
  ]);
  assert.equal(first.status, "Open");
  assert.deepEqual(first.statusHistory, []);
  for (const forbidden of [
    "bookingStatus",
    "eventProgress",
    "bookingPaymentOutcome",
    "verifiedPayment",
    "role",
    "amount",
  ]) {
    assert.equal(forbidden in first, false);
  }
  assert.deepEqual(first.adminNotes, []);
});

test("Admin note update appends only to the issue and cannot mutate booking or payment fields", () => {
  const note = {
    note: "Reviewed the booking evidence.",
    recordedBy: ADMIN_ID,
    recordedAt: NOW,
  };
  const update = buildAdminIssueNoteUpdate(note, NOW);

  assert.deepEqual(update, {
    $push: { adminNotes: note },
    $set: { updatedAt: NOW },
  });
  const serialized = JSON.stringify(update);
  for (const forbidden of [
    "bookingStatus",
    "eventProgress",
    "bookingPaymentOutcome",
    "verifiedPayment",
    "attemptStatus",
    "role",
    "managerActive",
    "amount",
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test("Admin issue status update appends history and never mutates booking or payment fields", () => {
  const entry = {
    from: "Open",
    to: "Resolved",
    changedBy: ADMIN_ID,
    changedAt: NOW,
  } as const;
  const resolved = buildAdminIssueStatusUpdate("Resolved", entry, NOW);
  assert.deepEqual(resolved, {
    $set: {
      status: "Resolved",
      updatedAt: NOW,
      resolvedAt: NOW,
      resolvedBy: ADMIN_ID,
    },
    $push: { statusHistory: entry },
  });

  const reopened = buildAdminIssueStatusUpdate(
    "Open",
    { ...entry, from: "Resolved", to: "Open" },
    NOW,
  );
  assert.deepEqual(reopened, {
    $set: { status: "Open", updatedAt: NOW },
    $push: {
      statusHistory: { ...entry, from: "Resolved", to: "Open" },
    },
    $unset: { resolvedAt: "", resolvedBy: "" },
  });

  for (const update of [resolved, reopened]) {
    const serialized = JSON.stringify(update);
    for (const forbidden of [
      "bookingStatus",
      "eventProgress",
      "bookingPaymentOutcome",
      "verifiedPayment",
      "attemptStatus",
      "refund",
      "amount",
    ]) {
      assert.equal(serialized.includes(forbidden), false);
    }
  }
});

test("legacy issue records without a status resolve as Open", () => {
  const legacy = issueDocument();
  delete (legacy as { status?: string }).status;
  assert.equal(resolveBookingIssueStatus(legacy), "Open");
  assert.equal(resolveBookingIssueStatus({ status: "Resolved" }), "Resolved");
});

test("Admin issue DTO serializes report notes and booking context without BSON values", () => {
  const issue = issueDocument({
    adminNotes: [
      {
        note: "Reviewed the booking evidence.",
        recordedBy: ADMIN_ID,
        recordedAt: NOW,
      },
    ],
  });
  const dto = toBookingIssueDto(issue, bookingDocument());

  assert.equal(dto.id, ISSUE_ID.toHexString());
  assert.equal(dto.bookingId, BOOKING_ID.toHexString());
  assert.equal(dto.customerId, CUSTOMER_A.toHexString());
  assert.equal(dto.status, "Open");
  assert.deepEqual(dto.statusHistory, []);
  assert.deepEqual(dto.adminNotes, [
    {
      note: "Reviewed the booking evidence.",
      recordedBy: ADMIN_ID.toHexString(),
      recordedAt: NOW.toISOString(),
    },
  ]);
  assert.equal(dto.booking?.bookingReference, "CP-20261230-ABC123");
  assert.equal(dto.booking?.customerName, "Amina Rahman");
  assert.equal(dto.booking?.packageName, "Wedding Feast");
  assert.equal(dto.booking?.eventDate, "2027-01-15T00:00:00.000Z");
  assert.equal(dto.createdAt, NOW.toISOString());
});

test("Customer report receipt exposes only the submitted issue fields", () => {
  const receipt = toBookingIssueCreatedDto(issueDocument());

  assert.deepEqual(receipt, {
    id: ISSUE_ID.toHexString(),
    bookingId: BOOKING_ID.toHexString(),
    description: "The event address in this booking is incorrect.",
    createdAt: NOW.toISOString(),
  });
  assert.equal("adminNotes" in receipt, false);
  assert.equal("customerId" in receipt, false);
});
