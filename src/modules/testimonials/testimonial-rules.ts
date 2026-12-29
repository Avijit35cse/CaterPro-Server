import type { ObjectId } from "mongodb";
import type { MongoFilter, MongoUpdate } from "../../data/mongo-types.js";
import type { ApiErrorDetail } from "../../types/api.js";
import {
  assertAllowedBodyKeys,
  throwIfInvalid,
} from "../shared/validation.js";
import type {
  TestimonialPublicationDocument,
  TestimonialPublicationInsertDocument,
} from "./testimonial.types.js";

export type PublishTestimonialAction = "insert" | "republish" | "already-published";

/** Chooses the atomic publication path for an existing optional artifact. */
export function resolvePublishTestimonialAction(
  publication?: Pick<TestimonialPublicationDocument, "isPublished"> | null,
): PublishTestimonialAction {
  if (!publication) return "insert";
  return publication.isPublished ? "already-published" : "republish";
}

export type UnpublishTestimonialAction = "unpublish" | "not-published" | "not-found";

/** Chooses the unpublish outcome without mutating the referenced review. */
export function resolveUnpublishTestimonialAction(
  publication?: Pick<TestimonialPublicationDocument, "isPublished"> | null,
): UnpublishTestimonialAction {
  if (!publication) return "not-found";
  return publication.isPublished ? "unpublish" : "not-published";
}

/** Public testimonial queries only ever select explicitly published artifacts. */
export function buildPublishedTestimonialFilter(): MongoFilter<TestimonialPublicationDocument> {
  return { isPublished: true };
}

/** Publish/unpublish actions accept no client-supplied payload fields. */
export function parseTestimonialActionBody(rawBody: unknown): void {
  const details: ApiErrorDetail[] = [];
  assertAllowedBodyKeys(rawBody, [], details);
  throwIfInvalid(details);
}

export function buildTestimonialPublicationInsert(input: {
  readonly reviewId: ObjectId;
  readonly adminId: ObjectId;
  readonly now: Date;
}): TestimonialPublicationInsertDocument {
  return {
    reviewId: input.reviewId,
    isPublished: true,
    publishedBy: input.adminId,
    publishedAt: input.now,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function buildRepublishTestimonialUpdate(
  adminId: ObjectId,
  now: Date,
): MongoUpdate<TestimonialPublicationDocument> {
  return {
    $set: {
      isPublished: true,
      publishedBy: adminId,
      publishedAt: now,
      updatedAt: now,
    },
    $unset: {
      unpublishedBy: "",
      unpublishedAt: "",
    },
  };
}

export function buildUnpublishTestimonialUpdate(
  adminId: ObjectId,
  now: Date,
): MongoUpdate<TestimonialPublicationDocument> {
  return {
    $set: {
      isPublished: false,
      unpublishedBy: adminId,
      unpublishedAt: now,
      updatedAt: now,
    },
  };
}
