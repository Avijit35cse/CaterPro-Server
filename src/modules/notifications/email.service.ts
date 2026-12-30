import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import {
  getEnvironment,
  type ServerEnvironment,
} from "../../config/env.js";
import { findUserById } from "../users/user.repository.js";
import {
  claimEmailDelivery,
  markEmailDeliverySent,
  releaseEmailDelivery,
} from "./email-delivery.repository.js";
import {
  resolveSmtpConfiguration,
  type SmtpConfiguration,
} from "./email.config.js";
import {
  buildBookingSubmittedEmail,
  buildPaymentSuccessfulEmail,
  type BuiltEmail,
} from "./email.templates.js";
import type {
  BookingSubmittedEmailInput,
  EmailDeliveryClaimInput,
  EmailMessage,
  EmailNotificationType,
  EmailSendOutcome,
  PaymentSuccessfulEmailInput,
} from "./email.types.js";
import { normalizeEmailAddress } from "./email.validation.js";

type EmailTransport = Pick<Transporter, "sendMail">;

export interface EmailServiceDeps {
  readonly getEnvironment: () => ServerEnvironment;
  readonly resolveConfiguration: (
    environment: ServerEnvironment,
  ) => ReturnType<typeof resolveSmtpConfiguration>;
  readonly createTransport: (config: SmtpConfiguration) => EmailTransport;
  readonly claimDelivery: (input: EmailDeliveryClaimInput) => Promise<boolean>;
  readonly markDeliverySent: (dedupeKey: string, sentAt: Date) => Promise<void>;
  readonly releaseDelivery: (dedupeKey: string) => Promise<void>;
  readonly findUserById: typeof findUserById;
  readonly now: () => Date;
  readonly reportError: (
    message: string,
    metadata: Readonly<Record<string, string | number | boolean>>,
  ) => void;
}

const defaultEmailServiceDeps: EmailServiceDeps = {
  getEnvironment,
  resolveConfiguration: resolveSmtpConfiguration,
  createTransport: (config) =>
    nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      requireTLS: config.requireTls,
      auth: {
        user: config.user,
        pass: config.pass,
      },
      tls: {
        minVersion: "TLSv1.2",
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      logger: false,
      debug: false,
    }),
  claimDelivery: claimEmailDelivery,
  markDeliverySent: markEmailDeliverySent,
  releaseDelivery: releaseEmailDelivery,
  findUserById,
  now: () => new Date(),
  reportError: (message, metadata) => {
    console.error(message, metadata);
  },
};

function errorMetadata(
  error: unknown,
): Readonly<Record<string, string | number | boolean>> {
  const errorName = error instanceof Error ? error.name : "UnknownError";
  const rawCode =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { readonly code?: unknown }).code
      : undefined;
  const code =
    typeof rawCode === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(rawCode)
      ? rawCode
      : undefined;

  return {
    errorName,
    ...(code ? { errorCode: code } : {}),
  };
}

function mergeDeps(
  overrides: Partial<EmailServiceDeps>,
): EmailServiceDeps {
  return { ...defaultEmailServiceDeps, ...overrides };
}

async function deliverPreparedEmail(
  input: {
    readonly to: string;
    readonly notificationType: EmailNotificationType;
    readonly dedupeKey: string;
    readonly content: BuiltEmail;
  },
  deps: EmailServiceDeps,
): Promise<EmailSendOutcome> {
  const resolution = deps.resolveConfiguration(deps.getEnvironment());

  if (resolution.status === "disabled") {
    return "disabled";
  }

  if (resolution.status === "incomplete") {
    deps.reportError(
      "[email] Gmail SMTP notifications are disabled because configuration is incomplete.",
      {
        notificationType: input.notificationType,
        missing: resolution.missing.join(","),
      },
    );
    return "configuration_incomplete";
  }

  if (resolution.status === "invalid") {
    deps.reportError(
      "[email] Gmail SMTP notifications are disabled because configuration is invalid.",
      {
        notificationType: input.notificationType,
        reason: resolution.reason,
      },
    );
    return "configuration_invalid";
  }

  const recipient = normalizeEmailAddress(input.to);
  if (!recipient) {
    deps.reportError(
      "[email] Recipient email is invalid; notification was skipped.",
      {
        notificationType: input.notificationType,
        dedupeKey: input.dedupeKey,
      },
    );
    return "invalid_recipient";
  }

  let claimed: boolean;
  try {
    claimed = await deps.claimDelivery({
      dedupeKey: input.dedupeKey,
      notificationType: input.notificationType,
    });
  } catch (error) {
    deps.reportError(
      "[email] Could not claim notification delivery; email was skipped.",
      {
        notificationType: input.notificationType,
        dedupeKey: input.dedupeKey,
        ...errorMetadata(error),
      },
    );
    return "failed";
  }

  if (!claimed) {
    return "duplicate";
  }

  const message: EmailMessage = {
    to: recipient,
    subject: input.content.subject,
    html: input.content.html,
    text: input.content.text,
  };

  try {
    const transport = deps.createTransport(resolution.config);
    await transport.sendMail({
      from: resolution.config.from,
      to: message.to,
      ...(resolution.config.replyTo
        ? { replyTo: resolution.config.replyTo }
        : {}),
      subject: message.subject,
      html: message.html,
      text: message.text,
    });
  } catch (error) {
    deps.reportError(
      "[email] Email delivery failed; the business operation remains successful.",
      {
        notificationType: input.notificationType,
        dedupeKey: input.dedupeKey,
        ...errorMetadata(error),
      },
    );

    try {
      await deps.releaseDelivery(input.dedupeKey);
    } catch (releaseError) {
      deps.reportError(
        "[email] Failed to release delivery claim after a send failure.",
        {
          notificationType: input.notificationType,
          dedupeKey: input.dedupeKey,
          ...errorMetadata(releaseError),
        },
      );
    }

    return "failed";
  }

  try {
    await deps.markDeliverySent(input.dedupeKey, deps.now());
  } catch (error) {
    deps.reportError(
      "[email] Email was sent, but its delivery status could not be recorded.",
      {
        notificationType: input.notificationType,
        dedupeKey: input.dedupeKey,
        ...errorMetadata(error),
      },
    );
  }

  return "sent";
}

/** Sends the booking-request-received email as a best-effort notification. */
export async function notifyBookingSubmittedByEmail(
  input: BookingSubmittedEmailInput,
  overrides: Partial<EmailServiceDeps> = {},
): Promise<EmailSendOutcome> {
  const deps = mergeDeps(overrides);
  const dedupeKey = `booking-submitted:${input.booking._id.toHexString()}`;

  try {
    const content = buildBookingSubmittedEmail(
      input.booking,
      input.customer.name,
    );

    return await deliverPreparedEmail(
      {
        to: input.customer.email,
        notificationType: "Booking Submitted",
        dedupeKey,
        content,
      },
      deps,
    );
  } catch (error) {
    deps.reportError(
      "[email] Booking submitted email could not be prepared.",
      {
        notificationType: "Booking Submitted",
        dedupeKey,
        ...errorMetadata(error),
      },
    );
    return "failed";
  }
}

/** Sends the payment-confirmed email only for server-verified paid bookings. */
export async function notifyPaymentSuccessfulByEmail(
  input: PaymentSuccessfulEmailInput,
  overrides: Partial<EmailServiceDeps> = {},
): Promise<EmailSendOutcome> {
  const deps = mergeDeps(overrides);
  const { booking, attempt } = input;
  const dedupeKey = `payment-successful:${booking._id.toHexString()}:${attempt._id.toHexString()}`;

  if (
    booking.bookingPaymentOutcome !== "Paid" ||
    booking.verifiedPayment === undefined ||
    attempt.attemptStatus !== "Paid" ||
    attempt.verification?.verifiedByBackend !== true ||
    !attempt.bookingId.equals(booking._id) ||
    !booking.verifiedPayment.paymentAttemptId.equals(attempt._id)
  ) {
    return "not_eligible";
  }

  try {
    const user = await deps.findUserById(booking.customerId);
    if (!user) {
      deps.reportError(
        "[email] Payment confirmation email was skipped because the customer profile was unavailable.",
        {
          notificationType: "Payment Successful",
          dedupeKey,
        },
      );
      return "recipient_unavailable";
    }

    const content = buildPaymentSuccessfulEmail(booking, attempt);

    return await deliverPreparedEmail(
      {
        to: user.email,
        notificationType: "Payment Successful",
        dedupeKey,
        content,
      },
      deps,
    );
  } catch (error) {
    deps.reportError(
      "[email] Payment confirmation email could not be prepared.",
      {
        notificationType: "Payment Successful",
        dedupeKey,
        ...errorMetadata(error),
      },
    );
    return "failed";
  }
}
