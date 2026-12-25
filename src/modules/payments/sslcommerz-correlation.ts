import { parseBdtToPoisha, type SSLCommerzValidationResult } from "../../lib/sslcommerz.js";
import { UpstreamServiceError } from "../../utils/api-error.js";
import type { StoredPaymentAttemptDocument } from "./payment-attempt.types.js";

const VALID_TRANSACTION_STATUSES = new Set(["VALID", "VALIDATED"]);
const FAILED_TRANSACTION_STATUSES = new Set(["FAILED", "CANCELLED"]);

/**
 * Verifies that a server-side SSLCommerz validation response matches the
 * pending payment attempt and its trusted booking pricing snapshot.
 * Any mismatch throws `UpstreamServiceError` and prevents settlement.
 */
export function assertSSLCommerzValidation(
  validation: SSLCommerzValidationResult,
  expectedValidationId: string,
  attempt: Pick<StoredPaymentAttemptDocument, "internalTransactionId" | "currency" | "amount">,
  bookingReference: string,
): void {
  if (validation.val_id !== undefined && validation.val_id !== expectedValidationId) {
    throw new UpstreamServiceError("SSLCommerz validation reference did not match.");
  }
  if (validation.tran_id !== attempt.internalTransactionId) {
    throw new UpstreamServiceError("SSLCommerz transaction reference did not match.");
  }
  if (validation.value_a !== undefined && validation.value_a !== bookingReference) {
    throw new UpstreamServiceError("SSLCommerz booking reference did not match.");
  }
  if (
    validation.value_b !== undefined &&
    validation.value_b !== attempt.internalTransactionId
  ) {
    throw new UpstreamServiceError("SSLCommerz internal correlation reference did not match.");
  }
  if (validation.currency?.toUpperCase() !== "BDT" || attempt.currency !== "BDT") {
    throw new UpstreamServiceError("SSLCommerz currency did not match BDT.");
  }

  const expectedPoisha = parseBdtToPoisha(attempt.amount.toString());
  const validatedPoisha = parseBdtToPoisha(validation.amount);

  if (
    expectedPoisha === null ||
    validatedPoisha === null ||
    expectedPoisha !== validatedPoisha
  ) {
    throw new UpstreamServiceError("SSLCommerz amount did not match the booking snapshot.");
  }
}

export function isSSLCommerzValidationSuccessful(
  validation: SSLCommerzValidationResult,
): boolean {
  return VALID_TRANSACTION_STATUSES.has(validation.status.toUpperCase());
}

export function isSSLCommerzValidationFailed(
  validation: SSLCommerzValidationResult,
): boolean {
  return FAILED_TRANSACTION_STATUSES.has(validation.status.toUpperCase());
}

/** SSLCommerz `risk_level = 1` requires manual review and must not settle. */
export function isSSLCommerzRiskReviewRequired(
  validation: SSLCommerzValidationResult,
): boolean {
  return validation.risk_level !== undefined && String(validation.risk_level) === "1";
}
