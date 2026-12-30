import type { ObjectId } from "mongodb";
import type { MongoFilter, MongoUpdate } from "../../data/mongo-types.js";
import type { ApiErrorDetail } from "../../types/api.js";
import type { BookingDocument } from "../bookings/booking.types.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import {
  BOOKING_ISSUE_STATUSES,
  type BookingIssueAdminNoteDocument,
  type BookingIssueDocument,
  type BookingIssueInsertDocument,
  type BookingIssueStatus,
  type BookingIssueStatusHistoryEntryDocument,
} from "./booking-issue.types.js";

export const MAX_BOOKING_ISSUE_DESCRIPTION_LENGTH = 2000;
export const MAX_BOOKING_ISSUE_NOTE_LENGTH = 2000;

export interface ParsedBookingIssueInput {
  readonly description: string;
}

export interface ParsedBookingIssueNoteInput {
  readonly note: string;
}

export interface ParsedBookingIssueStatusInput {
  readonly status: BookingIssueStatus;
}

/**
 * Validates a Customer issue report. Only the free-text description is
 * accepted; clients cannot supply identifiers, statuses, or payment fields.
 * No issue categories are invented.
 */
export function parseBookingIssueInput(rawBody: unknown): ParsedBookingIssueInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, ["description"], details);
  const description = parseString(
    body.description,
    "description",
    { required: true, maxLength: MAX_BOOKING_ISSUE_DESCRIPTION_LENGTH },
    details,
  );

  throwIfInvalid(details);
  return { description: description! };
}

/**
 * Validates an append-only internal Admin handling note. Status, booking, and
 * payment fields are intentionally rejected because no resolution transition
 * is confirmed.
 */
export function parseBookingIssueNoteInput(rawBody: unknown): ParsedBookingIssueNoteInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, ["note"], details);
  const note = parseString(
    body.note,
    "note",
    { required: true, maxLength: MAX_BOOKING_ISSUE_NOTE_LENGTH },
    details,
  );

  throwIfInvalid(details);
  return { note: note! };
}

/** Validates the Admin-controlled Open/Resolved issue status transition. */
export function parseBookingIssueStatusInput(
  rawBody: unknown,
): ParsedBookingIssueStatusInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, ["status"], details);
  const status = body.status;
  if (
    typeof status !== "string" ||
    !(BOOKING_ISSUE_STATUSES as readonly string[]).includes(status)
  ) {
    details.push({
      field: "status",
      message: `Must be one of: ${BOOKING_ISSUE_STATUSES.join(", ")}.`,
    });
  }

  throwIfInvalid(details);
  return { status: status as BookingIssueStatus };
}

/** Legacy issue records without a stored status are treated as Open. */
export function resolveBookingIssueStatus(
  issue: Pick<BookingIssueDocument, "status">,
): BookingIssueStatus {
  return issue.status ?? "Open";
}

/** Defense-in-depth ownership check for the booking being reported. */
export function isBookingOwnedByCustomer(
  booking: Pick<BookingDocument, "customerId">,
  customerId: ObjectId,
): boolean {
  return booking.customerId.equals(customerId);
}

/** Matches Open issues plus legacy records created before the status field existed. */
export function buildOpenBookingIssueStatusFilter(): MongoFilter<BookingIssueDocument> {
  return { $or: [{ status: "Open" }, { status: { $exists: false } }] };
}

/** Builds the Admin issue-list filter with optional booking and status filters. */
export function buildBookingIssueListFilter(
  input: {
    readonly bookingId?: ObjectId;
    readonly status?: BookingIssueStatus;
  } = {},
): MongoFilter<BookingIssueDocument> {
  const conditions: MongoFilter<BookingIssueDocument>[] = [];
  if (input.bookingId) conditions.push({ bookingId: input.bookingId });
  if (input.status === "Open") {
    conditions.push(buildOpenBookingIssueStatusFilter());
  } else if (input.status === "Resolved") {
    conditions.push({ status: "Resolved" });
  }

  if (conditions.length === 0) return {};
  return conditions.length === 1 ? conditions[0]! : { $and: conditions };
}

/**
 * Builds a separate immutable report document. Repeated submissions create
 * distinct records because no duplicate-suppression rule is confirmed.
 */
export function buildBookingIssueInsert(input: {
  readonly bookingId: ObjectId;
  readonly customerId: ObjectId;
  readonly description: string;
  readonly now: Date;
}): BookingIssueInsertDocument {
  return {
    bookingId: input.bookingId,
    customerId: input.customerId,
    description: input.description,
    status: "Open",
    statusHistory: [],
    adminNotes: [],
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/**
 * Builds an append-only issue update. The only touched collection/document
 * fields are the issue's adminNotes and updatedAt; no booking or payment field
 * is part of this update.
 */
export function buildAdminIssueNoteUpdate(
  note: BookingIssueAdminNoteDocument,
  updatedAt: Date,
): MongoUpdate<BookingIssueDocument> {
  return {
    $push: { adminNotes: note },
    $set: { updatedAt },
  };
}

/**
 * Builds an Admin issue-status update. It appends statusHistory and touches
 * only issue state; booking, payment, and account collections are never part
 * of this update.
 */
export function buildAdminIssueStatusUpdate(
  status: BookingIssueStatus,
  entry: BookingIssueStatusHistoryEntryDocument,
  updatedAt: Date,
): MongoUpdate<BookingIssueDocument> {
  const unsetFields: Record<string, ""> = {};
  if (status === "Open") {
    unsetFields.resolvedAt = "";
    unsetFields.resolvedBy = "";
  }

  return {
    $set: {
      status,
      updatedAt,
      ...(status === "Resolved"
        ? { resolvedAt: updatedAt, resolvedBy: entry.changedBy }
        : {}),
    },
    $push: { statusHistory: entry },
    ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
  };
}
