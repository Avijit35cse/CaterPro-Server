import type { ObjectId } from "mongodb";
import type {
  MongoCollection,
  MongoInsertDocument,
  MongoStoredDocument,
} from "../../data/mongo-types.js";
import type { AuditTimestampsDocument, EntityIdString, IsoUtcDateString } from "../../types/domain.js";
import type { PublicPackageCardDto } from "../packages/catalog.dto.js";

/** Stored Customer wishlist entry. Uniqueness is enforced by (customerId, packageId). */
export interface WishlistItemDocument extends AuditTimestampsDocument {
  readonly customerId: ObjectId;
  readonly packageId: ObjectId;
}

export type StoredWishlistItemDocument = MongoStoredDocument<WishlistItemDocument>;
export type WishlistItemInsertDocument = MongoInsertDocument<WishlistItemDocument>;
export type WishlistItemCollection = MongoCollection<WishlistItemDocument>;

/** Customer-scoped wishlist entry returned by GET /customers/me/wishlist. */
export interface WishlistItemDto {
  readonly packageId: EntityIdString;
  readonly savedAt: IsoUtcDateString;
  readonly package: PublicPackageCardDto | null;
  readonly unavailableReason?: string;
}
