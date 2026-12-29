import { Router } from "express";
import type Stripe from "stripe";
import { verifyStripeWebhookSignature } from "../../lib/stripe.js";
import { webhookRateLimit } from "../../middlewares/rate-limit.middleware.js";
import { sendSuccess } from "../../utils/http.js";
import {
  processStripeWebhookEvent,
  type StripeWebhookProcessingResult,
} from "./payment-verification.service.js";

export type StripeWebhookEventProcessor = (
  event: Stripe.Event,
) => Promise<StripeWebhookProcessingResult>;

export type StripeWebhookSignatureVerifier = (
  rawBody: Buffer,
  signature: string | undefined,
) => Stripe.Event;

export function createStripeWebhookRouter(
  processEvent: StripeWebhookEventProcessor = processStripeWebhookEvent,
  verifySignature: StripeWebhookSignatureVerifier = (rawBody, signature) =>
    verifyStripeWebhookSignature(rawBody, signature),
): Router {
  const router = Router();

  /**
   * POST /api/v1/webhooks/stripe
   *
   * Mounted in app.ts with express.raw() before the global express.json()
   * middleware so Stripe signature verification receives the exact raw body.
   */
  router.post("/", webhookRateLimit, async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const event = verifySignature(rawBody, req.get("stripe-signature"));
      const result = await processEvent(event);
      sendSuccess(res, result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export const stripeWebhookRouter = createStripeWebhookRouter();
