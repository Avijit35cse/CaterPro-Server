
import { getEnvironment } from "../config/env.js";
import {
  UpstreamServiceError,
  type UpstreamServiceStage,
} from "../utils/api-error.js";

const REQUEST_TIMEOUT_MS = 15_000;
const MIN_AMOUNT_IN_POISHA = 1_000n;
const MAX_AMOUNT_IN_POISHA = 50_000_000n;

export interface SSLCommerzCustomer {
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly address?: string;
}

export interface SSLCommerzSessionInput {
  readonly transactionId: string;
  readonly bookingReference: string;
  readonly amount: string;
  readonly currency: "BDT";
  readonly customer: SSLCommerzCustomer;
  readonly productName: string;
  readonly successUrl: string;
  readonly failUrl: string;
  readonly cancelUrl: string;
  readonly ipnUrl: string;
}

export interface SSLCommerzSessionResult {
  readonly checkoutUrl: string;
  readonly sessionKey: string;
}

export interface SSLCommerzValidationResult {
  readonly status: string;
  readonly tran_id?: string;
  readonly val_id?: string;
  readonly amount?: string | number;
  readonly currency?: string;
  readonly risk_level?: string | number;
  readonly bank_tran_id?: string;
  readonly store_amount?: string | number;
  readonly value_a?: string;
  readonly value_b?: string;
  readonly payment_method?: string;
  readonly card_type?: string;
}

type ProviderResponse = Record<string, unknown>;

function readErrorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

function readErrorCauseCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;

  const candidate = error as Error & {
    readonly code?: unknown;
    readonly cause?: unknown;
  };

  if (typeof candidate.code === "string") return candidate.code;

  const cause = candidate.cause;
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const causeCode = (cause as { readonly code?: unknown }).code;
    return typeof causeCode === "string" ? causeCode : undefined;
  }

  return undefined;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function getProviderConfiguration() {
  const environment = getEnvironment();
  const storeId = environment.sslCommerzStoreId;
  const storePassword = environment.sslCommerzStorePassword;

  if (!storeId || !storePassword) {
    throw new UpstreamServiceError(
      "SSLCommerz payment configuration is unavailable.",
      { code: "CONFIG_MISSING", stage: "sslcommerz.config" },
    );
  }

  const baseUrl = environment.sslCommerzIsLive
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";

  return { storeId, storePassword, baseUrl };
}

function isRecord(value: unknown): value is ProviderResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function requireText(value: string, field: string, maxLength: number): string {
  const normalized = value.trim();

  if (!normalized || normalized.length > maxLength) {
    throw new UpstreamServiceError(`Invalid SSLCommerz ${field}.`, {
      code: "INVALID_INPUT",
      stage: "sslcommerz.request_validation",
    });
  }

  return normalized;
}

function validateCallbackUrl(value: string, field: string): string {
  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    throw new UpstreamServiceError(`Invalid SSLCommerz ${field} URL.`, {
      code: "INVALID_INPUT",
      stage: "sslcommerz.request_validation",
    });
  }

  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    throw new UpstreamServiceError(`Invalid SSLCommerz ${field} URL.`, {
      code: "INVALID_INPUT",
      stage: "sslcommerz.request_validation",
    });
  }

  return parsed.toString();
}

/**
 * Converts a BDT decimal string or number into exact poisha without floating-point
 * rounding. Returns null for values outside the supported format or range.
 */
export function parseBdtToPoisha(value: string | number | undefined): bigint | null {
  if (value === undefined) return null;

  const normalized =
    typeof value === "number"
      ? Number.isFinite(value)
        ? value.toFixed(2)
        : ""
      : value.trim();

  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(normalized)) return null;

  const [whole = "", fraction = ""] = normalized.split(".");
  const poisha = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));

  return poisha >= MIN_AMOUNT_IN_POISHA && poisha <= MAX_AMOUNT_IN_POISHA
    ? poisha
    : null;
}

/**
 * Validates BDT amounts without floating-point arithmetic.
 * Accepted examples: "10", "10.5", "10.50".
 */
function validateAmount(amount: string): string {
  const normalized = amount.trim();

  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(normalized)) {
    throw new UpstreamServiceError("Invalid BDT payment amount.", {
      code: "INVALID_INPUT",
      stage: "sslcommerz.request_validation",
    });
  }

 const [whole = "", fraction = ""] = normalized.split(".");
  const poisha =
    BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));

  if (
    poisha < MIN_AMOUNT_IN_POISHA ||
    poisha > MAX_AMOUNT_IN_POISHA
  ) {
    throw new UpstreamServiceError(
      "Payment amount is outside the supported range.",
      {
        code: "INVALID_INPUT",
        stage: "sslcommerz.request_validation",
      },
    );
  }

  return `${whole}.${fraction.padEnd(2, "0")}`;
}

async function readProviderResponse(
  response: Response,
  startedAt: number,
  stage: UpstreamServiceStage,
): Promise<ProviderResponse> {
  const contentType = response.headers.get("content-type");

  if (!response.ok) {
    throw new UpstreamServiceError(
      "SSLCommerz returned an unsuccessful response.",
      {
        code: "HTTP_ERROR",
        stage,
        httpStatus: response.status,
        contentType,
        elapsedMs: elapsedSince(startedAt),
      },
    );
  }

  let payload: unknown;

  try {
    payload = await response.json();
  } catch (error) {
    throw new UpstreamServiceError(
      "SSLCommerz returned an invalid response.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage,
        httpStatus: response.status,
        contentType,
        elapsedMs: elapsedSince(startedAt),
        errorName: readErrorName(error),
      },
    );
  }

  if (!isRecord(payload)) {
    throw new UpstreamServiceError(
      "SSLCommerz returned an invalid response.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage,
        httpStatus: response.status,
        contentType,
        elapsedMs: elapsedSince(startedAt),
      },
    );
  }

  return payload;
}

export async function createSSLCommerzSession(
  input: SSLCommerzSessionInput,
): Promise<SSLCommerzSessionResult> {
  const startedAt = Date.now();
  const { storeId, storePassword, baseUrl } =
    getProviderConfiguration();

  const transactionId = requireText(
    input.transactionId,
    "transaction reference",
    30,
  );

  const amount = validateAmount(input.amount);
  const customerName = requireText(input.customer.name, "customer name", 100);
  const customerEmail = requireText(input.customer.email, "customer email", 100);
  const customerPhone = requireText(input.customer.phone, "customer phone", 40);
  const productName = requireText(input.productName, "product name", 255);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    throw new UpstreamServiceError("Invalid customer email address.", {
      code: "INVALID_INPUT",
      stage: "sslcommerz.request_validation",
    });
  }

  const parameters = new URLSearchParams();

  parameters.set("store_id", storeId);
  parameters.set("store_passwd", storePassword);
  parameters.set("total_amount", amount);
  parameters.set("currency", input.currency);
  parameters.set("tran_id", transactionId);
  parameters.set(
    "success_url",
    validateCallbackUrl(input.successUrl, "success"),
  );
  parameters.set(
    "fail_url",
    validateCallbackUrl(input.failUrl, "fail"),
  );
  parameters.set(
    "cancel_url",
    validateCallbackUrl(input.cancelUrl, "cancel"),
  );
  parameters.set(
    "ipn_url",
    validateCallbackUrl(input.ipnUrl, "IPN"),
  );

  parameters.set("cus_name", customerName);
  parameters.set("cus_email", customerEmail);
  parameters.set("cus_phone", customerPhone);

  if (input.customer.address?.trim()) {
    parameters.set("cus_add1", input.customer.address.trim().slice(0, 200));
  }

  parameters.set("shipping_method", "NO");
  parameters.set("product_name", productName);
  parameters.set("product_category", "Catering");
  parameters.set("product_profile", "non-physical-goods");
  // Custom fields echoed by SSLCommerz validation for booking correlation.
  parameters.set("value_a", requireText(input.bookingReference, "booking reference", 50));
  parameters.set("value_b", transactionId);
  parameters.set("format", "json");

  let response: Response;
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  try {
    response = await fetch(`${baseUrl}/gwprocess/v4/api.php`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: parameters.toString(),
      signal: timeoutSignal,
    });
  } catch (error) {
    const timedOut = timeoutSignal.aborted;

    throw new UpstreamServiceError(
      "Unable to connect to the payment provider.",
      {
        code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        stage: "sslcommerz.session_fetch",
        errorName: readErrorName(error),
        causeCode: readErrorCauseCode(error),
        elapsedMs: elapsedSince(startedAt),
        timedOut,
      },
    );
  }

  const payload = await readProviderResponse(
    response,
    startedAt,
    "sslcommerz.session_response",
  );
  const responseDiagnostic = {
    httpStatus: response.status,
    contentType: response.headers.get("content-type"),
    providerStatus: payload.status,
    elapsedMs: elapsedSince(startedAt),
  };

  if (payload.status !== "SUCCESS") {
    throw new UpstreamServiceError(
      "SSLCommerz could not create the payment session.",
      {
        code: "PROVIDER_REJECTED",
        stage: "sslcommerz.provider_response",
        ...responseDiagnostic,
      },
    );
  }

  const checkoutUrl = payload.GatewayPageURL;
  const sessionKey = payload.sessionkey;

  if (
    typeof checkoutUrl !== "string" ||
    typeof sessionKey !== "string" ||
    !sessionKey.trim() ||
    sessionKey.length > 200
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz returned an invalid checkout session.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage: "sslcommerz.session_validation",
        ...responseDiagnostic,
      },
    );
  }

  let parsedCheckoutUrl: URL;

  try {
    parsedCheckoutUrl = new URL(checkoutUrl);
  } catch {
    throw new UpstreamServiceError(
      "SSLCommerz returned an invalid checkout URL.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage: "sslcommerz.session_validation",
        ...responseDiagnostic,
      },
    );
  }

  const allowedHost =
    parsedCheckoutUrl.hostname === "sslcommerz.com" ||
    parsedCheckoutUrl.hostname.endsWith(".sslcommerz.com");

  if (
    parsedCheckoutUrl.protocol !== "https:" ||
    !allowedHost ||
    parsedCheckoutUrl.username ||
    parsedCheckoutUrl.password
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz returned an untrusted checkout URL.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage: "sslcommerz.session_validation",
        ...responseDiagnostic,
      },
    );
  }

  return {
    checkoutUrl: parsedCheckoutUrl.toString(),
    sessionKey,
  };
}

export async function validateSSLCommerzTransaction(
  validationId: string,
): Promise<SSLCommerzValidationResult> {
  const startedAt = Date.now();
  const { storeId, storePassword, baseUrl } =
    getProviderConfiguration();

  const valId = requireText(validationId, "validation reference", 100);

  const parameters = new URLSearchParams();
  parameters.set("val_id", valId);
  parameters.set("store_id", storeId);
  parameters.set("store_passwd", storePassword);
  parameters.set("v", "1");
  parameters.set("format", "json");

  let response: Response;
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  try {
    response = await fetch(
      `${baseUrl}/validator/api/validationserverAPI.php?${parameters.toString()}`,
      {
        method: "GET",
        signal: timeoutSignal,
      },
    );
  } catch (error) {
    const timedOut = timeoutSignal.aborted;

    throw new UpstreamServiceError(
      "Unable to validate the payment with SSLCommerz.",
      {
        code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        stage: "sslcommerz.validation_fetch",
        errorName: readErrorName(error),
        causeCode: readErrorCauseCode(error),
        elapsedMs: elapsedSince(startedAt),
        timedOut,
      },
    );
  }

  const payload = await readProviderResponse(
    response,
    startedAt,
    "sslcommerz.validation_response",
  );

  if (typeof payload.status !== "string") {
    throw new UpstreamServiceError(
      "SSLCommerz returned an invalid validation response.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage: "sslcommerz.validation_response",
        httpStatus: response.status,
        contentType: response.headers.get("content-type"),
        elapsedMs: elapsedSince(startedAt),
      },
    );
  }

  return {
    status: payload.status,
    ...(typeof payload.tran_id === "string"
      ? { tran_id: payload.tran_id }
      : {}),
    ...(typeof payload.val_id === "string"
      ? { val_id: payload.val_id }
      : {}),
    ...(typeof payload.amount === "string" ||
    typeof payload.amount === "number"
      ? { amount: payload.amount }
      : {}),
    ...(typeof payload.currency === "string"
      ? { currency: payload.currency }
      : {}),
    ...(typeof payload.risk_level === "string" ||
    typeof payload.risk_level === "number"
      ? { risk_level: payload.risk_level }
      : {}),
    ...(typeof payload.bank_tran_id === "string"
      ? { bank_tran_id: payload.bank_tran_id }
      : {}),
    ...(typeof payload.store_amount === "string" ||
    typeof payload.store_amount === "number"
      ? { store_amount: payload.store_amount }
      : {}),
    ...(typeof payload.value_a === "string" ? { value_a: payload.value_a } : {}),
    ...(typeof payload.value_b === "string" ? { value_b: payload.value_b } : {}),
    ...(typeof payload.payment_method === "string"
      ? { payment_method: payload.payment_method }
      : {}),
    ...(typeof payload.card_type === "string" ? { card_type: payload.card_type } : {}),
  };
}
