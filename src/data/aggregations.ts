import { COLLECTIONS } from "../config/collections.js";
import { getApplicationCollection } from "./collection.js";
import type { BookingDocument } from "../modules/bookings/booking.types.js";
import type { PaymentAttemptDocument } from "../modules/payments/payment-attempt.types.js";
import type { MongoFilter } from "./mongo-types.js";
/** Returns a canonical decimal string from an aggregated Decimal128 or number. */
function moneyString(value: unknown): string {
  if (value && typeof value === "object" && "toString" in value) {
    return String(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toFixed(2).replace(/\.00$/, "");
  }
  return "0";
}

export interface CountBucket {
  readonly key: string;
  readonly count: number;
}

export interface PipelinesResult {
  readonly bookingStatusDistribution: readonly CountBucket[];
  readonly eventProgressDistribution: readonly CountBucket[];
  readonly attemptStatusDistribution: readonly CountBucket[];
  readonly totalBookingsByManager: readonly { readonly managerId: string; readonly totalBookings: number }[];
  readonly popularPackages: readonly { readonly packageId: string; readonly packageName: string; readonly bookingCount: number }[];
  readonly monthlyRevenue: readonly {
    readonly month: string;
    readonly revenueReceived: string;
    readonly successfulTransactions: number;
  }[];
  readonly revenueReceived: string;
  readonly successfulTransactions: number;
  readonly awaitingPaymentCount: number;
  readonly failedAttemptsCount: number;
}

interface BucketDoc {
  readonly _id: string;
  readonly count: number;
}

interface ManagerBookingBucketDoc {
  readonly _id: { readonly toHexString: () => string } | string;
  readonly totalBookings: number;
}

interface PopularPackageBucketDoc {
  readonly _id: { readonly toHexString: () => string } | string;
  readonly packageName: string;
  readonly bookingCount: number;
}

interface MonthlyRevenueDoc {
  readonly _id: string;
  readonly revenue: unknown;
  readonly successfulTransactions: number;
}

interface RevenueSummaryDoc {
  readonly _id: string | null;
  readonly revenue: unknown;
  readonly successfulTransactions: number;
}

function toBucketList(docs: readonly BucketDoc[]): readonly CountBucket[] {
  return docs.map((doc) => ({ key: doc._id, count: Number(doc.count) }));
}

function idString(value: { readonly toHexString: () => string } | string): string {
  return typeof value === "string" ? value : value.toHexString();
}

/** Platform-wide booking status distribution grouped by `bookingStatus` only. */
export async function aggregateBookingStatusDistribution(
  match: MongoFilter<BookingDocument> = {},
): Promise<readonly CountBucket[]> {
  const collection = await getApplicationCollection<BookingDocument>(COLLECTIONS.bookings);
  const docs = await collection
    .aggregate<BucketDoc>([
      { $match: match },
      { $group: { _id: "$bookingStatus", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ])
    .toArray();
  return toBucketList(docs);
}

export async function aggregateEventProgressDistribution(
  match: MongoFilter<BookingDocument> = {},
): Promise<readonly CountBucket[]> {
  const collection = await getApplicationCollection<BookingDocument>(COLLECTIONS.bookings);
  const docs = await collection
    .aggregate<BucketDoc>([
      { $match: match },
      { $group: { _id: "$eventProgress", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ])
    .toArray();
  return toBucketList(docs);
}

/** Total bookings per Catering Manager grouped by `managerId` (FR-ADM-001). */
export async function aggregateBookingsPerManager(): Promise<
  readonly { readonly managerId: string; readonly totalBookings: number }[]
> {
  const collection = await getApplicationCollection<BookingDocument>(COLLECTIONS.bookings);
  const docs = await collection
    .aggregate<ManagerBookingBucketDoc>([
      { $group: { _id: "$managerId", totalBookings: { $sum: 1 } } },
      { $sort: { totalBookings: -1, _id: 1 } },
    ])
    .toArray();
  return docs.map((doc) => ({
    managerId: idString(doc._id),
    totalBookings: Number(doc.totalBookings),
  }));
}

/** Most popular packages by booking count (FR-ANL-002). */
export async function aggregatePopularPackages(
  limit = 10,
  match: MongoFilter<BookingDocument> = {},
): Promise<
  readonly { readonly packageId: string; readonly packageName: string; readonly bookingCount: number }[]
> {
  const collection = await getApplicationCollection<BookingDocument>(COLLECTIONS.bookings);
  const docs = await collection
    .aggregate<PopularPackageBucketDoc>([
      { $match: match },
      {
        $group: {
          _id: "$packageId",
          packageName: { $first: "$packageSnapshot.packageName" },
          bookingCount: { $sum: 1 },
        },
      },
      { $sort: { bookingCount: -1, _id: 1 } },
      { $limit: limit },
    ])
    .toArray();
  return docs.map((doc) => ({
    packageId: idString(doc._id),
    packageName: doc.packageName,
    bookingCount: Number(doc.bookingCount),
  }));
}

export const VERIFIED_PAID_MATCH = {
  attemptStatus: "Paid",
  "verification.verifiedByBackend": true,
} as const;

/** Verified successful payments only; failed/pending/refunded are excluded. */
export async function aggregateVerifiedRevenue(
  match: MongoFilter<PaymentAttemptDocument> = {},
): Promise<{ readonly revenueReceived: string; readonly successfulTransactions: number }> {
  const collection = await getApplicationCollection<PaymentAttemptDocument>(
    COLLECTIONS.paymentAttempts,
  );
  const docs = await collection
    .aggregate<RevenueSummaryDoc>([
      { $match: { $and: [VERIFIED_PAID_MATCH, match] } },
      {
        $group: {
          _id: null,
          revenue: { $sum: "$amount" },
          successfulTransactions: { $sum: 1 },
        },
      },
    ])
    .toArray();

  return {
    revenueReceived: moneyString(docs[0]?.revenue ?? 0),
    successfulTransactions: Number(docs[0]?.successfulTransactions ?? 0),
  };
}

/** Monthly revenue series from verified/paid timestamps (FR-ANL-002). */
export async function aggregateMonthlyRevenue(
  match: MongoFilter<PaymentAttemptDocument> = {},
): Promise<
  readonly {
    readonly month: string;
    readonly revenueReceived: string;
    readonly successfulTransactions: number;
  }[]
> {
  const collection = await getApplicationCollection<PaymentAttemptDocument>(
    COLLECTIONS.paymentAttempts,
  );
  const docs = await collection
    .aggregate<MonthlyRevenueDoc>([
      { $match: { $and: [VERIFIED_PAID_MATCH, match] } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$verifiedAt" } },
          revenue: { $sum: "$amount" },
          successfulTransactions: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray();

  return docs.map((doc) => ({
    month: doc._id,
    revenueReceived: moneyString(doc.revenue),
    successfulTransactions: Number(doc.successfulTransactions),
  }));
}

export async function aggregateAttemptStatusDistribution(
  match: MongoFilter<PaymentAttemptDocument> = {},
): Promise<readonly CountBucket[]> {
  const collection = await getApplicationCollection<PaymentAttemptDocument>(
    COLLECTIONS.paymentAttempts,
  );
  const docs = await collection
    .aggregate<BucketDoc>([
      { $match: match },
      { $group: { _id: "$attemptStatus", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ])
    .toArray();
  return toBucketList(docs);
}

/**
 * Completed events with no verified successful payment attempt.
 * Uses `$lookup` against paymentAttempts rather than trusting a client filter.
 */
export async function aggregateAwaitingPaymentCount(
  match: MongoFilter<BookingDocument> = {},
): Promise<number> {
  const collection = await getApplicationCollection<BookingDocument>(COLLECTIONS.bookings);
  const docs = await collection
    .aggregate<{ readonly _id: null; readonly count: number }>([
      {
        $match: {
          $and: [
            {
              bookingStatus: "Confirmed",
              eventProgress: "Completed",
              bookingPaymentOutcome: "Awaiting Payment",
            },
            match,
          ],
        },
      },
      {
        $lookup: {
          from: COLLECTIONS.paymentAttempts,
          localField: "_id",
          foreignField: "bookingId",
          as: "verifiedAttempts",
          pipeline: [{ $match: VERIFIED_PAID_MATCH }],
        },
      },
      { $match: { verifiedAttempts: { $size: 0 } } },
      { $count: "count" },
    ])
    .toArray();
  return Number(docs[0]?.count ?? 0);
}

export async function buildPipelinesResult(options: {
  readonly bookingMatch?: MongoFilter<BookingDocument>;
  readonly paymentMatch?: MongoFilter<PaymentAttemptDocument>;
  readonly popularPackagesLimit?: number;
  readonly includeManagerGrouping?: boolean;
}): Promise<PipelinesResult> {
  const bookingMatch = options.bookingMatch ?? {};
  const paymentMatch = options.paymentMatch ?? {};

  const [
    bookingStatusDistribution,
    eventProgressDistribution,
    attemptStatusDistribution,
    totalBookingsByManager,
    popularPackages,
    monthlyRevenue,
    revenue,
    awaitingPaymentCount,
    failedAttemptsCount,
  ] = await Promise.all([
    aggregateBookingStatusDistribution(bookingMatch),
    aggregateEventProgressDistribution(bookingMatch),
    aggregateAttemptStatusDistribution(paymentMatch),
    options.includeManagerGrouping
      ? aggregateBookingsPerManager()
      : Promise.resolve([] as const),
    aggregatePopularPackages(options.popularPackagesLimit ?? 10, bookingMatch),
    aggregateMonthlyRevenue(paymentMatch),
    aggregateVerifiedRevenue(paymentMatch),
    aggregateAwaitingPaymentCount(bookingMatch),
    aggregateAttemptStatusDistribution({ $and: [paymentMatch, { attemptStatus: "Failed" }] }),
  ]);

  return {
    bookingStatusDistribution,
    eventProgressDistribution,
    attemptStatusDistribution,
    totalBookingsByManager,
    popularPackages,
    monthlyRevenue,
    revenueReceived: revenue.revenueReceived,
    successfulTransactions: revenue.successfulTransactions,
    awaitingPaymentCount,
    failedAttemptsCount: failedAttemptsCount.find((bucket) => bucket.key === "Failed")?.count ?? 0,
  };
}
