import Stripe from "stripe";
import { getEnvironment } from "../config/env.js";
import { UpstreamServiceError } from "../utils/api-error.js";

let cachedStripe: Stripe | null = null;

/** Returns the server-side Stripe client or null when credentials are absent. */
export function getStripeClient(): Stripe | null {
  const { stripeSecretKey } = getEnvironment();
  if (!stripeSecretKey) return null;
  if (!cachedStripe) {
    cachedStripe = new Stripe(stripeSecretKey);
  }
  return cachedStripe;
}

export function requireStripeClient(): Stripe {
  const client = getStripeClient();
  if (!client) {
    throw new UpstreamServiceError("Stripe is not configured on this deployment.");
  }
  return client;
}

export interface StripeSettlementConfig {
  readonly currency: string;
  readonly amountMultiplier: number;
}

/**
 * Resolves the configured Stripe Test Mode settlement currency and multiplier.
 * BDT remains the business/display currency; settlement assumptions are not
 * invented (BR-PLAT-002/003, SRS 8.9).
 */
export function getStripeSettlementConfig(): StripeSettlementConfig {
  const { stripeSettlementCurrency, stripeAmountMultiplier } = getEnvironment();
  if (!stripeSettlementCurrency || stripeAmountMultiplier === undefined) {
    throw new UpstreamServiceError(
      "Stripe settlement configuration is incomplete for this deployment.",
    );
  }
  return {
    currency: stripeSettlementCurrency,
    amountMultiplier: stripeAmountMultiplier,
  };
}

/** Converts a business-currency amount to the provider's smallest settlement unit. */
export function toStripeSmallestUnit(
  businessAmount: string,
  multiplier: number,
): number {
  const numeric = Number(businessAmount);
  if (!Number.isFinite(numeric) || numeric <= 0 || !Number.isFinite(multiplier) || multiplier <= 0) {
    throw new UpstreamServiceError("The payment amount could not be converted.");
  }
  const units = Math.round(numeric * multiplier);
  if (!Number.isSafeInteger(units) || units <= 0) {
    throw new UpstreamServiceError("The payment amount could not be converted.");
  }
  return units;
}

/** Rejects raw provider failures without exposing provider details to clients. */
export async function callStripe<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof UpstreamServiceError) throw error;
    throw new UpstreamServiceError("Stripe request failed.");
  }
}
