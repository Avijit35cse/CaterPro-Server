import type { ServerEnvironment } from "../../config/env.js";
import { isValidEmailAddress } from "./email.validation.js";

export const GMAIL_SMTP_HOST = "smtp.gmail.com";
export const GMAIL_STARTTLS_PORT = 587;
export const GMAIL_TLS_PORT = 465;

export const SMTP_REQUIRED_ENV_NAMES = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "EMAIL_FROM",
] as const;

export interface SmtpConfiguration {
  readonly host: typeof GMAIL_SMTP_HOST;
  readonly port: number;
  readonly secure: boolean;
  readonly requireTls: boolean;
  readonly user: string;
  readonly pass: string;
  readonly from: string;
  readonly replyTo?: string;
}

export type SmtpConfigurationResolution =
  | { readonly status: "disabled" }
  | {
      readonly status: "incomplete";
      readonly missing: readonly string[];
    }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "ready"; readonly config: SmtpConfiguration };

type SmtpEnvironment = Pick<
  ServerEnvironment,
  | "smtpHost"
  | "smtpPort"
  | "smtpUser"
  | "smtpPass"
  | "emailFrom"
  | "emailReplyTo"
>;

export function resolveSmtpConfiguration(
  environment: SmtpEnvironment,
): SmtpConfigurationResolution {
  const hasAnyValue =
    environment.smtpHost !== undefined ||
    environment.smtpPort !== undefined ||
    environment.smtpUser !== undefined ||
    environment.smtpPass !== undefined ||
    environment.emailFrom !== undefined ||
    environment.emailReplyTo !== undefined;

  if (!hasAnyValue) {
    return { status: "disabled" };
  }

  const missing: string[] = [];
  if (!environment.smtpHost) missing.push("SMTP_HOST");
  if (environment.smtpPort === undefined) missing.push("SMTP_PORT");
  if (!environment.smtpUser) missing.push("SMTP_USER");
  if (!environment.smtpPass) missing.push("SMTP_PASS");
  if (!environment.emailFrom) missing.push("EMAIL_FROM");

  if (missing.length > 0) {
    return { status: "incomplete", missing };
  }

  if (environment.smtpHost?.toLowerCase() !== GMAIL_SMTP_HOST) {
    return { status: "invalid", reason: `SMTP_HOST must be ${GMAIL_SMTP_HOST}.` };
  }

  if (
    environment.smtpPort !== GMAIL_STARTTLS_PORT &&
    environment.smtpPort !== GMAIL_TLS_PORT
  ) {
    return {
      status: "invalid",
      reason: `SMTP_PORT must be ${GMAIL_STARTTLS_PORT} (STARTTLS) or ${GMAIL_TLS_PORT} (TLS).`,
    };
  }

  const user = environment.smtpUser!;
  if (!isValidEmailAddress(user)) {
    return { status: "invalid", reason: "SMTP_USER must be a valid email address." };
  }

  const from = environment.emailFrom!;
  if (!isValidEmailAddress(from)) {
    return { status: "invalid", reason: "EMAIL_FROM must be a valid email address." };
  }

  const replyTo = environment.emailReplyTo;
  if (replyTo !== undefined && !isValidEmailAddress(replyTo)) {
    return { status: "invalid", reason: "EMAIL_REPLY_TO must be a valid email address." };
  }

  const pass = environment.smtpPass!;
  if (pass.length === 0) {
    return { status: "invalid", reason: "SMTP_PASS must not be empty." };
  }

  const config: SmtpConfiguration = {
    host: GMAIL_SMTP_HOST,
    port: environment.smtpPort,
    secure: environment.smtpPort === GMAIL_TLS_PORT,
    requireTls: environment.smtpPort === GMAIL_STARTTLS_PORT,
    user,
    pass,
    from,
    ...(replyTo ? { replyTo } : {}),
  };

  return { status: "ready", config };
}
