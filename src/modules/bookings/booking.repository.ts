import type { ClientSession, ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type {
  MongoFilter,
  MongoSort,
  MongoUpdate,
} from "../../data/mongo-types.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import type {
  BookingDocument,
  BookingInsertDocument,
  BookingPaymentInitiationClaimDocument,
  BookingStatusHistoryEntryDocument,
  BookingVerifiedPaymentDocument,
  EventProgress,
  EventProgressHistoryEntryDocument,
  StoredBookingDocument,
} from "./booking.types.js";
import {
  buildConfirmedEventProgressFilter,
  buildPendingDecisionFilter,
} from "./booking-rules.js";

export interface BookingRepoDeps {
  readonly session?: ClientSession;
}

export interface ListBookingsQuery {
  readonly filter?: MongoFilter<BookingDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

export interface CancelPendingBookingUpdate {
  readonly bookingStatus: "Cancelled";
  readonly eventProgress: "Not Applicable";
  readonly updatedAt: Date;
  readonly bookingStatusHistoryEntry?: BookingStatusHistoryEntryDocument;
}

export type DecidePendingBookingUpdate =
  | {
      readonly bookingStatus: "Confirmed";
      readonly eventProgress: "Not Started";
      readonly updatedAt: Date;
      readonly bookingStatusHistoryEntry?: BookingStatusHistoryEntryDocument;
    }
  | {
      readonly bookingStatus: "Rejected";
      readonly eventProgress: "Not Applicable";
      readonly updatedAt: Date;
      readonly bookingStatusHistoryEntry?: BookingStatusHistoryEntryDocument;
    };

export interface UpdateConfirmedBookingEventProgressUpdate {
  readonly eventProgress: Extract<
    EventProgress,
    "Preparation" | "In Progress" | "Completed"
  >;
  readonly updatedAt: Date;
  readonly eventProgressHistoryEntry?: EventProgressHistoryEntryDocument;
}

export interface MarkBookingPaidByVerifiedAttemptUpdate {
  readonly verifiedPayment: BookingVerifiedPaymentDocument;
  readonly bookingPaymentOutcome: "Paid";
  readonly updatedAt: Date;
}

const DEFAULT_BOOKING_SORT: MongoSort = { createdAt: -1, _id: -1 };

async function getBookingsCollection() {
  return getApplicationCollection<BookingDocument>(COLLECTIONS.bookings);
}

function withSession(
  deps?: BookingRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

export async function createBooking(
  input: BookingInsertDocument,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument> {
  const collection = await getBookingsCollection();
  const document: BookingInsertDocument & { _id?: ObjectId } = { ...input };

  await collection.insertOne(document, withSession(deps));
  return document as StoredBookingDocument;
}

export async function findBookingById(
  bookingId: ObjectId,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOne({ _id: bookingId }, withSession(deps));
}

export async function findBookingByIdForCustomer(
  bookingId: ObjectId,
  customerId: ObjectId,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOne(
    { _id: bookingId, customerId },
    withSession(deps),
  );
}

export async function findBookingByIdForManager(
  bookingId: ObjectId,
  managerId: ObjectId,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOne(
    { _id: bookingId, managerId },
    withSession(deps),
  );
}

export async function listBookings(
  query: ListBookingsQuery,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument[]> {
  const collection = await getBookingsCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      sort: query.sort ?? DEFAULT_BOOKING_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countBookings(
  filter: MongoFilter<BookingDocument> = {},
  deps?: BookingRepoDeps,
): Promise<number> {
  const collection = await getBookingsCollection();

  return collection.countDocuments(filter, withSession(deps));
}

export async function countBookingsByPackageId(
  packageId: ObjectId,
  deps?: BookingRepoDeps,
): Promise<number> {
  const collection = await getBookingsCollection();

  return collection.countDocuments({ packageId }, withSession(deps));
}

export async function cancelPendingBookingByIdForCustomer(
  bookingId: ObjectId,
  customerId: ObjectId,
  update: CancelPendingBookingUpdate,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();
  const updateDocument: MongoUpdate<BookingDocument> = {
    $set: {
      bookingStatus: update.bookingStatus,
      eventProgress: update.eventProgress,
      updatedAt: update.updatedAt,
    },
    ...(update.bookingStatusHistoryEntry !== undefined
      ? { $push: { bookingStatusHistory: update.bookingStatusHistoryEntry } }
      : {}),
  };

  return collection.findOneAndUpdate(
    { _id: bookingId, customerId, bookingStatus: "Pending" },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function decidePendingBookingByIdForManager(
  bookingId: ObjectId,
  managerId: ObjectId,
  update: DecidePendingBookingUpdate,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();
  const updateDocument: MongoUpdate<BookingDocument> = {
    $set: {
      bookingStatus: update.bookingStatus,
      eventProgress: update.eventProgress,
      updatedAt: update.updatedAt,
    },
    ...(update.bookingStatusHistoryEntry !== undefined
      ? { $push: { bookingStatusHistory: update.bookingStatusHistoryEntry } }
      : {}),
  };

  return collection.findOneAndUpdate(
    buildPendingDecisionFilter(bookingId, managerId),
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function updateConfirmedBookingEventProgressByIdForManager(
  bookingId: ObjectId,
  managerId: ObjectId,
  expectedEventProgress: Extract<
    EventProgress,
    "Not Started" | "Preparation" | "In Progress"
  >,
  update: UpdateConfirmedBookingEventProgressUpdate,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();
  const updateDocument: MongoUpdate<BookingDocument> = {
    $set: {
      eventProgress: update.eventProgress,
      updatedAt: update.updatedAt,
    },
    ...(update.eventProgressHistoryEntry !== undefined
      ? { $push: { eventProgressHistory: update.eventProgressHistoryEntry } }
      : {}),
  };

  return collection.findOneAndUpdate(
    buildConfirmedEventProgressFilter(bookingId, managerId, expectedEventProgress),
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

function eligiblePaymentBookingFilter(
  bookingId: ObjectId,
  customerId: ObjectId,
): MongoFilter<BookingDocument> {
  return {
    _id: bookingId,
    customerId,
    bookingStatus: "Confirmed",
    eventProgress: "Completed",
    bookingPaymentOutcome: "Awaiting Payment",
    verifiedPayment: { $exists: false },
  };
}

function activePaymentInitiationClaimFilter(
  token: string,
  now: Date,
): MongoFilter<BookingDocument> {
  return {
    "paymentInitiationClaim.token": token,
    "paymentInitiationClaim.expiresAt": { $gt: now },
  };
}

/**
 * Acquires a short-lived booking-level payment initiation lease only while the
 * booking is still eligible and no unexpired lease is active. The monotonic
 * version is incremented on the same booking document that settlement writes,
 * so MongoDB serializes claim acquisition/renewal/finalization with settlement.
 */
export async function claimBookingPaymentInitiation(
  bookingId: ObjectId,
  customerId: ObjectId,
  claim: BookingPaymentInitiationClaimDocument,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();
  const updateDocument: MongoUpdate<BookingDocument> = {
    $inc: { paymentCoordinationVersion: 1 },
    $set: { paymentInitiationClaim: claim },
  };

  return collection.findOneAndUpdate(
    {
      ...eligiblePaymentBookingFilter(bookingId, customerId),
      $or: [
        { paymentInitiationClaim: { $exists: false } },
        { "paymentInitiationClaim.expiresAt": { $lte: claim.claimedAt } },
      ],
    },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Revalidates and extends the exact claim before initiating an external Stripe
 * call. Renewal writes the booking document, which serializes with settlement.
 */
export async function renewBookingPaymentInitiationClaim(
  bookingId: ObjectId,
  customerId: ObjectId,
  expectedVersion: number,
  token: string,
  now: Date,
  expiresAt: Date,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOneAndUpdate(
    {
      ...eligiblePaymentBookingFilter(bookingId, customerId),
      paymentCoordinationVersion: expectedVersion,
      ...activePaymentInitiationClaimFilter(token, now),
    },
    {
      $set: {
        "paymentInitiationClaim.expiresAt": expiresAt,
      },
    },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Releases only this exact claim. A stale token/version cannot clear a newer
 * claim or a settlement-paid booking.
 */
export async function releaseBookingPaymentInitiationClaim(
  bookingId: ObjectId,
  customerId: ObjectId,
  expectedVersion: number,
  token: string,
  now: Date,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOneAndUpdate(
    {
      ...eligiblePaymentBookingFilter(bookingId, customerId),
      paymentCoordinationVersion: expectedVersion,
      ...activePaymentInitiationClaimFilter(token, now),
    },
    {
      $inc: { paymentCoordinationVersion: 1 },
      $unset: { paymentInitiationClaim: "" },
    },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Atomically reactivates the caller's exact still-current claim for cleanup.
 * If a newer claim replaced it, this fails and the stale caller must not touch
 * Stripe sessions. If this succeeds, new claims are blocked until the cleanup
 * signature expires or is released.
 */
export async function reserveBookingPaymentInitiationClaimForCleanup(
  bookingId: ObjectId,
  customerId: ObjectId,
  expectedVersion: number,
  token: string,
  expiresAt: Date,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOneAndUpdate(
    {
      ...eligiblePaymentBookingFilter(bookingId, customerId),
      paymentCoordinationVersion: expectedVersion,
      "paymentInitiationClaim.token": token,
    },
    {
      $set: {
        "paymentInitiationClaim.expiresAt": expiresAt,
      },
    },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Finalizes a claimed initiation inside the caller's transaction. Successful
 * consumption clears the claim and increments the fence version; the caller
 * must update the attempt session in the same MongoDB transaction.
 */
export async function consumeBookingPaymentInitiationClaimForCheckout(
  bookingId: ObjectId,
  customerId: ObjectId,
  expectedVersion: number,
  token: string,
  now: Date,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();

  return collection.findOneAndUpdate(
    {
      ...eligiblePaymentBookingFilter(bookingId, customerId),
      paymentCoordinationVersion: expectedVersion,
      ...activePaymentInitiationClaimFilter(token, now),
    },
    {
      $inc: { paymentCoordinationVersion: 1 },
      $unset: { paymentInitiationClaim: "" },
    },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function markBookingPaidByVerifiedAttempt(
  bookingId: ObjectId,
  update: MarkBookingPaidByVerifiedAttemptUpdate,
  deps?: BookingRepoDeps,
): Promise<StoredBookingDocument | null> {
  const collection = await getBookingsCollection();
  const updateDocument: MongoUpdate<BookingDocument> = {
    $set: {
      verifiedPayment: update.verifiedPayment,
      bookingPaymentOutcome: update.bookingPaymentOutcome,
      updatedAt: update.updatedAt,
    },
    $inc: { paymentCoordinationVersion: 1 },
    $unset: { paymentInitiationClaim: "" },
  };

  return collection.findOneAndUpdate(
    {
      _id: bookingId,
      bookingStatus: "Confirmed",
      eventProgress: "Completed",
      bookingPaymentOutcome: "Awaiting Payment",
      verifiedPayment: { $exists: false },
    },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}