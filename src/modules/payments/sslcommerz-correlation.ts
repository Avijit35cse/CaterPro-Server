
import {
  parseBdtToPoisha,
  type SSLCommerzValidationResult,
} from "../../lib/sslcommerz.js";
import { UpstreamServiceError } from "../../utils/api-error.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";

const VALID_TRANSACTION_STATUSES = new Set(["VALID", "VALIDATED"]);
const FAILED_TRANSACTION_STATUSES = new Set(["FAILED", "CANCELLED"]);

/**
 * A provider validation response must contain all correlation fields
 * and match the trusted payment attempt and booking.
 */
export function assertSSLCommerzValidation(
  validation: SSLCommerzValidationResult,
  expectedValidationId: string,
  attempt: Pick<
    StoredPaymentAttemptDocument,
    "internalTransactionId" | "currency" | "amount"
  >,
  bookingReference: string,
): void {
  if (
    typeof validation.val_id !== "string" ||
    validation.val_id.trim() !== expectedValidationId
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz validation reference is missing or does not match.",
    );
  }

  if (
    typeof validation.tran_id !== "string" ||
    validation.tran_id.trim() !== attempt.internalTransactionId
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz transaction reference is missing or does not match.",
    );
  }

  if (
    typeof validation.value_a !== "string" ||
    validation.value_a.trim() !== bookingReference
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz booking reference is missing or does not match.",
    );
  }

  if (
    typeof validation.value_b !== "string" ||
    validation.value_b.trim() !== attempt.internalTransactionId
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz internal correlation reference is missing or does not match.",
    );
  }

  if (
    typeof validation.currency !== "string" ||
    validation.currency.toUpperCase() !== "BDT" ||
    attempt.currency !== "BDT"
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz currency did not match BDT.",
    );
  }

  const expectedPoisha = parseBdtToPoisha(attempt.amount.toString());
  const validatedPoisha = parseBdtToPoisha(validation.amount);

  if (
    expectedPoisha === null ||
    validatedPoisha === null ||
    expectedPoisha !== validatedPoisha
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz amount did not match the booking snapshot.",
    );
  }
}

export function isSSLCommerzValidationSuccessful(
  validation: SSLCommerzValidationResult,
): boolean {
  return VALID_TRANSACTION_STATUSES.has(
    validation.status.trim().toUpperCase(),
  );
}

export function isSSLCommerzValidationFailed(
  validation: SSLCommerzValidationResult,
): boolean {
  return FAILED_TRANSACTION_STATUSES.has(
    validation.status.trim().toUpperCase(),
  );
}

/** SSLCommerz risk_level = 1 requires review and must not settle. */
export function isSSLCommerzRiskReviewRequired(
  validation: SSLCommerzValidationResult,
): boolean {
  return (
    validation.risk_level !== undefined &&
    String(validation.risk_level).trim() === "1"
  );
}
