import type { ClientSession, ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type {
  MongoFilter,
  MongoSort,
  MongoUpdate,
} from "../../data/mongo-types.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import {
  ACTIVE_PAYMENT_PROVIDER,
  type PaymentAttemptDocument,
  type PaymentAttemptInsertDocument,
  type PaymentVerificationDocument,
  type PaymentVerificationEventDocument,
  type StoredPaymentAttemptDocument,
} from "./payment-attempt.types.js";

export interface PaymentAttemptRepoDeps {
  readonly session?: ClientSession;
}

export interface ListPaymentAttemptsQuery {
  readonly filter?: MongoFilter<PaymentAttemptDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

export interface MarkPendingPaymentAttemptPaidUpdate {
  readonly verifiedAt: Date;
  readonly updatedAt: Date;
  readonly verification?: PaymentVerificationDocument;
  readonly providerTransactionId?: string;
  readonly providerSessionId?: string;
  readonly paymentMethod?: string;
  readonly verificationEvent?: PaymentVerificationEventDocument;
}

export interface MarkPendingPaymentAttemptFailedUpdate {
  readonly failedAt: Date;
  readonly updatedAt: Date;
  readonly verificationEvent?: PaymentVerificationEventDocument;
}

const DEFAULT_PAYMENT_ATTEMPT_SORT: MongoSort = { createdAt: -1, _id: -1 };

async function getPaymentAttemptsCollection() {
  return getApplicationCollection<PaymentAttemptDocument>(
    COLLECTIONS.paymentAttempts,
  );
}

function withSession(
  deps?: PaymentAttemptRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

export async function createPaymentAttempt(
  input: PaymentAttemptInsertDocument,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument> {
  const collection = await getPaymentAttemptsCollection();
  const document: PaymentAttemptInsertDocument & { _id?: ObjectId } = {
    ...input,
  };

  await collection.insertOne(document, withSession(deps));
  return document as StoredPaymentAttemptDocument;
}

export async function findPaymentAttemptById(
  attemptId: ObjectId,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne({ _id: attemptId }, withSession(deps));
}

export async function findPaymentAttemptByInternalTransactionId(
  internalTransactionId: string,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne({ internalTransactionId }, withSession(deps));
}

export async function findPaymentAttemptByProviderSessionId(
  providerSessionId: string,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne({ providerSessionId }, withSession(deps));
}

export async function findPaymentAttemptByIdempotencyKey(
  customerId: ObjectId,
  bookingId: ObjectId,
  initiationIdempotencyKey: string,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne(
    { customerId, bookingId, initiationIdempotencyKey },
    withSession(deps),
  );
}

export async function findPendingStripePaymentAttemptByBookingId(
  bookingId: ObjectId,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne(
    {
      bookingId,
      provider: ACTIVE_PAYMENT_PROVIDER,
      attemptStatus: "Pending",
    },
    withSession(deps),
  );
}

export async function findPendingStripePaymentAttemptsByBookingId(
  bookingId: ObjectId,
  excludeAttemptId?: ObjectId,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument[]> {
  const collection = await getPaymentAttemptsCollection();
  const filter: MongoFilter<PaymentAttemptDocument> = {
    bookingId,
    provider: ACTIVE_PAYMENT_PROVIDER,
    attemptStatus: "Pending",
    ...(excludeAttemptId ? { _id: { $ne: excludeAttemptId } } : {}),
  };

  return collection.find(filter, withSession(deps)).toArray();
}

export async function findPaymentAttemptByIdForCustomer(
  attemptId: ObjectId,
  customerId: ObjectId,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne(
    { _id: attemptId, customerId },
    withSession(deps),
  );
}

export async function findPaymentAttemptByIdForManager(
  attemptId: ObjectId,
  managerId: ObjectId,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOne({ _id: attemptId, managerId }, withSession(deps));
}

/** Stores the Stripe Checkout Session ID, hosted Checkout URL, and update time. */
export async function setProviderCheckoutSessionById(
  attemptId: ObjectId,
  providerSessionId: string,
  checkoutUrl: string,
  updatedAt: Date,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOneAndUpdate(
    { _id: attemptId, attemptStatus: "Pending" },
    { $set: { providerSessionId, checkoutUrl, updatedAt } },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Conditionally persists a new Checkout Session on the exact booking's pending
 * Stripe attempt. Callers must invoke this inside the same transaction that
 * consumes the booking initiation claim.
 */
export async function setProviderCheckoutSessionForBookingAttemptById(
  attemptId: ObjectId,
  bookingId: ObjectId,
  providerSessionId: string,
  checkoutUrl: string,
  updatedAt: Date,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();

  return collection.findOneAndUpdate(
    {
      _id: attemptId,
      bookingId,
      provider: ACTIVE_PAYMENT_PROVIDER,
      attemptStatus: "Pending",
    },
    { $set: { providerSessionId, checkoutUrl, updatedAt } },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function listPaymentAttempts(
  query: ListPaymentAttemptsQuery,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument[]> {
  const collection = await getPaymentAttemptsCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      sort: query.sort ?? DEFAULT_PAYMENT_ATTEMPT_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countPaymentAttempts(
  filter: MongoFilter<PaymentAttemptDocument> = {},
  deps?: PaymentAttemptRepoDeps,
): Promise<number> {
  const collection = await getPaymentAttemptsCollection();

  return collection.countDocuments(filter, withSession(deps));
}

export async function markPendingPaymentAttemptPaidById(
  attemptId: ObjectId,
  update: MarkPendingPaymentAttemptPaidUpdate,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();
  const updateDocument: MongoUpdate<PaymentAttemptDocument> = {
    $set: {
      attemptStatus: "Paid",
      verifiedAt: update.verifiedAt,
      updatedAt: update.updatedAt,
      ...(update.verification !== undefined
        ? { verification: update.verification }
        : {}),
      ...(update.providerTransactionId !== undefined
        ? { providerTransactionId: update.providerTransactionId }
        : {}),
      ...(update.providerSessionId !== undefined
        ? { providerSessionId: update.providerSessionId }
        : {}),
      ...(update.paymentMethod !== undefined
        ? { paymentMethod: update.paymentMethod }
        : {}),
    },
    ...(update.verificationEvent !== undefined
      ? { $push: { verificationEvents: update.verificationEvent } }
      : {}),
  };

  // Verified settlement may complete a Pending attempt or reconcile a Failed
  // attempt whose Checkout Session later proved paid (for example, a delayed
  // webhook after a legitimate expiry event). Never touch Paid/Refunded rows.
  return collection.findOneAndUpdate(
    {
      _id: attemptId,
      provider: ACTIVE_PAYMENT_PROVIDER,
      attemptStatus: { $in: ["Pending", "Failed"] },
    },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Conditionally marks an initiation attempt Failed only while it has no
 * persisted Checkout Session. This prevents stale cleanup from overwriting a
 * newer request's finalized session on the same idempotent attempt.
 */
export async function markPendingPaymentAttemptFailedBeforeSessionById(
  attemptId: ObjectId,
  bookingId: ObjectId,
  update: MarkPendingPaymentAttemptFailedUpdate,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();
  const updateDocument: MongoUpdate<PaymentAttemptDocument> = {
    $set: {
      attemptStatus: "Failed",
      failedAt: update.failedAt,
      updatedAt: update.updatedAt,
    },
    ...(update.verificationEvent !== undefined
      ? { $push: { verificationEvents: update.verificationEvent } }
      : {}),
  };

  return collection.findOneAndUpdate(
    {
      _id: attemptId,
      bookingId,
      provider: ACTIVE_PAYMENT_PROVIDER,
      attemptStatus: "Pending",
      providerSessionId: { $exists: false },
      checkoutUrl: { $exists: false },
    },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Marks a Pending Stripe attempt Failed after an expired or failed Checkout
 * Session event. The conditional update never touches Paid/Refunded records,
 * and booking payment outcome remains unchanged.
 */
export async function markPendingPaymentAttemptFailedById(
  attemptId: ObjectId,
  update: MarkPendingPaymentAttemptFailedUpdate,
  deps?: PaymentAttemptRepoDeps,
): Promise<StoredPaymentAttemptDocument | null> {
  const collection = await getPaymentAttemptsCollection();
  const updateDocument: MongoUpdate<PaymentAttemptDocument> = {
    $set: {
      attemptStatus: "Failed",
      failedAt: update.failedAt,
      updatedAt: update.updatedAt,
    },
    ...(update.verificationEvent !== undefined
      ? { $push: { verificationEvents: update.verificationEvent } }
      : {}),
  };

  return collection.findOneAndUpdate(
    {
      _id: attemptId,
      provider: ACTIVE_PAYMENT_PROVIDER,
      attemptStatus: "Pending",
    },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}
