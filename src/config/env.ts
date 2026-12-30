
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

export const STRIPE_TEST_SECRET_KEY_PREFIXES = [
  "sk_test_",
  "rk_test_",
] as const;

export function isStripeTestModeSecretKey(value: string | undefined): boolean {
  return (
    typeof value === "string" &&
    STRIPE_TEST_SECRET_KEY_PREFIXES.some((prefix) => value.startsWith(prefix))
  );
}

export interface ServerEnvironment {
  port: number;
  nodeEnv: string;
  mongoUri: string;
  betterAuthSecret: string;
  betterAuthUrl: string;
  clientUrl: string;
  /** Optional external provider credentials; never exposed through any API response. */
  readonly googleClientId?: string;
  readonly googleClientSecret?: string;
  /** Stripe Test Mode credentials; must remain server-side only. Live keys are rejected in this phase. */
  readonly stripeSecretKey?: string;
  readonly stripeWebhookSecret?: string;
  readonly geminiApiKey?: string;
  readonly imgbbApiKey?: string;
  /** Optional Gmail SMTP notification credentials; server-side only. */
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly smtpUser?: string;
  readonly smtpPass?: string;
  readonly emailFrom?: string;
  readonly emailReplyTo?: string;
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

function parseOptionalPort(name: string): number | undefined {
  const rawPort = process.env[name];

  if (rawPort === undefined || rawPort.trim().length === 0) {
    return undefined;
  }

  const trimmedPort = rawPort.trim();
  const invalidPortMessage =
    `${name} environment variable must be an integer between 1 and 65535.`;

  if (!/^\d+$/.test(trimmedPort)) {
    throw new EnvironmentConfigurationError(invalidPortMessage);
  }

  const port = Number(trimmedPort);

  if (!Number.isSafeInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new EnvironmentConfigurationError(invalidPortMessage);
  }

  return port;
}

function readOptionalStripeTestSecret(
  name: string,
  allowedPrefixes: readonly string[],
): string | undefined {
  const value = readOptionalValue(name);
  if (value === undefined) return undefined;

  if (
    value.length > 255 ||
    /\s/.test(value) ||
    !allowedPrefixes.some((prefix) => value.startsWith(prefix))
  ) {
    throw new EnvironmentConfigurationError(
      name === "STRIPE_SECRET_KEY"
        ? `${name} must be a Stripe Test Mode server-side key (sk_test_ or rk_test_).`
        : `${name} must be a valid Stripe webhook signing secret.`,
    );
  }

  return value;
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

  const nodeEnv = readOptionalValue("NODE_ENV") ?? "development";
  const googleClientId = readOptionalValue("GOOGLE_CLIENT_ID");
  const googleClientSecret = readOptionalValue("GOOGLE_CLIENT_SECRET");
  const stripeSecretKey = readOptionalStripeTestSecret(
    "STRIPE_SECRET_KEY",
    STRIPE_TEST_SECRET_KEY_PREFIXES,
  );
  const stripeWebhookSecret = readOptionalStripeTestSecret(
    "STRIPE_WEBHOOK_SECRET",
    ["whsec_"],
  );
  const geminiApiKey = readOptionalValue("GEMINI_API_KEY");
  const imgbbApiKey = readOptionalValue("IMGBB_API_KEY");
  const smtpHost = readOptionalValue("SMTP_HOST");
  const smtpPort = parseOptionalPort("SMTP_PORT");
  const smtpUser = readOptionalValue("SMTP_USER");
  const smtpPass = readOptionalValue("SMTP_PASS");
  const emailFrom = readOptionalValue("EMAIL_FROM");
  const emailReplyTo = readOptionalValue("EMAIL_REPLY_TO");

  cachedEnvironment = {
    port: parsePort(),
    nodeEnv,
    mongoUri,
    betterAuthSecret,
    betterAuthUrl: readUrl("BETTER_AUTH_URL"),
    clientUrl: readUrl("CLIENT_URL"),
    ...(googleClientId ? { googleClientId } : {}),
    ...(googleClientSecret ? { googleClientSecret } : {}),
    ...(stripeSecretKey ? { stripeSecretKey } : {}),
    ...(stripeWebhookSecret ? { stripeWebhookSecret } : {}),
    ...(geminiApiKey ? { geminiApiKey } : {}),
    ...(imgbbApiKey ? { imgbbApiKey } : {}),
    ...(smtpHost ? { smtpHost } : {}),
    ...(smtpPort !== undefined ? { smtpPort } : {}),
    ...(smtpUser ? { smtpUser } : {}),
    ...(smtpPass ? { smtpPass } : {}),
    ...(emailFrom ? { emailFrom } : {}),
    ...(emailReplyTo ? { emailReplyTo } : {}),
  };

  return cachedEnvironment;
}
