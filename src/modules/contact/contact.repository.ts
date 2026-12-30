import type { ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type {
  ContactMessageDocument,
  ContactMessageInsertDocument,
  StoredContactMessageDocument,
} from "./contact.types.js";

async function getContactMessagesCollection() {
  return getApplicationCollection<ContactMessageDocument>(
    COLLECTIONS.contactMessages,
  );
}

export async function createContactMessage(
  input: ContactMessageInsertDocument,
): Promise<StoredContactMessageDocument> {
  const collection = await getContactMessagesCollection();
  const document: ContactMessageInsertDocument & { _id?: ObjectId } = {
    ...input,
  };

  await collection.insertOne(document);
  return document as StoredContactMessageDocument;
}
