import type { ObjectId } from "mongodb";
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
 * Validates the Customer contact fields required for Stripe Checkout initiation.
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
      return "Add a contact number to your profile before starting a Stripe payment.";
    case "MissingEmail":
      return "Your account email is missing. Contact support to repair your account before starting a Stripe payment.";
  }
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
 * A pending Stripe attempt may be reused for the same booking so only one
 * active Checkout Session exists per booking.
 */
export function isReusablePendingStripeAttempt(
  attempt: Pick<
    StoredPaymentAttemptDocument,
    "bookingId" | "provider" | "attemptStatus"
  >,
  bookingId: ObjectId,
): boolean {
  return (
    attempt.provider === "Stripe" &&
    attempt.attemptStatus === "Pending" &&
    attempt.bookingId.equals(bookingId)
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
