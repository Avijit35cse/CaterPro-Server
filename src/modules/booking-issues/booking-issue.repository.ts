import type { ClientSession, ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type { MongoFilter, MongoSort } from "../../data/mongo-types.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import { buildAdminIssueNoteUpdate } from "./booking-issue-rules.js";
import type {
  BookingIssueAdminNoteDocument,
  BookingIssueDocument,
  BookingIssueInsertDocument,
  StoredBookingIssueDocument,
} from "./booking-issue.types.js";

export interface BookingIssueRepoDeps {
  readonly session?: ClientSession;
}

export interface ListBookingIssuesQuery {
  readonly filter?: MongoFilter<BookingIssueDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

const DEFAULT_BOOKING_ISSUE_SORT: MongoSort = { createdAt: -1, _id: -1 };

async function getBookingIssuesCollection() {
  return getApplicationCollection<BookingIssueDocument>(COLLECTIONS.bookingIssues);
}

function withSession(
  deps?: BookingIssueRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

export async function createBookingIssue(
  input: BookingIssueInsertDocument,
  deps?: BookingIssueRepoDeps,
): Promise<StoredBookingIssueDocument> {
  const collection = await getBookingIssuesCollection();
  const document: BookingIssueInsertDocument & { _id?: ObjectId } = { ...input };

  await collection.insertOne(document, withSession(deps));
  return document as StoredBookingIssueDocument;
}

export async function listBookingIssues(
  query: ListBookingIssuesQuery,
  deps?: BookingIssueRepoDeps,
): Promise<StoredBookingIssueDocument[]> {
  const collection = await getBookingIssuesCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      sort: query.sort ?? DEFAULT_BOOKING_ISSUE_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countBookingIssues(
  filter: MongoFilter<BookingIssueDocument> = {},
  deps?: BookingIssueRepoDeps,
): Promise<number> {
  const collection = await getBookingIssuesCollection();

  return collection.countDocuments(filter, withSession(deps));
}

/**
 * Appends an internal Admin handling note. Only the issue document is
 * updated; the linked booking, payment attempts, and user records are never
 * touched by issue handling.
 */
export async function appendAdminNoteToBookingIssueById(
  issueId: ObjectId,
  note: BookingIssueAdminNoteDocument,
  updatedAt: Date,
  deps?: BookingIssueRepoDeps,
): Promise<StoredBookingIssueDocument | null> {
  const collection = await getBookingIssuesCollection();
  const update = buildAdminIssueNoteUpdate(note, updatedAt);

  return collection.findOneAndUpdate(
    { _id: issueId },
    update,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}
