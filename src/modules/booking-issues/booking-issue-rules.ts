import type { ObjectId } from "mongodb";
import type { MongoFilter, MongoUpdate } from "../../data/mongo-types.js";
import type { ApiErrorDetail } from "../../types/api.js";
import type { BookingDocument } from "../bookings/booking.types.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import type {
  BookingIssueAdminNoteDocument,
  BookingIssueDocument,
  BookingIssueInsertDocument,
} from "./booking-issue.types.js";

export const MAX_BOOKING_ISSUE_DESCRIPTION_LENGTH = 2000;
export const MAX_BOOKING_ISSUE_NOTE_LENGTH = 2000;

export interface ParsedBookingIssueInput {
  readonly description: string;
}

export interface ParsedBookingIssueNoteInput {
  readonly note: string;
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

/** Defense-in-depth ownership check for the booking being reported. */
export function isBookingOwnedByCustomer(
  booking: Pick<BookingDocument, "customerId">,
  customerId: ObjectId,
): boolean {
  return booking.customerId.equals(customerId);
}

/** Builds the Admin issue-list filter; no status or category model exists. */
export function buildBookingIssueListFilter(
  input: { readonly bookingId?: ObjectId } = {},
): MongoFilter<BookingIssueDocument> {
  return input.bookingId ? { bookingId: input.bookingId } : {};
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
