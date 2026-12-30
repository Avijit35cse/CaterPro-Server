import type { ApiErrorDetail } from "../../types/api.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import type { ContactMessageInsertDocument } from "./contact.types.js";

export const MAX_CONTACT_NAME_LENGTH = 120;
export const MAX_CONTACT_EMAIL_LENGTH = 254;
export const MAX_CONTACT_SUBJECT_LENGTH = 160;
export const MAX_CONTACT_MESSAGE_LENGTH = 4000;

const CONTACT_BODY_KEYS = ["name", "email", "subject", "message"] as const;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface ParsedContactMessageInput {
  readonly name: string;
  readonly email: string;
  readonly subject: string;
  readonly message: string;
}

/**
 * Validates the public Contact form. The public endpoint accepts only the
 * four form fields and rejects extra/privileged fields.
 */
export function parseContactMessageInput(
  rawBody: unknown,
): ParsedContactMessageInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, CONTACT_BODY_KEYS, details);

  const name = parseString(
    body.name,
    "name",
    { required: true, maxLength: MAX_CONTACT_NAME_LENGTH },
    details,
  );
  if (name && hasControlCharacters(name)) {
    details.push({ field: "name", message: "Must not contain control characters." });
  }

  const emailRaw = parseString(
    body.email,
    "email",
    { required: true, maxLength: MAX_CONTACT_EMAIL_LENGTH },
    details,
  );
  const email = emailRaw?.toLowerCase();
  if (email && !EMAIL_PATTERN.test(email)) {
    details.push({ field: "email", message: "Must be a valid email address." });
  }

  const subject = parseString(
    body.subject,
    "subject",
    { required: true, maxLength: MAX_CONTACT_SUBJECT_LENGTH },
    details,
  );
  if (subject && hasControlCharacters(subject)) {
    details.push({ field: "subject", message: "Must not contain control characters." });
  }

  const message = parseString(
    body.message,
    "message",
    { required: true, maxLength: MAX_CONTACT_MESSAGE_LENGTH },
    details,
  );

  throwIfInvalid(details);

  return {
    name: name!,
    email: email!,
    subject: subject!,
    message: message!,
  };
}

export function buildContactMessageInsert(
  input: ParsedContactMessageInput,
  now: Date,
): ContactMessageInsertDocument {
  return {
    name: input.name,
    email: input.email,
    subject: input.subject,
    message: input.message,
    createdAt: now,
    updatedAt: now,
  };
}
