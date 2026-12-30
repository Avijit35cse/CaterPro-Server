import type {
  MongoCollection,
  MongoInsertDocument,
  MongoStoredDocument,
} from "../../data/mongo-types.js";

export const STRIPE_WEBHOOK_EVENT_OUTCOMES = [
  "settled",
  "already_paid",
  "marked_failed",
  "ignored_unpaid",
  "ignored_not_pending",
  "ignored_unsupported_event",
] as const;
export type StripeWebhookEventOutcome =
  (typeof STRIPE_WEBHOOK_EVENT_OUTCOMES)[number];

/**
 * Durable Stripe webhook idempotency record.
 * A unique eventId index prevents the same Stripe event from being processed
 * into payment state more than once, including across retries/concurrency.
 */
export interface StripeWebhookEventDocument {
  readonly eventId: string;
  readonly eventType: string;
  readonly checkoutSessionId?: string;
  readonly paymentIntentId?: string;
  readonly outcome: StripeWebhookEventOutcome;
  readonly processedAt: Date;
}

export type StoredStripeWebhookEventDocument =
  MongoStoredDocument<StripeWebhookEventDocument>;

export type StripeWebhookEventInsertDocument =
  MongoInsertDocument<StripeWebhookEventDocument>;

export type StripeWebhookEventCollection =
  MongoCollection<StripeWebhookEventDocument>;
