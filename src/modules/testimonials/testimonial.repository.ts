import type { ClientSession, ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type { MongoFilter, MongoSort } from "../../data/mongo-types.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import {
  buildRepublishTestimonialUpdate,
  buildUnpublishTestimonialUpdate,
} from "./testimonial-rules.js";
import type {
  StoredTestimonialPublicationDocument,
  TestimonialPublicationDocument,
  TestimonialPublicationInsertDocument,
} from "./testimonial.types.js";

export interface TestimonialRepoDeps {
  readonly session?: ClientSession;
}

export interface ListTestimonialsQuery {
  readonly filter?: MongoFilter<TestimonialPublicationDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

const DEFAULT_TESTIMONIAL_SORT: MongoSort = { publishedAt: -1, _id: -1 };

async function getTestimonialsCollection() {
  return getApplicationCollection<TestimonialPublicationDocument>(COLLECTIONS.testimonials);
}

function withSession(
  deps?: TestimonialRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

/**
 * Inserts a new publication artifact. The unique `reviewId` index makes
 * concurrent publication attempts safe; duplicate-key errors are handled by
 * the route as HTTP 409 conflicts.
 */
export async function createTestimonialPublication(
  input: TestimonialPublicationInsertDocument,
  deps?: TestimonialRepoDeps,
): Promise<StoredTestimonialPublicationDocument> {
  const collection = await getTestimonialsCollection();
  const document: TestimonialPublicationInsertDocument & { _id?: ObjectId } = { ...input };

  await collection.insertOne(document, withSession(deps));
  return document as StoredTestimonialPublicationDocument;
}

export async function findTestimonialPublicationByReviewId(
  reviewId: ObjectId,
  deps?: TestimonialRepoDeps,
): Promise<StoredTestimonialPublicationDocument | null> {
  const collection = await getTestimonialsCollection();

  return collection.findOne({ reviewId }, withSession(deps));
}

/** Conditional republish only succeeds when the artifact is currently unpublished. */
export async function republishTestimonialById(
  publicationId: ObjectId,
  adminId: ObjectId,
  now: Date,
  deps?: TestimonialRepoDeps,
): Promise<StoredTestimonialPublicationDocument | null> {
  const collection = await getTestimonialsCollection();

  return collection.findOneAndUpdate(
    { _id: publicationId, isPublished: false },
    buildRepublishTestimonialUpdate(adminId, now),
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/** Conditional unpublish only changes the publication artifact, never the review. */
export async function unpublishTestimonialByReviewId(
  reviewId: ObjectId,
  adminId: ObjectId,
  now: Date,
  deps?: TestimonialRepoDeps,
): Promise<StoredTestimonialPublicationDocument | null> {
  const collection = await getTestimonialsCollection();

  return collection.findOneAndUpdate(
    { reviewId, isPublished: true },
    buildUnpublishTestimonialUpdate(adminId, now),
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function listTestimonials(
  query: ListTestimonialsQuery,
  deps?: TestimonialRepoDeps,
): Promise<StoredTestimonialPublicationDocument[]> {
  const collection = await getTestimonialsCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      sort: query.sort ?? DEFAULT_TESTIMONIAL_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countTestimonials(
  filter: MongoFilter<TestimonialPublicationDocument> = {},
  deps?: TestimonialRepoDeps,
): Promise<number> {
  const collection = await getTestimonialsCollection();

  return collection.countDocuments(filter, withSession(deps));
}
