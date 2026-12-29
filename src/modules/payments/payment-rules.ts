import type { StoredBookingDocument } from "../bookings/booking.types.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";

export type PaymentProfileIssue = "MissingContactNumber" | "MissingEmail";

export interface PaymentProfileContactSource {
  readonly email?: string | null;
  readonly profile?: {
    readonly contactNumber?: string | null;
  } | null;
}

export type PaymentProfileContactResolution =
  | {
      readonly ok: true;
      readonly contactNumber: string;
      readonly email: string;
    }
  | {
      readonly ok: false;
      readonly issue: PaymentProfileIssue;
    };

/**
 * Validates the Customer contact fields required for SSLCommerz initiation.
 * Returns a field-specific issue so callers do not show one ambiguous message
 * for both missing contact number and missing email.
 */
export function resolvePaymentProfileContact(
  customer: PaymentProfileContactSource | null | undefined,
): PaymentProfileContactResolution {
  const contactNumber = customer?.profile?.contactNumber?.trim();
  if (!contactNumber) {
    return { ok: false, issue: "MissingContactNumber" };
  }

  const email = customer?.email?.trim();
  if (!email) {
    return { ok: false, issue: "MissingEmail" };
  }

  return { ok: true, contactNumber, email };
}

export function paymentProfileIssueMessage(issue: PaymentProfileIssue): string {
  switch (issue) {
    case "MissingContactNumber":
      return "Add a contact number to your profile before starting an SSLCommerz payment.";
    case "MissingEmail":
      return "Your account email is missing. Contact support to repair your account before starting an SSLCommerz payment.";
  }
}

export type PaymentReconciliationReason =
  | "ExpiredAttemptPaymentCaptured"
  | "SecondPaymentCaptured";

export interface PaymentAttemptExpiryInput {
  readonly expiresAt?: Date | null;
}

/**
 * Returns true when a payment attempt is expired or cannot prove a valid future expiry.
 *
 * Legacy attempts without `expiresAt` and invalid dates fail closed. The
 * expiration boundary is exclusive: `expiresAt <= now` is expired, while
 * `expiresAt > now` remains active.
 */
export function isPaymentAttemptExpired(
  attempt: PaymentAttemptExpiryInput,
  now: Date = new Date(),
): boolean {
  const nowTime = now.getTime();
  if (!Number.isFinite(nowTime)) return true;

  const expiration = attempt.expiresAt;
  if (!(expiration instanceof Date)) return true;

  const expirationTime = expiration.getTime();
  if (!Number.isFinite(expirationTime)) return true;

  return expirationTime <= nowTime;
}

/**
 * Selects the reconciliation reason for a provider-confirmed captured payment
 * that cannot be settled against the booking.
 *
 * Expiration takes precedence when both conditions are true.
 */
export function selectReconciliationReason(input: {
  readonly attemptExpired: boolean;
  readonly bookingAlreadyPaid: boolean;
}): PaymentReconciliationReason | null {
  if (input.attemptExpired) return "ExpiredAttemptPaymentCaptured";
  if (input.bookingAlreadyPaid) return "SecondPaymentCaptured";
  return null;
}

/**
 * Full payment is eligible only for a Confirmed booking whose event is
 * Completed and whose overall payment outcome is still Awaiting Payment.
 */
export function isBookingEligibleForPayment(
  booking: Pick<
    StoredBookingDocument,
    "bookingStatus" | "eventProgress" | "bookingPaymentOutcome" | "verifiedPayment"
  >,
): boolean {
  return (
    booking.bookingStatus === "Confirmed" &&
    booking.eventProgress === "Completed" &&
    booking.bookingPaymentOutcome === "Awaiting Payment" &&
    booking.verifiedPayment === undefined
  );
}

/**
 * Provider callback verification must not settle an attempt against a
 * different booking, customer, or manager record.
 */
export function paymentAttemptBelongsToBooking(
  attempt: Pick<StoredPaymentAttemptDocument, "bookingId" | "customerId" | "managerId">,
  booking: Pick<StoredBookingDocument, "_id" | "customerId" | "managerId">,
): boolean {
  return (
    attempt.bookingId.equals(booking._id) &&
    attempt.customerId.equals(booking.customerId) &&
    attempt.managerId.equals(booking.managerId)
  );
}
