import type { NextFunction, Request, Response } from "express";
import { isDuplicateKeyError } from "../data/mongo-errors.js";
import type { ApiErrorBody, ApiErrorCode, ApiErrorDetail } from "../types/api.js";
import {
  ApiError,
  toSafeUpstreamDiagnosticMetadata,
  UpstreamServiceError,
} from "../utils/api-error.js";
import { logRequestError, type RequestLogMetadata } from "../utils/logger.js";
import { getRequestId } from "../utils/request.js";

function isJsonParseError(error: unknown): boolean {
  if (!(error instanceof SyntaxError)) {
    return false;
  }

  const candidate = error as SyntaxError & { status?: unknown; type?: unknown };
  return candidate.status === 400 && candidate.type === "entity.parse.failed";
}

function getSafeRequestPath(req: Request): string {
  const pathOnly = req.originalUrl.split("?")[0] || "/";
  return pathOnly.replace(/[0-9a-fA-F]{24}/g, ":id").slice(0, 256);
}

export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const requestId = getRequestId(res);
  const context = {
    requestId,
    method: req.method,
    path: getSafeRequestPath(req),
  };

  if (res.headersSent) {
    logRequestError(context, "Response headers were already sent before an error occurred.");
    next(error);
    return;
  }

  let status = 500;
  let code: ApiErrorCode = "INTERNAL_ERROR";
  let message = "An unexpected server error occurred.";
  let details: ApiErrorDetail[] | undefined;
  let logMessage = "Unexpected request failure.";
  let logMetadata: RequestLogMetadata | undefined;

  if (error instanceof ApiError) {
    status = error.status;
    code = error.code;
    message = error.message;
    details = error.details;
    logMessage = message;
  } else if (isJsonParseError(error)) {
    status = 400;
    code = "BAD_REQUEST";
    message = "Request body contains invalid JSON.";
    logMessage = message;
  } else if (isDuplicateKeyError(error)) {
    status = 409;
    code = "CONFLICT";
    message = "The operation conflicts with existing data.";
    logMessage = "Duplicate key conflict.";
  } else if (error instanceof UpstreamServiceError) {
    status = 502;
    code = "UPSTREAM_ERROR";
    message = "An external service is currently unavailable.";
    logMessage = "External provider failure.";
    logMetadata = toSafeUpstreamDiagnosticMetadata(error.diagnostic);
  }

  logRequestError(context, logMessage, logMetadata);

  const body: ApiErrorBody = {
    success: false,
    error: { code, message, requestId },
  };

  if (details) {
    body.error.details = details;
  }

  res.status(status).json(body);
}
