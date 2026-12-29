import type { ObjectId } from "mongodb";
import type {
  MongoCollection,
  MongoInsertDocument,
  MongoStoredDocument,
} from "../../data/mongo-types.js";
import type {
  AuditTimestampsDocument,
  AuditTimestampsDto,
  EntityIdString,
  IsoUtcDateString,
} from "../../types/domain.js";
import type {
  BookingPaymentOutcome,
  BookingStatus,
  EventProgress,
} from "../bookings/booking.types.js";

/**
 * Internal Admin handling note on a reported booking issue.
 * Notes are append-only evidence of Admin review; they do not change booking,
 * payment, account, or issue state.
 */
export interface BookingIssueAdminNoteDocument {
  readonly note: string;
  readonly recordedBy: ObjectId;
  readonly recordedAt: Date;
}

/**
 * Persistence schema for reported booking issues.
 *
 * A Customer may report an issue only against their own booking. Multiple
 * reports for the same booking are stored separately because no duplicate or
 * resolution policy is confirmed. Reports never store or mutate booking
 * status, event progress, or payment fields.
 */
export interface BookingIssueDocument extends AuditTimestampsDocument {
  readonly bookingId: ObjectId;
  readonly customerId: ObjectId;
  readonly description: string;
  readonly adminNotes?: readonly BookingIssueAdminNoteDocument[];
}

/** Stored `bookingIssues` document returned by the MongoDB driver. */
export type StoredBookingIssueDocument = MongoStoredDocument<BookingIssueDocument>;

/** Insert shape for `bookingIssues` before MongoDB assigns `_id`. */
export type BookingIssueInsertDocument = MongoInsertDocument<BookingIssueDocument>;

/** Typed collection handle alias for `bookingIssues`. */
export type BookingIssueCollection = MongoCollection<BookingIssueDocument>;

/** JSON-safe internal Admin handling note DTO. */
export interface BookingIssueAdminNoteDto {
  readonly note: string;
  readonly recordedBy: EntityIdString;
  readonly recordedAt: IsoUtcDateString;
}

/** Minimal linked booking summary returned only to authorized Admins. */
export interface BookingIssueBookingSummaryDto {
  readonly id: EntityIdString;
  readonly bookingReference: string;
  readonly customerName?: string;
  readonly packageName: string;
  readonly eventDate: IsoUtcDateString;
  readonly bookingStatus: BookingStatus;
  readonly eventProgress: EventProgress;
  readonly bookingPaymentOutcome: BookingPaymentOutcome;
}

/** JSON-safe Admin booking-issue DTO. */
export interface BookingIssueDto extends AuditTimestampsDto {
  readonly id: EntityIdString;
  readonly bookingId: EntityIdString;
  readonly customerId: EntityIdString;
  readonly description: string;
  readonly adminNotes: readonly BookingIssueAdminNoteDto[];
  readonly booking?: BookingIssueBookingSummaryDto;
}

/** Minimal receipt returned to the Customer who submitted an issue report. */
export interface BookingIssueCreatedDto {
  readonly id: EntityIdString;
  readonly bookingId: EntityIdString;
  readonly description: string;
  readonly createdAt: IsoUtcDateString;
}
