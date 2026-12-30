import type { Decimal128, ObjectId } from "mongodb";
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
  PendingSerializedMoney,
} from "../../types/domain.js";

/** Stripe is the only provider allowed for newly created payment attempts. */
export const ACTIVE_PAYMENT_PROVIDER = "Stripe" as const;
export type ActivePaymentProvider = typeof ACTIVE_PAYMENT_PROVIDER;

/**
 * Stored provider values.
 * `"SSLCommerz"` is retained read-only so historical payment attempts remain
 * readable; new attempts are always created with `"Stripe"`.
 */
export const PAYMENT_PROVIDERS = ["Stripe", "SSLCommerz"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/**
 * Confirmed `paymentAttempts.attemptStatus` values (`BR-PAY-003`, `BR-PAY-004`, `BR-PAY-014`).
 * `"Refunded"` is supported for tracking/display only; no refund workflow is confirmed (SRS 8.6).
 */
export const PAYMENT_ATTEMPT_STATUSES = [
  "Pending",
  "Paid",
  "Failed",
  "Refunded",
] as const;
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number];

/**
 * Normalized backend verification evidence recorded on `paymentAttempts.verification`.
 * Sub-fields are optional because they are conditional on the verification outcome.
 */
export interface PaymentVerificationDocument {
  readonly verifiedByBackend?: boolean;
  readonly verifiedAmount?: Decimal128;
  readonly bookingReferenceChecked?: boolean;
  readonly internalIdMatched?: boolean;
}

/**
 * Reserved placeholder for idempotency/audit verification event entries.
 * Exact provider event fields remain PENDING (SRS 8.10).
 */
export type PaymentVerificationEventDocument = Readonly<Record<string, unknown>>;

/**
 * Persistence schema for the `paymentAttempts` collection.
 *
 * `internalTransactionId` is the CaterPro-generated correlation ID sent to
 * Stripe as Checkout Session `client_reference_id` and metadata.
 *
 * Historical SSLCommerz records retain their original fields (for example
 * `providerSessionId`, `providerTransactionId`, and `providerValidationId`)
 * without conversion or deletion.
 */
export interface PaymentAttemptDocument extends AuditTimestampsDocument {
  readonly internalTransactionId: string;
  readonly bookingId: ObjectId;
  readonly customerId: ObjectId;
  readonly managerId: ObjectId;
  readonly amount: Decimal128;
  /** Business and settlement currency; Stripe card payments are BDT only. */
  readonly currency: string;
  readonly provider: PaymentProvider;
  /** Stripe Checkout Session ID; legacy SSLCommerz checkout session key for old records. */
  readonly providerSessionId?: string;
  /** Stripe PaymentIntent ID; legacy SSLCommerz provider transaction ID for old records. */
  readonly providerTransactionId?: string;
  /** Legacy SSLCommerz `val_id`; retained in storage for historical records only. */
  readonly providerValidationId?: string;
  /** Conditional payment method display value (for example `card`). */
  readonly paymentMethod?: string;
  /**
   * Hosted Checkout URL stored to make repeated safe initiation retries
   * idempotent; never treated as proof of payment.
   */
  readonly checkoutUrl?: string;
  /** Normalized HTTP `Idempotency-Key` used for payment-attempt initiation. */
  readonly initiationIdempotencyKey?: string;
  readonly attemptStatus: PaymentAttemptStatus;
  readonly initiatedAt: Date;
  readonly verifiedAt?: Date;
  readonly failedAt?: Date;
  readonly verification?: PaymentVerificationDocument;
  readonly verificationEvents?: readonly PaymentVerificationEventDocument[];
}

/** Stored `paymentAttempts` document returned by the MongoDB driver. */
export type StoredPaymentAttemptDocument =
  MongoStoredDocument<PaymentAttemptDocument>;

/** Insert shape for `paymentAttempts` before MongoDB assigns `_id`. */
export type PaymentAttemptInsertDocument =
  MongoInsertDocument<PaymentAttemptDocument>;

/** Typed collection handle alias for `paymentAttempts`. */
export type PaymentAttemptCollection = MongoCollection<PaymentAttemptDocument>;

/** JSON-safe verification evidence DTO (no raw BSON). */
export interface PaymentVerificationDto {
  readonly verifiedByBackend?: boolean;
  readonly verifiedAmount?: PendingSerializedMoney;
  readonly bookingReferenceChecked?: boolean;
  readonly internalIdMatched?: boolean;
}

/**
 * JSON-safe `paymentAttempts` DTO (`docs/06-database-design.md` 6.6).
 * Monetary fields use `PendingSerializedMoney` until SRS 8.9 finalizes JSON
 * money serialization. Raw provider `verificationEvents` are intentionally omitted.
 */
export interface PaymentAttemptDto extends AuditTimestampsDto {
  readonly id: EntityIdString;
  readonly internalTransactionId: string;
  readonly bookingId: EntityIdString;
  readonly customerId: EntityIdString;
  readonly managerId: EntityIdString;
  readonly amount: PendingSerializedMoney;
  readonly currency: string;
  readonly provider: PaymentProvider;
  readonly providerSessionId?: string;
  readonly providerTransactionId?: string;
  readonly paymentMethod?: string;
  readonly attemptStatus: PaymentAttemptStatus;
  readonly initiatedAt: IsoUtcDateString;
  readonly verifiedAt?: IsoUtcDateString;
  readonly failedAt?: IsoUtcDateString;
  readonly verification?: PaymentVerificationDto;
}

/**
 * Minimal customer identity attached only to Admin-authorized payment-attempt
 * responses so Admins can read transaction records without raw IDs alone.
 */
export interface AdminPaymentAttemptCustomerDto {
  readonly id: EntityIdString;
  readonly name: string;
  readonly email: string;
}

/** Admin transaction DTO; never used for Customer or Manager responses. */
export interface AdminPaymentAttemptDto extends PaymentAttemptDto {
  readonly customer?: AdminPaymentAttemptCustomerDto;
}
