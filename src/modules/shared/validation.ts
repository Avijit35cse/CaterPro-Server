import type { Request } from "express";
import { Decimal128, ObjectId } from "mongodb";
import {
  calculatePaginationMeta,
  toMongoPaginationOptions,
  type PaginationMeta,
  type MongoPaginationOptions,
} from "../../data/pagination.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError, validationError } from "../../utils/api-error.js";

export const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;
export const DECIMAL_PATTERN = /^\d{1,12}(?:\.\d{1,4})?$/;
export const DEFAULT_PAGE = 1;
export const MAX_PAGE = 10_000;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

/** Fields clients must never be able to set through an application payload. */
export const PRIVILEGED_FIELDS = new Set([
  "role",
  "roles",
  "customerId",
  "managerId",
  "bookingStatus",
  "eventProgress",
  "bookingPaymentOutcome",
  "attemptStatus",
  "paid",
  "price",
  "total",
  "totalAmount",
  "amount",
  "verifiedAt",
  "verification",
  "verifiedByBackend",
  "readState",
  "review",
  "status",
  "internalTransactionId",
  "providerTransactionId",
  "providerSessionId",
  "providerValidationId",
  "availabilityStatus",
  "visibility",
]);

export interface ValidatedPagination {
  readonly page: number;
  readonly limit: number;
  readonly options: MongoPaginationOptions;
}

export function throwIfInvalid(details: readonly ApiErrorDetail[]): void {
  if (details.length > 0) {
    throw validationError([...details]);
  }
}

function readObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

export function assertAllowedQueryKeys(
  query: unknown,
  allowed: readonly string[],
  details: ApiErrorDetail[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(readObject(query))) {
    if (!allowedSet.has(key)) {
      details.push({ field: key, message: "Unknown query parameter." });
    }
  }
}

export function assertAllowedBodyKeys(
  body: unknown,
  allowed: readonly string[],
  details: ApiErrorDetail[],
): Record<string, unknown> {
  const raw = readObject(body);
  const allowedSet = new Set(allowed);

  for (const [key, value] of Object.entries(raw)) {
    if (!allowedSet.has(key)) {
      details.push({
        field: key,
        message: PRIVILEGED_FIELDS.has(key)
          ? "This field cannot be supplied by the client."
          : "Unknown request field.",
      });
    } else if (value === undefined) {
      details.push({ field: key, message: "Must not be undefined." });
    }
  }

  return raw;
}

export function parseObjectIdParam(raw: unknown, label = "Identifier"): ObjectId {
  if (typeof raw !== "string" || !OBJECT_ID_PATTERN.test(raw)) {
    throw new ApiError(400, "BAD_REQUEST", `Invalid ${label.toLowerCase()}.`);
  }
  return new ObjectId(raw);
}

export function parseOptionalObjectId(
  raw: unknown,
  field: string,
  details: ApiErrorDetail[],
): ObjectId | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !OBJECT_ID_PATTERN.test(raw)) {
    details.push({ field, message: "Must be a 24-character hexadecimal identifier." });
    return undefined;
  }
  return new ObjectId(raw);
}

export function parseEnumValue<T extends string>(
  raw: unknown,
  field: string,
  allowed: readonly T[],
  details: ApiErrorDetail[],
): T | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    details.push({ field, message: `Must be one of: ${allowed.join(", ")}.` });
    return undefined;
  }
  return raw as T;
}

export function parseRequiredEnum<T extends string>(
  raw: unknown,
  field: string,
  allowed: readonly T[],
  details: ApiErrorDetail[],
): T | undefined {
  if (raw === undefined) {
    details.push({ field, message: "This field is required." });
    return undefined;
  }
  return parseEnumValue(raw, field, allowed, details);
}

export function parseString(
  raw: unknown,
  field: string,
  options: { readonly required?: boolean; readonly maxLength?: number; readonly minLength?: number },
  details: ApiErrorDetail[],
): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    if (options.required) {
      details.push({ field, message: "This field is required." });
    }
    return undefined;
  }

  if (typeof raw !== "string") {
    details.push({ field, message: "Must be a string." });
    return undefined;
  }

  const value = raw.trim();
  const min = options.minLength ?? 1;
  const max = options.maxLength ?? 2000;

  if (value.length < min || value.length > max) {
    details.push({
      field,
      message: `Must be between ${min} and ${max} characters.`,
    });
    return undefined;
  }

  return value;
}

export function parseBoolean(
  raw: unknown,
  field: string,
  details: ApiErrorDetail[],
): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean" && raw !== "true" && raw !== "false") {
    details.push({ field, message: "Must be true or false." });
    return undefined;
  }
  return raw === true || raw === "true";
}

export function parsePositiveInteger(
  raw: unknown,
  field: string,
  options: { readonly required?: boolean; readonly max?: number } = {},
  details: ApiErrorDetail[],
): number | undefined {
  if (raw === undefined) {
    if (options.required) details.push({ field, message: "This field is required." });
    return undefined;
  }

  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  const max = options.max ?? 2_147_483_647;

  if (!/^\d+$/.test(text)) {
    details.push({ field, message: "Must be a positive integer." });
    return undefined;
  }

  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    details.push({ field, message: `Must be an integer between 1 and ${max}.` });
    return undefined;
  }

  return value;
}

export function parseDecimal(
  raw: unknown,
  field: string,
  options: { readonly required?: boolean; readonly allowZero?: boolean } = {},
  details: ApiErrorDetail[],
): Decimal128 | undefined {
  if (raw === undefined) {
    if (options.required) details.push({ field, message: "This field is required." });
    return undefined;
  }

  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!DECIMAL_PATTERN.test(text)) {
    details.push({ field, message: "Must be a non-negative decimal with at most 4 fractional digits." });
    return undefined;
  }

  const numeric = Number(text);
  if (!Number.isFinite(numeric) || (!options.allowZero && numeric <= 0)) {
    details.push({ field, message: "Must be greater than zero." });
    return undefined;
  }

  return Decimal128.fromString(text);
}

export function parseIsoDate(
  raw: unknown,
  field: string,
  options: { readonly required?: boolean } = {},
  details: ApiErrorDetail[],
): Date | undefined {
  if (raw === undefined) {
    if (options.required) details.push({ field, message: "This field is required." });
    return undefined;
  }

  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    details.push({ field, message: "Must be an ISO 8601 date-time string with a time zone." });
    return undefined;
  }

  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    details.push({ field, message: "Must be a valid date." });
    return undefined;
  }

  return date;
}

export function parsePaginationQuery(
  query: unknown,
  details: ApiErrorDetail[],
  defaultLimit = DEFAULT_LIMIT,
  maxLimit = MAX_LIMIT,
): ValidatedPagination | undefined {
  const raw = readObject(query);
  let page = DEFAULT_PAGE;
  let limit = defaultLimit;

  if (raw.page !== undefined) {
    const parsed = parsePositiveInteger(raw.page, "page", { max: MAX_PAGE }, details);
    if (parsed === undefined) return undefined;
    page = parsed;
  }

  if (raw.limit !== undefined) {
    const parsed = parsePositiveInteger(raw.limit, "limit", { max: maxLimit }, details);
    if (parsed === undefined) return undefined;
    limit = parsed;
  }

  const options = toMongoPaginationOptions({ page, limit });
  if (!options.ok) {
    details.push({ field: "page", message: options.message });
    return undefined;
  }

  return { page, limit, options: options.value };
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getBody(req: Request): Record<string, unknown> {
  return readObject(req.body);
}

/** Resource identifiers are returned as canonical 24-character hex strings. */
export function idToString(value: ObjectId): string {
  return value.toHexString();
}

/** Returns the trusted MongoDB identity attached by requireAuth. */
export function getTrustedUserId(req: Request): ObjectId {
  const trustedId = req.auth?.trustedUserId;
  if (!trustedId || !OBJECT_ID_PATTERN.test(trustedId)) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication is required.");
  }
  return new ObjectId(trustedId);
}

/** Safe pagination metadata builder for validated page/limit/total values. */
export function buildPaginationMeta(
  page: number,
  limit: number,
  total: number,
): PaginationMeta {
  const result = calculatePaginationMeta({ page, limit }, total);
  if (!result.ok) {
    throw new ApiError(500, "INTERNAL_ERROR", "Pagination metadata could not be calculated.");
  }
  return result.value;
}
