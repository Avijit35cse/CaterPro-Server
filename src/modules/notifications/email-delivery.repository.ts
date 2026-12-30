import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import type {
  EmailDeliveryClaimInput,
  EmailDeliveryDocument,
} from "./email.types.js";

async function getEmailDeliveriesCollection() {
  return getApplicationCollection<EmailDeliveryDocument>(
    COLLECTIONS.emailDeliveries,
  );
}

/**
 * Claims a notification dedupe key before sending. Returns false when another
 * delivery already claimed the key, preventing duplicate outbound email.
 */
export async function claimEmailDelivery(
  input: EmailDeliveryClaimInput,
): Promise<boolean> {
  const collection = await getEmailDeliveriesCollection();
  const now = new Date();

  try {
    await collection.insertOne({
      ...input,
      createdAt: now,
      updatedAt: now,
    });
    return true;
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return false;
    }
    throw error;
  }
}

export async function markEmailDeliverySent(
  dedupeKey: string,
  sentAt: Date,
): Promise<void> {
  const collection = await getEmailDeliveriesCollection();
  await collection.updateOne(
    { dedupeKey },
    { $set: { sentAt, updatedAt: sentAt } },
  );
}

/** Releases a claim only when no email was sent so a later attempt may retry. */
export async function releaseEmailDelivery(dedupeKey: string): Promise<void> {
  const collection = await getEmailDeliveriesCollection();
  await collection.deleteOne({ dedupeKey });
}
