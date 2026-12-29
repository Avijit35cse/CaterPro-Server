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
import type { ReviewRating } from "../reviews/review.types.js";

/** Fixed anonymous attribution allowed on public testimonials. */
export const TESTIMONIAL_ATTRIBUTION = "CaterPro Customer" as const;

/**
 * Explicit Admin-curated publication artifact referencing a private review.
 * The review itself remains private; only a document with isPublished=true is
 * eligible for public testimonial responses.
 */
export interface TestimonialPublicationDocument extends AuditTimestampsDocument {
  readonly reviewId: ObjectId;
  readonly isPublished: boolean;
  readonly publishedBy?: ObjectId;
  readonly publishedAt?: Date;
  readonly unpublishedBy?: ObjectId;
  readonly unpublishedAt?: Date;
}

/** Stored `testimonials` publication document. */
export type StoredTestimonialPublicationDocument =
  MongoStoredDocument<TestimonialPublicationDocument>;

/** Insert shape for `testimonials` before MongoDB assigns `_id`. */
export type TestimonialPublicationInsertDocument =
  MongoInsertDocument<TestimonialPublicationDocument>;

/** Typed collection handle alias for `testimonials`. */
export type TestimonialPublicationCollection = MongoCollection<TestimonialPublicationDocument>;

/**
 * Public testimonial DTO allowlist.
 * Intentionally contains no database IDs, review/booking/customer/package
 * references, customer names, profile fields, or contact information.
 */
export interface PublicTestimonialDto {
  readonly rating: ReviewRating;
  readonly text?: string;
  readonly attribution: typeof TESTIMONIAL_ATTRIBUTION;
  readonly publishedAt: IsoUtcDateString;
}

/** Admin-only publication state included with review moderation records. */
export interface AdminReviewPublicationDto {
  readonly isPublished: boolean;
  readonly publishedAt?: IsoUtcDateString;
  readonly unpublishedAt?: IsoUtcDateString;
}

/** Admin-only review moderation DTO; internal customer/booking identifiers are omitted. */
export interface AdminReviewDto extends AuditTimestampsDto {
  readonly id: EntityIdString;
  readonly rating: ReviewRating;
  readonly text?: string;
  readonly bookingReference?: string;
  readonly packageName?: string;
  readonly publication: AdminReviewPublicationDto;
}

/** Admin-only publication action receipt. */
export interface TestimonialPublicationDto {
  readonly reviewId: EntityIdString;
  readonly isPublished: boolean;
  readonly publishedAt?: IsoUtcDateString;
  readonly unpublishedAt?: IsoUtcDateString;
}
