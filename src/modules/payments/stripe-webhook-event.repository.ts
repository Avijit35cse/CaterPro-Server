import type { ClientSession } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type {
  StripeWebhookEventDocument,
  StripeWebhookEventInsertDocument,
  StoredStripeWebhookEventDocument,
} from "./stripe-webhook-event.types.js";

export interface StripeWebhookEventRepoDeps {
  readonly session?: ClientSession;
}

async function getStripeWebhookEventsCollection() {
  return getApplicationCollection<StripeWebhookEventDocument>(
    COLLECTIONS.stripeWebhookEvents,
  );
}

function withSession(
  deps?: StripeWebhookEventRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

export async function findStripeWebhookEventById(
  eventId: string,
  deps?: StripeWebhookEventRepoDeps,
): Promise<StoredStripeWebhookEventDocument | null> {
  const collection = await getStripeWebhookEventsCollection();
  return collection.findOne({ eventId }, withSession(deps));
}

export async function insertStripeWebhookEvent(
  input: StripeWebhookEventInsertDocument,
  deps?: StripeWebhookEventRepoDeps,
): Promise<void> {
  const collection = await getStripeWebhookEventsCollection();
  await collection.insertOne(input, withSession(deps));
}
