import type { ObjectId } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import type { MongoFilter } from "../../data/mongo-types.js";
import {
  buildWishlistItemFilter,
  buildWishlistItemInsert,
} from "./wishlist-rules.js";
import type {
  StoredWishlistItemDocument,
  WishlistItemDocument,
} from "./wishlist.types.js";

async function getWishlistCollection() {
  return getApplicationCollection<WishlistItemDocument>(
    COLLECTIONS.wishlistItems,
  );
}

export async function listWishlistItems(
  customerId: ObjectId,
): Promise<StoredWishlistItemDocument[]> {
  const collection = await getWishlistCollection();
  const filter: MongoFilter<WishlistItemDocument> = buildWishlistItemFilter(customerId);

  return collection.find(filter).sort({ createdAt: -1, _id: -1 }).toArray();
}

export async function addWishlistItem(
  customerId: ObjectId,
  packageId: ObjectId,
  now: Date,
): Promise<"created" | "existing"> {
  const collection = await getWishlistCollection();
  const document = buildWishlistItemInsert(customerId, packageId, now);

  try {
    const result = await collection.updateOne(
      buildWishlistItemFilter(customerId, packageId),
      { $setOnInsert: document },
      { upsert: true },
    );
    return result.upsertedCount === 1 ? "created" : "existing";
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return "existing";
    }
    throw error;
  }
}

export async function removeWishlistItem(
  customerId: ObjectId,
  packageId: ObjectId,
): Promise<boolean> {
  const collection = await getWishlistCollection();
  const result = await collection.deleteOne(
    buildWishlistItemFilter(customerId, packageId),
  );
  return result.deletedCount === 1;
}
