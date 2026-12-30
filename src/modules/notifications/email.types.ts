import type { StoredBookingDocument } from "../bookings/booking.types.js";
import type { StoredPaymentAttemptDocument } from "../payments/payment-attempt.types.js";
import type { UserDocument } from "../users/user.types.js";

export const EMAIL_NOTIFICATION_TYPES = [
  "Booking Submitted",
  "Payment Successful",
] as const;
export type EmailNotificationType = (typeof EMAIL_NOTIFICATION_TYPES)[number];

export interface EmailDeliveryDocument {
  readonly dedupeKey: string;
  readonly notificationType: EmailNotificationType;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly sentAt?: Date;
}

export interface EmailDeliveryClaimInput {
  readonly dedupeKey: string;
  readonly notificationType: EmailNotificationType;
}

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface BookingSubmittedEmailInput {
  readonly booking: StoredBookingDocument;
  readonly customer: Pick<UserDocument, "name" | "email">;
}

export interface PaymentSuccessfulEmailInput {
  readonly booking: StoredBookingDocument;
  readonly attempt: StoredPaymentAttemptDocument;
}

export type EmailSendOutcome =
  | "sent"
  | "duplicate"
  | "disabled"
  | "configuration_incomplete"
  | "configuration_invalid"
  | "invalid_recipient"
  | "recipient_unavailable"
  | "not_eligible"
  | "failed";
