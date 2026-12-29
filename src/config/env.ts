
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
  /** SSLCommerz credentials; must remain server-side only. */
  readonly sslCommerzStoreId?: string;
  readonly sslCommerzStorePassword?: string;
  readonly sslCommerzIsLive: boolean;
  /** Public HTTPS origin used to build SSLCommerz callback/IPN URLs. */
  readonly sslCommerzCallbackBaseUrl?: string;
  readonly geminiApiKey?: string;
  readonly imgbbApiKey?: string;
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

function parseBoolean(name: string, defaultValue: boolean): boolean {
  const value = readOptionalValue(name);

  if (value === undefined) return defaultValue;
  if (value === "true") return true;
  if (value === "false") return false;

  throw new EnvironmentConfigurationError(
    `${name} must be either true or false.`,
  );
}

function readOptionalUrl(name: string): string | undefined {
  const value = readOptionalValue(name);
  if (!value) return undefined;

  try {
    const parsedUrl = new URL(value);
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new Error("Unsupported URL protocol.");
    }
    return parsedUrl.origin;
  } catch {
    throw new EnvironmentConfigurationError(
      `${name} must be a valid HTTP or HTTPS URL.`,
    );
  }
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
  const sslCommerzStoreId = readOptionalValue("SSLCOMMERZ_STORE_ID");
  const sslCommerzStorePassword = readOptionalValue("SSLCOMMERZ_STORE_PASSWORD");
  const sslCommerzIsLive = parseBoolean("SSLCOMMERZ_IS_LIVE", false);
  const sslCommerzCallbackBaseUrl = readOptionalUrl("SSLCOMMERZ_CALLBACK_BASE_URL");
  const geminiApiKey = readOptionalValue("GEMINI_API_KEY");
  const imgbbApiKey = readOptionalValue("IMGBB_API_KEY");

  cachedEnvironment = {
    port: parsePort(),
    mongoUri,
    betterAuthSecret,
    betterAuthUrl: readUrl("BETTER_AUTH_URL"),
    clientUrl: readUrl("CLIENT_URL"),
    ...(googleClientId ? { googleClientId } : {}),
    ...(googleClientSecret ? { googleClientSecret } : {}),
    ...(sslCommerzStoreId ? { sslCommerzStoreId } : {}),
    ...(sslCommerzStorePassword ? { sslCommerzStorePassword } : {}),
    sslCommerzIsLive,
    ...(sslCommerzCallbackBaseUrl ? { sslCommerzCallbackBaseUrl } : {}),
    ...(geminiApiKey ? { geminiApiKey } : {}),
    ...(imgbbApiKey ? { imgbbApiKey } : {}),
  };

  return cachedEnvironment;
}
