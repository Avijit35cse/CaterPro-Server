import type { ClientSession, ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type { MongoFilter, MongoSort } from "../../data/mongo-types.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import type {
  ReviewDocument,
  ReviewInsertDocument,
  StoredReviewDocument,
} from "./review.types.js";

export interface ReviewRepoDeps {
  readonly session?: ClientSession;
}

export interface ListReviewsQuery {
  readonly filter?: MongoFilter<ReviewDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

const DEFAULT_REVIEW_SORT: MongoSort = { createdAt: -1, _id: -1 };

async function getReviewsCollection() {
  return getApplicationCollection<ReviewDocument>(COLLECTIONS.reviews);
}

function withSession(
  deps?: ReviewRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

export async function createReview(
  input: ReviewInsertDocument,
  deps?: ReviewRepoDeps,
): Promise<StoredReviewDocument> {
  const collection = await getReviewsCollection();
  const document: ReviewInsertDocument & { _id?: ObjectId } = { ...input };

  await collection.insertOne(document, withSession(deps));
  return document as StoredReviewDocument;
}

/** Enforces the one-review-per-booking rule (BR-REV-003). */
export async function findReviewByBookingId(
  bookingId: ObjectId,
  deps?: ReviewRepoDeps,
): Promise<StoredReviewDocument | null> {
  const collection = await getReviewsCollection();

  return collection.findOne({ bookingId }, withSession(deps));
}

export async function findReviewById(
  reviewId: ObjectId,
  deps?: ReviewRepoDeps,
): Promise<StoredReviewDocument | null> {
  const collection = await getReviewsCollection();

  return collection.findOne({ _id: reviewId }, withSession(deps));
}

export async function listReviews(
  query: ListReviewsQuery,
  deps?: ReviewRepoDeps,
): Promise<StoredReviewDocument[]> {
  const collection = await getReviewsCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      sort: query.sort ?? DEFAULT_REVIEW_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countReviews(
  filter: MongoFilter<ReviewDocument> = {},
  deps?: ReviewRepoDeps,
): Promise<number> {
  const collection = await getReviewsCollection();

  return collection.countDocuments(filter, withSession(deps));
}