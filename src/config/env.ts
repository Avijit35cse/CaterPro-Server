
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const DEFAULT_PORT = 5000;
const ENV_FILE_NAME = ".env";
const MIN_PORT = 1;
const MAX_PORT = 65535;
const MIN_SECRET_LENGTH = 32;

const configDirectory = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(configDirectory, "../../.env");

export class EnvironmentConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvironmentConfigurationError";
  }
}

export interface ServerEnvironment {
  port: number;
  mongoUri: string;
  betterAuthSecret: string;
  betterAuthUrl: string;
  clientUrl: string;
  /** Optional external provider credentials; never exposed through any API response. */
  readonly googleClientId?: string;
  readonly googleClientSecret?: string;
  readonly stripeSecretKey?: string;
  readonly stripeWebhookSecret?: string;
  /**
   * Technical bridge for Stripe Test Mode while BDT settlement support is
   * unverified (BR-PLAT-002/003). Display/business currency remains BDT.
   */
  readonly stripeSettlementCurrency?: string;
  readonly stripeAmountMultiplier?: number;
  readonly geminiApiKey?: string;
}

let cachedEnvironment: ServerEnvironment | null = null;

function loadEnvironmentFile(): void {
  const result = dotenv.config({ path: envPath, override: false, quiet: true });

  if (result.error) {
    const error = result.error as NodeJS.ErrnoException;

    if (error.code !== "ENOENT" || !process.env.MONGODB_URI) {
      throw new EnvironmentConfigurationError(
        `Failed to load environment variables from ${ENV_FILE_NAME}.`,
      );
    }
  }
}

function readRequiredValue(name: string): string {
  const value = process.env[name];

  if (typeof value !== "string" || value.trim().length === 0) {
    throw new EnvironmentConfigurationError(
      `${name} environment variable is required.`,
    );
  }

  return value.trim();
}

function readOptionalValue(name: string): string | undefined {
  const value = process.env[name];

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  return value.trim();
}

function parsePort(): number {
  const rawPort = process.env.PORT;

  if (rawPort === undefined || rawPort.trim().length === 0) {
    return DEFAULT_PORT;
  }

  const trimmedPort = rawPort.trim();
  const invalidPortMessage =
    "PORT environment variable must be an integer between 1 and 65535.";

  if (!/^\d+$/.test(trimmedPort)) {
    throw new EnvironmentConfigurationError(invalidPortMessage);
  }

  const port = Number(trimmedPort);

  if (!Number.isSafeInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new EnvironmentConfigurationError(invalidPortMessage);
  }

  return port;
}

function parsePositiveMultiplier(): number | undefined {
  const raw = readOptionalValue("STRIPE_AMOUNT_MULTIPLIER");
  if (!raw) return undefined;
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new EnvironmentConfigurationError(
      "STRIPE_AMOUNT_MULTIPLIER must be a positive number.",
    );
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new EnvironmentConfigurationError(
      "STRIPE_AMOUNT_MULTIPLIER must be a positive number.",
    );
  }
  return parsed;
}

function readUrl(name: string): string {
  const value = readRequiredValue(name);

  try {
    const parsedUrl = new URL(value);

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Unsupported URL protocol.");
    }

    return parsedUrl.origin;
  } catch {
    throw new EnvironmentConfigurationError(
      `${name} must be a valid HTTP or HTTPS URL.`,
    );
  }
}

export function getEnvironment(): ServerEnvironment {
  if (cachedEnvironment) {
    return cachedEnvironment;
  }

  loadEnvironmentFile();

  const mongoUri = readRequiredValue("MONGODB_URI");
  const betterAuthSecret = readRequiredValue("BETTER_AUTH_SECRET");

  if (betterAuthSecret.length < MIN_SECRET_LENGTH) {
    throw new EnvironmentConfigurationError(
      "BETTER_AUTH_SECRET must contain at least 32 characters.",
    );
  }

  const googleClientId = readOptionalValue("GOOGLE_CLIENT_ID");
  const googleClientSecret = readOptionalValue("GOOGLE_CLIENT_SECRET");
  const stripeSecretKey = readOptionalValue("STRIPE_SECRET_KEY");
  const stripeWebhookSecret = readOptionalValue("STRIPE_WEBHOOK_SECRET");
  const stripeSettlementCurrency = readOptionalValue("STRIPE_SETTLEMENT_CURRENCY");
  const stripeAmountMultiplier = parsePositiveMultiplier();
  const geminiApiKey = readOptionalValue("GEMINI_API_KEY");

  cachedEnvironment = {
    port: parsePort(),
    mongoUri,
    betterAuthSecret,
    betterAuthUrl: readUrl("BETTER_AUTH_URL"),
    clientUrl: readUrl("CLIENT_URL"),
    ...(googleClientId ? { googleClientId } : {}),
    ...(googleClientSecret ? { googleClientSecret } : {}),
    ...(stripeSecretKey ? { stripeSecretKey } : {}),
    ...(stripeWebhookSecret ? { stripeWebhookSecret } : {}),
    ...(stripeSettlementCurrency
      ? { stripeSettlementCurrency: stripeSettlementCurrency.toLowerCase() }
      : {}),
    ...(stripeAmountMultiplier !== undefined
      ? { stripeAmountMultiplier }
      : {}),
    ...(geminiApiKey ? { geminiApiKey } : {}),
  };

  return cachedEnvironment;
}
