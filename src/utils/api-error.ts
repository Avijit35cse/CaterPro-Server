import type { ApiErrorCode, ApiErrorDetail } from "../types/api.js";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: ApiErrorDetail[];

  constructor(status: number, code: ApiErrorCode, message: string, details?: ApiErrorDetail[]) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;

    if (details) {
      this.details = details;
    }
  }
}

export const UPSTREAM_DIAGNOSTIC_CODES = [
  "CONFIG_MISSING",
  "INVALID_INPUT",
  "NETWORK_ERROR",
  "TIMEOUT",
  "HTTP_ERROR",
  "PROVIDER_REJECTED",
  "INVALID_PROVIDER_RESPONSE",
  "PERSISTENCE_FAILED",
  "UNKNOWN",
] as const;

export type UpstreamServiceDiagnosticCode =
  (typeof UPSTREAM_DIAGNOSTIC_CODES)[number];

export const UPSTREAM_SERVICE_STAGES = [
  "stripe.config",
  "stripe.request_validation",
  "stripe.checkout_session_create",
  "stripe.checkout_session_response",
  "stripe.checkout_session_retrieve",
  "stripe.checkout_session_expire",
  "stripe.webhook_signature",
  "stripe.webhook_processing",
  "payment.return_url_build",
  "payment.checkout_init",
  "payment.session_persist",
  "upstream.unknown",
] as const;

export type UpstreamServiceStage = (typeof UPSTREAM_SERVICE_STAGES)[number];

export interface UpstreamServiceDiagnostic {
  readonly code: UpstreamServiceDiagnosticCode;
  readonly stage: UpstreamServiceStage;
  readonly errorName?: string;
  readonly causeCode?: string;
  readonly httpStatus?: number;
  readonly contentType?: string;
  readonly elapsedMs?: number;
  readonly timedOut?: boolean;
  readonly providerStatus?: string;
}

export interface UpstreamServiceDiagnosticInput {
  readonly code?: UpstreamServiceDiagnosticCode;
  readonly stage?: UpstreamServiceStage;
  readonly errorName?: unknown;
  readonly causeCode?: unknown;
  readonly httpStatus?: unknown;
  readonly contentType?: unknown;
  readonly elapsedMs?: unknown;
  readonly timedOut?: unknown;
  readonly providerStatus?: unknown;
}

export type UpstreamDiagnosticLogMetadata = Readonly<
  Record<string, string | number | boolean>
>;

const DIAGNOSTIC_CODE_SET: ReadonlySet<string> = new Set(
  UPSTREAM_DIAGNOSTIC_CODES,
);
const STAGE_SET: ReadonlySet<string> = new Set(UPSTREAM_SERVICE_STAGES);

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_CODE_TOKEN = /^[A-Z0-9_.-]{1,64}$/;
const SAFE_CONTENT_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const SAFE_PROVIDER_STATUS = /^[A-Z0-9_.-]{1,40}$/;
const MAX_ELAPSED_MS = 86_400_000;

function sanitizeErrorName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return SAFE_ERROR_NAME.test(name) ? name : undefined;
}

function sanitizeCodeToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim().toUpperCase();
  return SAFE_CODE_TOKEN.test(token) ? token : undefined;
}

function sanitizeProviderStatus(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const status = value.trim().toUpperCase();
  return SAFE_PROVIDER_STATUS.test(status) ? status : undefined;
}

function sanitizeContentType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const [mimeType] = value.split(";");
  const normalized = mimeType?.trim().toLowerCase() ?? "";
  return normalized.length <= 129 && SAFE_CONTENT_TYPE.test(normalized)
    ? normalized
    : undefined;
}

function sanitizeHttpStatus(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

function sanitizeElapsedMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.round(value), MAX_ELAPSED_MS)
    : undefined;
}

function sanitizeTimedOut(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function sanitizeUpstreamDiagnostic(
  input: UpstreamServiceDiagnosticInput,
): UpstreamServiceDiagnostic {
  const code =
    typeof input.code === "string" && DIAGNOSTIC_CODE_SET.has(input.code)
      ? input.code
      : "UNKNOWN";
  const stage =
    typeof input.stage === "string" && STAGE_SET.has(input.stage)
      ? input.stage
      : "upstream.unknown";
  const errorName = sanitizeErrorName(input.errorName);
  const causeCode = sanitizeCodeToken(input.causeCode);
  const httpStatus = sanitizeHttpStatus(input.httpStatus);
  const contentType = sanitizeContentType(input.contentType);
  const elapsedMs = sanitizeElapsedMs(input.elapsedMs);
  const timedOut = sanitizeTimedOut(input.timedOut);
  const providerStatus = sanitizeProviderStatus(input.providerStatus);

  return {
    code,
    stage,
    ...(errorName !== undefined ? { errorName } : {}),
    ...(causeCode !== undefined ? { causeCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(timedOut !== undefined ? { timedOut } : {}),
    ...(providerStatus !== undefined ? { providerStatus } : {}),
  };
}

export function toSafeUpstreamDiagnosticMetadata(
  diagnostic: UpstreamServiceDiagnostic,
): UpstreamDiagnosticLogMetadata {
  const safe = sanitizeUpstreamDiagnostic(diagnostic);
  const metadata: Record<string, string | number | boolean> = {
    code: safe.code,
    stage: safe.stage,
  };

  if (safe.errorName !== undefined) metadata.errorName = safe.errorName;
  if (safe.causeCode !== undefined) metadata.causeCode = safe.causeCode;
  if (safe.httpStatus !== undefined) metadata.httpStatus = safe.httpStatus;
  if (safe.contentType !== undefined) metadata.contentType = safe.contentType;
  if (safe.elapsedMs !== undefined) metadata.elapsedMs = safe.elapsedMs;
  if (safe.timedOut !== undefined) metadata.timedOut = safe.timedOut;
  if (safe.providerStatus !== undefined) metadata.providerStatus = safe.providerStatus;

  return metadata;
}

/** Safe upstream failure marker; raw provider messages are never returned. */
export class UpstreamServiceError extends Error {
  readonly diagnostic: UpstreamServiceDiagnostic;

  constructor(
    message = "Upstream provider request failed.",
    diagnostic?: UpstreamServiceDiagnosticInput,
  ) {
    super(message);
    this.name = "UpstreamServiceError";
    this.diagnostic = sanitizeUpstreamDiagnostic(
      diagnostic ?? { code: "UNKNOWN", stage: "upstream.unknown" },
    );
  }
}

/** Replaces the message while preserving the already-sanitized diagnostic. */
export function rewrapUpstreamServiceError(
  error: UpstreamServiceError,
  message: string,
): UpstreamServiceError {
  return new UpstreamServiceError(message, error.diagnostic);
}

export function validationError(details: ApiErrorDetail[]): ApiError {
  return new ApiError(
    422,
    "VALIDATION_ERROR",
    "One or more fields are invalid.",
    details,
  );
}
