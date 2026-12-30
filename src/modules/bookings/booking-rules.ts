import { Decimal128, ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import type { ApiErrorDetail } from "../../types/api.js";
import {
  OBJECT_ID_PATTERN,
  assertAllowedBodyKeys,
  parseIsoDate,
  parsePositiveInteger,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import type {
  BookingDocument,
  BookingPaymentOutcome,
  BookingStatus,
  EventProgress,
} from "./booking.types.js";

export interface ParsedBookingCreationInput {
  readonly packageId: ObjectId;
  readonly eventType: string;
  readonly eventDate: Date;
  readonly eventLocation: string;
  readonly guestCount: number;
  readonly specialRequirements?: string;
}

const BOOKING_CREATION_ALLOWED_KEYS = [
  "packageId",
  "eventType",
  "eventDate",
  "eventLocation",
  "guestCount",
  "specialRequirements",
] as const;

export const MAX_BOOKING_GUEST_COUNT = 100_000;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Validates a customer booking-creation payload (`FR-CUS-002/003`, `BR-BOOK-006/007`).
 * Privileged pricing/status/ownership fields and unknown keys are rejected.
 * Event dates before the current UTC calendar day are rejected.
 */
export function parseBookingCreationInput(
  rawBody: unknown,
  now: Date = new Date(),
): ParsedBookingCreationInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, BOOKING_CREATION_ALLOWED_KEYS, details);

  let packageId: ObjectId | undefined;
  const rawPackageId = body.packageId;
  if (rawPackageId === undefined || rawPackageId === null || rawPackageId === "") {
    details.push({ field: "packageId", message: "This field is required." });
  } else if (typeof rawPackageId !== "string" || !OBJECT_ID_PATTERN.test(rawPackageId)) {
    details.push({ field: "packageId", message: "Must be a 24-character hexadecimal identifier." });
  } else {
    packageId = new ObjectId(rawPackageId);
  }

  // Event type is any non-empty descriptor; no enum is enforced (BR-BOOK-007).
  const eventType = parseString(body.eventType, "eventType", { required: true, maxLength: 160 }, details);
  const eventDate = parseIsoDate(body.eventDate, "eventDate", { required: true }, details);
  const eventLocation = parseString(
    body.eventLocation,
    "eventLocation",
    { required: true, maxLength: 300 },
    details,
  );
  const guestCount = parsePositiveInteger(
    body.guestCount,
    "guestCount",
    { required: true, max: MAX_BOOKING_GUEST_COUNT },
    details,
  );
  const specialRequirements = parseString(
    body.specialRequirements,
    "specialRequirements",
    { maxLength: 2000 },
    details,
  );

  if (eventDate && eventDate.getTime() < startOfUtcDay(now).getTime()) {
    details.push({ field: "eventDate", message: "Event date cannot be in the past." });
  }

  throwIfInvalid(details);

  return {
    packageId: packageId!,
    eventType: eventType!,
    eventDate: eventDate!,
    eventLocation: eventLocation!,
    guestCount: guestCount!,
    ...(specialRequirements !== undefined ? { specialRequirements } : {}),
  };
}

function parseDecimalString(value: string): { readonly digits: bigint; readonly scale: number } {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) {
    throw new Error("Price per person must be a non-negative decimal string.");
  }
  const whole = match[1]!;
  const fraction = match[2] ?? "";
  return {
    digits: BigInt(`${whole}${fraction}`),
    scale: fraction.length,
  };
}

/**
 * Calculates the immutable booking total from the package's booking-time price
 * and guest count (`BR-BOOK-003/004`) using exact decimal math, rounded to two
 * decimal places. Never accepts client-supplied price or total values.
 */
export function calculateBookingTotal(
  pricePerPerson: string | Decimal128,
  guestCount: number,
): Decimal128 {
  if (!Number.isSafeInteger(guestCount) || guestCount < 1) {
    throw new Error("Guest count must be a positive integer.");
  }

  const priceText =
    typeof pricePerPerson === "string" ? pricePerPerson : pricePerPerson.toString();
  const { digits, scale } = parseDecimalString(priceText);
  const scaleFactor = 10n ** BigInt(scale);
  const totalScaled = digits * BigInt(guestCount);

  // Round half-up to two decimal places.
  const numerator = totalScaled * 100n;
  const cents = (numerator * 2n + scaleFactor) / (2n * scaleFactor);
  const whole = cents / 100n;
  const fraction = cents % 100n;
  return Decimal128.fromString(`${whole.toString()}.${fraction.toString().padStart(2, "0")}`);
}

const EVENT_PROGRESS_TRANSITIONS: Partial<
  Record<EventProgress, Extract<EventProgress, "Preparation" | "In Progress" | "Completed">>
> = {
  "Not Started": "Preparation",
  Preparation: "In Progress",
  "In Progress": "Completed",
};

/**
 * Returns the only allowed next event-progress value for a Confirmed booking
 * (`BR-STAT-009/010`), or null when no forward transition is allowed.
 */
export function getNextEventProgress(
  current: EventProgress,
): Extract<EventProgress, "Preparation" | "In Progress" | "Completed"> | null {
  return EVENT_PROGRESS_TRANSITIONS[current] ?? null;
}

/** Customers may cancel only their own Pending bookings (`BR-STAT-006/008`). */
export function isBookingCancellable(status: BookingStatus): boolean {
  return status === "Pending";
}

/** Managers may accept/reject only Pending booking requests (`BR-STAT-004/005`). */
export function isBookingDecidable(status: BookingStatus): boolean {
  return status === "Pending";
}

/** Approved quotation PDFs are available only for existing Confirmed bookings. */
export function isBookingQuotationEligible(status: BookingStatus): boolean {
  return status === "Confirmed";
}

export type BookingDecision = "Accept" | "Reject";

export type ResolvedBookingDecision =
  | { readonly bookingStatus: "Confirmed"; readonly eventProgress: "Not Started" }
  | { readonly bookingStatus: "Rejected"; readonly eventProgress: "Not Applicable" };

/** Maps an Accept/Reject decision to the only allowed status/progress pair. */
export function resolveBookingDecision(decision: BookingDecision): ResolvedBookingDecision {
  return decision === "Accept"
    ? { bookingStatus: "Confirmed", eventProgress: "Not Started" }
    : { bookingStatus: "Rejected", eventProgress: "Not Applicable" };
}

/**
 * Ownership-scoped conditional filter for manager decisions: only the owning
 * manager can update a booking, and only while it is still Pending.
 */
export function buildPendingDecisionFilter(bookingId: ObjectId, managerId: ObjectId) {
  return {
    _id: bookingId,
    managerId,
    bookingStatus: "Pending" as const,
  };
}

/**
 * Ownership-scoped conditional filter for event-progress updates: only the
 * owning manager can advance a Confirmed booking from its expected state.
 */
export function buildConfirmedEventProgressFilter(
  bookingId: ObjectId,
  managerId: ObjectId,
  expectedEventProgress: Extract<EventProgress, "Not Started" | "Preparation" | "In Progress">,
) {
  return {
    _id: bookingId,
    managerId,
    bookingStatus: "Confirmed" as const,
    eventProgress: expectedEventProgress,
  };
}

export interface AdminBookingFilterInput {
  readonly bookingStatus?: BookingStatus;
  readonly eventProgress?: EventProgress;
  readonly paymentOutcome?: BookingPaymentOutcome;
  readonly eventDateFrom?: Date;
  readonly eventDateTo?: Date;
  readonly customerName?: string;
  readonly managerId?: ObjectId;
  readonly bookingIdsForAttemptStatus?: readonly ObjectId[];
}

/** Builds the backend MongoDB filter for Admin booking search/filter queries. */
export function buildAdminBookingFilter(
  input: AdminBookingFilterInput,
): MongoFilter<BookingDocument> {
  const conditions: MongoFilter<BookingDocument>[] = [];

  if (input.bookingStatus) {
    conditions.push({ bookingStatus: input.bookingStatus });
  }
  if (input.eventProgress) {
    conditions.push({ eventProgress: input.eventProgress });
  }
  if (input.paymentOutcome) {
    conditions.push({ bookingPaymentOutcome: input.paymentOutcome });
  }
  if (input.eventDateFrom || input.eventDateTo) {
    const eventDate: { $gte?: Date; $lte?: Date } = {};
    if (input.eventDateFrom) eventDate.$gte = input.eventDateFrom;
    if (input.eventDateTo) eventDate.$lte = input.eventDateTo;
    conditions.push({ "event.eventDate": eventDate });
  }
  if (input.customerName) {
    conditions.push({
      "customerSnapshot.name": {
        $regex: input.customerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        $options: "i",
      },
    });
  }
  if (input.managerId) {
    conditions.push({ managerId: input.managerId });
  }
  if (input.bookingIdsForAttemptStatus !== undefined) {
    conditions.push({ _id: { $in: [...input.bookingIdsForAttemptStatus] } });
  }

  return conditions.length === 0
    ? {}
    : conditions.length === 1
      ? conditions[0]!
      : { $and: conditions };
}

/** Ensures an event-date filter range is ordered when both bounds are supplied. */
export function validateEventDateRange(
  from: Date | undefined,
  to: Date | undefined,
  details: ApiErrorDetail[],
): void {
  if (from && to && from.getTime() > to.getTime()) {
    details.push({
      field: "eventDateTo",
      message: "Must be on or after eventDateFrom.",
    });
  }
}
