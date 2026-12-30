import Stripe from "stripe";
import {
  getEnvironment,
  isStripeTestModeSecretKey,
} from "../config/env.js";
import { ApiError, UpstreamServiceError } from "../utils/api-error.js";

const REQUEST_TIMEOUT_MS = 15_000;
const MIN_BDT_MINOR_UNITS = 1_000;
const MAX_BDT_MINOR_UNITS = 50_000_000;
const STRIPE_CURRENCY = "bdt";

let cachedStripeClient: Stripe | null = null;
let cachedStripeSecretKey: string | null = null;

export interface StripeCheckoutSessionInput {
  readonly attemptId: string;
  readonly internalTransactionId: string;
  readonly bookingId: string;
  readonly bookingReference: string;
  readonly customerId: string;
  readonly managerId: string;
  readonly amountMinorUnits: number;
  readonly customerEmail: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

export interface StripeCheckoutSessionResult {
  readonly sessionId: string;
  readonly checkoutUrl: string;
}

export interface StripeReturnUrlPolicy {
  readonly testMode: boolean;
  readonly production: boolean;
}

export type StripeCheckoutSessionCreator = Pick<Stripe["checkout"]["sessions"], "create">;
export type StripeCheckoutSessionRetriever = Pick<Stripe["checkout"]["sessions"], "retrieve">;
export type StripeCheckoutSessionExpirer = Pick<Stripe["checkout"]["sessions"], "expire">;

const STRICT_HTTPS_RETURN_URL_POLICY: StripeReturnUrlPolicy = {
  testMode: false,
  production: true,
};

const LOCAL_HTTP_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);

/**
 * Converts an exact BDT decimal amount to Stripe minor units (poisha).
 * Uses integer arithmetic only; returns null for malformed or out-of-range values.
 */
export function parseBdtToMinorUnits(
  value: string | number | undefined,
): number | null {
  if (value === undefined) return null;

  const normalized =
    typeof value === "number"
      ? Number.isFinite(value)
        ? value.toFixed(2)
        : ""
      : value.trim();

  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(normalized)) return null;

  const [whole = "", fraction = ""] = normalized.split(".");
  const minorUnits = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));

  if (
    minorUnits < BigInt(MIN_BDT_MINOR_UNITS) ||
    minorUnits > BigInt(MAX_BDT_MINOR_UNITS)
  ) {
    return null;
  }

  return Number(minorUnits);
}

export function getStripeReturnUrlPolicy(): StripeReturnUrlPolicy {
  const environment = getEnvironment();
  return {
    testMode: isStripeTestModeSecretKey(environment.stripeSecretKey),
    production: environment.nodeEnv === "production",
  };
}

/**
 * Stripe return URLs must be HTTPS. HTTP is accepted only for localhost-style
 * hosts in non-production Stripe Test Mode.
 */
export function validateStripeReturnUrl(
  value: string,
  field: string,
  policy: StripeReturnUrlPolicy,
): string {
  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    throw new UpstreamServiceError(`Invalid Stripe ${field}.`, {
      code: "INVALID_INPUT",
      stage: "stripe.request_validation",
    });
  }

  if (parsed.username || parsed.password || parsed.hash) {
    throw new UpstreamServiceError(`Invalid Stripe ${field}.`, {
      code: "INVALID_INPUT",
      stage: "stripe.request_validation",
    });
  }

  const isLocalhost = LOCAL_HTTP_HOSTNAMES.has(parsed.hostname.toLowerCase());
  const allowsLocalhostHttp =
    policy.testMode && !policy.production && isLocalhost;

  const isAllowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && allowsLocalhostHttp);

  if (!isAllowedProtocol) {
    throw new UpstreamServiceError(`Invalid Stripe ${field}.`, {
      code: "INVALID_INPUT",
      stage: "stripe.request_validation",
    });
  }

  return parsed.toString();
}

function validateCheckoutUrl(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new UpstreamServiceError("Stripe returned no Checkout URL.", {
      code: "INVALID_PROVIDER_RESPONSE",
      stage: "stripe.checkout_session_response",
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new UpstreamServiceError("Stripe returned an invalid Checkout URL.", {
      code: "INVALID_PROVIDER_RESPONSE",
      stage: "stripe.checkout_session_response",
    });
  }

  const isStripeHost =
    parsed.hostname === "checkout.stripe.com" ||
    parsed.hostname.endsWith(".stripe.com");

  if (parsed.protocol !== "https:" || !isStripeHost) {
    throw new UpstreamServiceError(
      "Stripe returned an untrusted Checkout URL.",
      {
        code: "INVALID_PROVIDER_RESPONSE",
        stage: "stripe.checkout_session_response",
      },
    );
  }

  return parsed.toString();
}

export function getStripeClient(): Stripe {
  const secretKey = getEnvironment().stripeSecretKey;

  if (!secretKey) {
    throw new UpstreamServiceError(
      "Stripe payment configuration is unavailable.",
      {
        code: "CONFIG_MISSING",
        stage: "stripe.config",
      },
    );
  }

  if (!cachedStripeClient || cachedStripeSecretKey !== secretKey) {
    cachedStripeClient = new Stripe(secretKey, {
      timeout: REQUEST_TIMEOUT_MS,
      maxNetworkRetries: 0,
    });
    cachedStripeSecretKey = secretKey;
  }

  return cachedStripeClient;
}

export function getStripeWebhookSecret(): string {
  const webhookSecret = getEnvironment().stripeWebhookSecret;

  if (!webhookSecret) {
    throw new UpstreamServiceError(
      "Stripe webhook configuration is unavailable.",
      {
        code: "CONFIG_MISSING",
        stage: "stripe.config",
      },
    );
  }

  return webhookSecret;
}

export function getStripeCheckoutIdempotencyKey(
  internalTransactionId: string,
): string {
  return `caterpro-checkout-session:${internalTransactionId}`;
}

export function buildStripeCheckoutSessionParams(
  input: StripeCheckoutSessionInput,
  returnUrlPolicy: StripeReturnUrlPolicy = STRICT_HTTPS_RETURN_URL_POLICY,
): Stripe.Checkout.SessionCreateParams {
  if (
    !Number.isSafeInteger(input.amountMinorUnits) ||
    input.amountMinorUnits < MIN_BDT_MINOR_UNITS ||
    input.amountMinorUnits > MAX_BDT_MINOR_UNITS
  ) {
    throw new UpstreamServiceError("Invalid Stripe payment amount.", {
      code: "INVALID_INPUT",
      stage: "stripe.request_validation",
    });
  }

  const requiredText: readonly [string, string][] = [
    ["attempt ID", input.attemptId],
    ["internal transaction ID", input.internalTransactionId],
    ["booking ID", input.bookingId],
    ["booking reference", input.bookingReference],
    ["customer ID", input.customerId],
    ["manager ID", input.managerId],
    ["customer email", input.customerEmail],
  ];

  for (const [field, value] of requiredText) {
    if (value.trim().length === 0) {
      throw new UpstreamServiceError(`Invalid Stripe ${field}.`, {
        code: "INVALID_INPUT",
        stage: "stripe.request_validation",
      });
    }
  }

  const successUrl = validateStripeReturnUrl(
    input.successUrl,
    "success URL",
    returnUrlPolicy,
  );
  const cancelUrl = validateStripeReturnUrl(
    input.cancelUrl,
    "cancel URL",
    returnUrlPolicy,
  );

  return {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: STRIPE_CURRENCY,
          unit_amount: input.amountMinorUnits,
          product_data: {
            name: `CaterPro booking ${input.bookingReference}`,
          },
        },
      },
    ],
    customer_email: input.customerEmail,
    client_reference_id: input.internalTransactionId,
    metadata: {
      attemptId: input.attemptId,
      internalTransactionId: input.internalTransactionId,
      bookingId: input.bookingId,
      bookingReference: input.bookingReference,
      customerId: input.customerId,
      managerId: input.managerId,
    },
    success_url: successUrl,
    cancel_url: cancelUrl,
  };
}

function classifyStripeCreateError(error: unknown): {
  readonly code: "CONFIG_MISSING" | "NETWORK_ERROR" | "PROVIDER_REJECTED" | "HTTP_ERROR" | "UNKNOWN";
  readonly timedOut?: boolean;
} {
  if (error instanceof Stripe.errors.StripeAuthenticationError) {
    return { code: "CONFIG_MISSING" };
  }
  if (error instanceof Stripe.errors.StripeConnectionError) {
    return {
      code: "NETWORK_ERROR",
      ...(error.code === "ETIMEDOUT" ? { timedOut: true } : {}),
    };
  }
  if (error instanceof Stripe.errors.StripeRateLimitError) {
    return { code: "HTTP_ERROR" };
  }
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    return { code: "PROVIDER_REJECTED" };
  }
  if (error instanceof Stripe.errors.StripeAPIError) {
    return { code: "HTTP_ERROR" };
  }
  return { code: "UNKNOWN" };
}

export async function createStripeCheckoutSession(
  input: StripeCheckoutSessionInput,
  sessions?: StripeCheckoutSessionCreator,
  returnUrlPolicy?: StripeReturnUrlPolicy,
): Promise<StripeCheckoutSessionResult> {
  const resolvedSessions =
    sessions ?? getStripeClient().checkout.sessions;
  const resolvedReturnUrlPolicy =
    returnUrlPolicy ?? getStripeReturnUrlPolicy();
  const params = buildStripeCheckoutSessionParams(
    input,
    resolvedReturnUrlPolicy,
  );
  const startedAt = Date.now();

  try {
    const session = await resolvedSessions.create(params, {
      idempotencyKey: getStripeCheckoutIdempotencyKey(
        input.internalTransactionId,
      ),
    });

    if (
      typeof session.id !== "string" ||
      session.id.trim().length === 0
    ) {
      throw new UpstreamServiceError(
        "Stripe returned no Checkout Session ID.",
        {
          code: "INVALID_PROVIDER_RESPONSE",
          stage: "stripe.checkout_session_response",
          elapsedMs: Math.max(0, Date.now() - startedAt),
        },
      );
    }

    return {
      sessionId: session.id,
      checkoutUrl: validateCheckoutUrl(session.url),
    };
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;

    const classified = classifyStripeCreateError(error);
    throw new UpstreamServiceError(
      "Stripe Checkout could not be created. The payment attempt remains pending and can be retried.",
      {
        code: classified.code,
        stage: "stripe.checkout_session_create",
        ...(error instanceof Error ? { errorName: error.name } : {}),
        ...(classified.timedOut ? { timedOut: true } : {}),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      },
    );
  }
}

export async function retrieveStripeCheckoutSession(
  sessionId: string,
  sessions?: StripeCheckoutSessionRetriever,
): Promise<Stripe.Checkout.Session> {
  const trimmedSessionId = sessionId.trim();
  if (trimmedSessionId.length === 0) {
    throw new UpstreamServiceError("Invalid Stripe Checkout Session ID.", {
      code: "INVALID_INPUT",
      stage: "stripe.checkout_session_retrieve",
    });
  }

  const resolvedSessions = sessions ?? getStripeClient().checkout.sessions;
  const startedAt = Date.now();

  try {
    return await resolvedSessions.retrieve(trimmedSessionId);
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;

    const classified = classifyStripeCreateError(error);
    throw new UpstreamServiceError(
      "Stripe Checkout Session could not be retrieved. The payment attempt remains pending and no replacement session was created.",
      {
        code: classified.code,
        stage: "stripe.checkout_session_retrieve",
        ...(error instanceof Error ? { errorName: error.name } : {}),
        ...(classified.timedOut ? { timedOut: true } : {}),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      },
    );
  }
}

export async function expireStripeCheckoutSession(
  sessionId: string,
  sessions?: StripeCheckoutSessionExpirer,
): Promise<Stripe.Checkout.Session> {
  const trimmedSessionId = sessionId.trim();
  if (trimmedSessionId.length === 0) {
    throw new UpstreamServiceError("Invalid Stripe Checkout Session ID.", {
      code: "INVALID_INPUT",
      stage: "stripe.checkout_session_expire",
    });
  }

  const resolvedSessions = sessions ?? getStripeClient().checkout.sessions;
  const startedAt = Date.now();

  try {
    return await resolvedSessions.expire(trimmedSessionId);
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;

    const classified = classifyStripeCreateError(error);
    throw new UpstreamServiceError(
      "Stripe Checkout Session could not be expired. The competing payment attempt remains pending and no replacement session was created.",
      {
        code: classified.code,
        stage: "stripe.checkout_session_expire",
        ...(error instanceof Error ? { errorName: error.name } : {}),
        ...(classified.timedOut ? { timedOut: true } : {}),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      },
    );
  }
}

export function verifyStripeWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  webhookSecret: string = getStripeWebhookSecret(),
): Stripe.Event {
  if (!signature) {
    throw new ApiError(
      400,
      "BAD_REQUEST",
      "Stripe webhook signature is missing.",
    );
  }

  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    throw new ApiError(
      400,
      "BAD_REQUEST",
      "Stripe webhook raw request body is missing.",
    );
  }

  try {
    return Stripe.webhooks.constructEvent(
      rawBody,
      signature,
      webhookSecret,
    );
  } catch {
    throw new ApiError(
      400,
      "BAD_REQUEST",
      "Stripe webhook signature is invalid.",
    );
  }
}
