import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import {
  rewrapUpstreamServiceError,
  toSafeUpstreamDiagnosticMetadata,
  UpstreamServiceError,
} from "../src/utils/api-error.js";

test("UpstreamServiceError stores safe diagnostic metadata and defaults to UNKNOWN", () => {
  const error = new UpstreamServiceError("SSLCommerz request failed.", {
    code: "NETWORK_ERROR",
    stage: "sslcommerz.session_fetch",
    errorName: "TypeError",
    causeCode: "ENOTFOUND",
    httpStatus: 503,
    contentType: "Application/JSON; charset=utf-8",
    elapsedMs: 15000.4,
    timedOut: true,
    providerStatus: "failed",
  });

  assert.deepEqual(error.diagnostic, {
    code: "NETWORK_ERROR",
    stage: "sslcommerz.session_fetch",
    errorName: "TypeError",
    causeCode: "ENOTFOUND",
    httpStatus: 503,
    contentType: "application/json",
    elapsedMs: 15000,
    timedOut: true,
    providerStatus: "FAILED",
  });

  assert.deepEqual(
    toSafeUpstreamDiagnosticMetadata(error.diagnostic),
    {
      code: "NETWORK_ERROR",
      stage: "sslcommerz.session_fetch",
      errorName: "TypeError",
      causeCode: "ENOTFOUND",
      httpStatus: 503,
      contentType: "application/json",
      elapsedMs: 15000,
      timedOut: true,
      providerStatus: "FAILED",
    },
  );

  assert.deepEqual(new UpstreamServiceError().diagnostic, {
    code: "UNKNOWN",
    stage: "upstream.unknown",
  });
});

test("UpstreamServiceError drops unsafe or malformed diagnostic metadata", () => {
  const error = new UpstreamServiceError(
    "raw provider message store_passwd=supersecret customer@example.com",
    {
      code: "PROVIDER_REJECTED",
      stage: "sslcommerz.provider_response",
      errorName: "Error store_passwd=supersecret",
      causeCode: "ENOTFOUND customer@example.com",
      httpStatus: 999,
      contentType: "application/json; charset=utf-8 store_passwd=supersecret",
      elapsedMs: -5,
      timedOut: "yes",
      providerStatus: "FAILED store_passwd=supersecret",
    },
  );

  assert.deepEqual(error.diagnostic, {
    code: "PROVIDER_REJECTED",
    stage: "sslcommerz.provider_response",
    contentType: "application/json",
  });

  assert.deepEqual(
    toSafeUpstreamDiagnosticMetadata(error.diagnostic),
    {
      code: "PROVIDER_REJECTED",
      stage: "sslcommerz.provider_response",
      contentType: "application/json",
    },
  );
});

test("rewrapUpstreamServiceError preserves the sanitized diagnostic classification", () => {
  const original = new UpstreamServiceError("Unable to connect to the payment provider.", {
    code: "TIMEOUT",
    stage: "sslcommerz.session_fetch",
    errorName: "TimeoutError",
    causeCode: "UND_ERR_HEADERS_TIMEOUT",
    elapsedMs: 15000,
    timedOut: true,
  });

  const wrapped = rewrapUpstreamServiceError(
    original,
    "SSLCommerz checkout could not be confirmed. The payment attempt remains pending until its status is verified.",
  );

  assert.notEqual(wrapped, original);
  assert.equal(wrapped.name, "UpstreamServiceError");
  assert.equal(
    wrapped.message,
    "SSLCommerz checkout could not be confirmed. The payment attempt remains pending until its status is verified.",
  );
  assert.deepEqual(wrapped.diagnostic, original.diagnostic);
});

test("errorHandler logs only safe metadata and keeps the upstream client response generic", () => {
  const logs: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };

  try {
    const error = new UpstreamServiceError(
      "raw provider message store_passwd=supersecret customer@example.com",
      {
        code: "PROVIDER_REJECTED",
        stage: "sslcommerz.provider_response",
        errorName: "Error store_passwd=supersecret",
        causeCode: "ECONNRESET customer@example.com",
        httpStatus: 200,
        contentType: "application/json; charset=utf-8 store_passwd=supersecret",
        providerStatus: "FAILED store_passwd=supersecret",
        elapsedMs: 321,
        timedOut: false,
      },
    );

    let statusCode: number | undefined;
    let responseBody: unknown;
    const bookingId = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const attemptId = "bbbbbbbbbbbbbbbbbbbbbbbb";

    const req = {
      method: "POST",
      originalUrl: `/api/v1/bookings/${bookingId}/payment-attempts?attemptId=${attemptId}`,
    } as unknown as Request;

    const res = {
      locals: { requestId: "req_test" },
      headersSent: false,
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: unknown) {
        responseBody = body;
        return this;
      },
    } as unknown as Response;

    errorHandler(error, req, res, () => {});

    assert.equal(statusCode, 502);
    assert.deepEqual(responseBody, {
      success: false,
      error: {
        code: "UPSTREAM_ERROR",
        message: "An external service is currently unavailable.",
        requestId: "req_test",
      },
    });

    const logOutput = logs.join("\n");
    assert.match(logOutput, /External provider failure\./);
    assert.match(logOutput, /"code":"PROVIDER_REJECTED"/);
    assert.match(logOutput, /"stage":"sslcommerz.provider_response"/);
    assert.match(logOutput, /"httpStatus":200/);
    assert.match(logOutput, /"contentType":"application\/json"/);
    assert.match(logOutput, /"elapsedMs":321/);
    assert.match(logOutput, /"timedOut":false/);
    assert.match(logOutput, /\/api\/v1\/bookings\/:id\/payment-attempts/);

    const sensitiveValues = [
      "supersecret",
      "store_passwd",
      "customer@example.com",
      "raw provider message",
      "bookingId",
      bookingId,
      attemptId,
    ];
    for (const sensitiveValue of sensitiveValues) {
      assert.equal(
        logOutput.includes(sensitiveValue),
        false,
        `log output must not include ${sensitiveValue}`,
      );
    }
  } finally {
    console.error = originalConsoleError;
  }
});
