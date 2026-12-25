import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128 } from "mongodb";
import { parseBdtToPoisha } from "../src/lib/sslcommerz.js";
import {
  assertSSLCommerzValidation,
  isSSLCommerzRiskReviewRequired,
  isSSLCommerzValidationFailed,
  isSSLCommerzValidationSuccessful,
} from "../src/modules/payments/sslcommerz-correlation.js";
import type { SSLCommerzValidationResult } from "../src/lib/sslcommerz.js";
import type { StoredPaymentAttemptDocument } from "../src/modules/payments/payment-attempt.types.js";

const ATTEMPT = {
  internalTransactionId: "CPTX-0123456789abcdef0123456789ab",
  currency: "BDT",
  amount: Decimal128.fromString("12500.50"),
} as Pick<
  StoredPaymentAttemptDocument,
  "internalTransactionId" | "currency" | "amount"
>;

const BOOKING_REFERENCE = "CPBK-2026-0001";
const VALIDATION_ID = "VAL-123456";

function validResponse(): SSLCommerzValidationResult {
  return {
    status: "VALIDATED",
    val_id: VALIDATION_ID,
    tran_id: ATTEMPT.internalTransactionId,
    value_a: BOOKING_REFERENCE,
    value_b: ATTEMPT.internalTransactionId,
    amount: "12500.50",
    currency: "BDT",
    risk_level: "0",
    bank_tran_id: "BANK-987654",
  };
}

test("parseBdtToPoisha converts exact BDT decimals without floating-point rounding", () => {
  assert.equal(parseBdtToPoisha("12500.50"), 1_250_050n);
  assert.equal(parseBdtToPoisha("12500.5"), 1_250_050n);
  assert.equal(parseBdtToPoisha(12500.5), 1_250_050n);
  assert.equal(parseBdtToPoisha("0.01"), null);
  assert.equal(parseBdtToPoisha("12500.505"), null);
  assert.equal(parseBdtToPoisha("-10"), null);
  assert.equal(parseBdtToPoisha("NaN"), null);
  assert.equal(parseBdtToPoisha(undefined), null);
});

test("assertSSLCommerzValidation accepts an exact validated provider response", () => {
  assert.doesNotThrow(() =>
    assertSSLCommerzValidation(
      validResponse(),
      VALIDATION_ID,
      ATTEMPT,
      BOOKING_REFERENCE,
    ),
  );
});

test("assertSSLCommerzValidation rejects mismatched val_id, tran_id, booking, currency, and amount", () => {
  const cases: Array<Partial<SSLCommerzValidationResult>> = [
    { val_id: "VAL-OTHER" },
    { tran_id: "CPTX-OTHER" },
    { value_a: "CPBK-OTHER" },
    { value_b: "CPTX-OTHER" },
    { currency: "USD" },
    { amount: "12500.49" },
    { amount: "12500.51" },
    { amount: undefined },
  ];

  for (const override of cases) {
    const response = { ...validResponse(), ...override };
    assert.throws(
      () =>
        assertSSLCommerzValidation(
          response,
          VALIDATION_ID,
          ATTEMPT,
          BOOKING_REFERENCE,
        ),
      /SSLCommerz/,
    );
  }
});

test("status helpers accept only conclusive SSLCommerz statuses", () => {
  assert.equal(isSSLCommerzValidationSuccessful(validResponse()), true);
  assert.equal(
    isSSLCommerzValidationSuccessful({ ...validResponse(), status: "VALID" }),
    true,
  );
  assert.equal(
    isSSLCommerzValidationSuccessful({ ...validResponse(), status: "FAILED" }),
    false,
  );
  assert.equal(
    isSSLCommerzValidationFailed({ ...validResponse(), status: "FAILED" }),
    true,
  );
  assert.equal(
    isSSLCommerzValidationFailed({ ...validResponse(), status: "CANCELLED" }),
    true,
  );
  assert.equal(
    isSSLCommerzValidationFailed({ ...validResponse(), status: "VALIDATED" }),
    false,
  );
});

test("risk_level 1 always requires review", () => {
  assert.equal(
    isSSLCommerzRiskReviewRequired({ ...validResponse(), risk_level: "1" }),
    true,
  );
  assert.equal(
    isSSLCommerzRiskReviewRequired({ ...validResponse(), risk_level: 1 }),
    true,
  );
  assert.equal(
    isSSLCommerzRiskReviewRequired({ ...validResponse(), risk_level: "0" }),
    false,
  );
  assert.equal(isSSLCommerzRiskReviewRequired(validResponse()), false);
});
