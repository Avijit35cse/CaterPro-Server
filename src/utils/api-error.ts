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

/** Safe upstream failure marker; raw provider messages are never returned. */
export class UpstreamServiceError extends Error {
  constructor(message = "Upstream provider request failed.") {
    super(message);
    this.name = "UpstreamServiceError";
  }
}

export function validationError(details: ApiErrorDetail[]): ApiError {
  return new ApiError(
    422,
    "VALIDATION_ERROR",
    "One or more fields are invalid.",
    details,
  );
}
