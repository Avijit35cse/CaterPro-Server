import type { Decimal128, Int32, ObjectId } from "mongodb";
import type {
  MongoCollection,
  MongoInsertDocument,
  MongoStoredDocument,
} from "../../data/mongo-types.js";
import type {
  AuditTimestampsDocument,
  AuditTimestampsDto,
  EntityIdString,
  PendingSerializedMoney,
} from "../../types/domain.js";

/**
 * Embedded menu item document stored inside `packages.menuItems[]`.
 * Menu items are embedded in `packages`; no separate `menuItems` collection exists.
 * `foodCategory` intentionally has no enum because no taxonomy is confirmed.
 */
export interface PackageMenuItemDocument {
  readonly menuItemId: ObjectId;
  readonly name: string;
  readonly description?: string;
  readonly foodCategory: string;
  readonly imageUrl?: string;
  /** Informational item price in BDT. Never summed into the package price. */
  readonly price?: Decimal128;
}

export const PACKAGE_AVAILABILITY_STATUSES = [
  "Available",
  "Unavailable",
] as const;
export type PackageAvailabilityStatus =
  (typeof PACKAGE_AVAILABILITY_STATUSES)[number];

export const PACKAGE_VISIBILITY_VALUES = ["Visible", "Hidden"] as const;
export type PackageVisibility = (typeof PACKAGE_VISIBILITY_VALUES)[number];

export const DEFAULT_PACKAGE_AVAILABILITY_STATUS: PackageAvailabilityStatus =
  "Available";
export const DEFAULT_PACKAGE_VISIBILITY: PackageVisibility = "Visible";

/**
 * Persistence schema for the `packages` collection (`docs/06-database-design.md` 6.4).
 *
 * `_id: ObjectId` is added on stored reads via `MongoStoredDocument` and
 * remains optional on inserts via `MongoInsertDocument`.
 *
 * `availabilityStatus` is Manager-controlled for the owning Manager's packages.
 * `visibility` is Admin-controlled platform-wide.
 *
 * The fields are optional on stored documents for backward compatibility:
 * legacy packages without them are treated as Available and Visible.
 */
export interface PackageDocument extends AuditTimestampsDocument {
  readonly managerId: ObjectId;
  readonly categoryId: ObjectId;
  readonly name: string;
  readonly shortDescription: string;
  readonly description: string;
  readonly images: readonly string[];
  readonly pricePerPerson: Decimal128;
  readonly minimumGuestCount: Int32;
  readonly menuItems: readonly PackageMenuItemDocument[];
  readonly additionalInformation?: string;
  readonly isFeatured?: boolean;
  readonly availabilityStatus?: PackageAvailabilityStatus | null;
  readonly visibility?: PackageVisibility | null;
}

/** Stored `packages` document returned by the MongoDB driver. */
export type StoredPackageDocument = MongoStoredDocument<PackageDocument>;

/** Insert shape for `packages` before MongoDB assigns `_id`. */
export type PackageInsertDocument = MongoInsertDocument<PackageDocument>;

/** Typed collection handle alias for `packages`. */
export type PackageCollection = MongoCollection<PackageDocument>;

/** JSON-safe embedded menu item DTO (no raw BSON). */
export interface PackageMenuItemDto {
  readonly menuItemId: EntityIdString;
  readonly name: string;
  readonly description?: string;
  readonly foodCategory: string;
  readonly imageUrl?: string;
  /** Informational item price in BDT. Never summed into the package price. */
  readonly price?: PendingSerializedMoney;
}

/**
 * JSON-safe `packages` DTO (`docs/06-database-design.md` 6.4).
 * Uses `PendingSerializedMoney` for `pricePerPerson` until SRS 8.9 finalizes
 * JSON money serialization. Availability and visibility always expose their
 * backward-compatible effective values.
 */
export interface PackageDto extends AuditTimestampsDto {
  readonly id: EntityIdString;
  readonly managerId: EntityIdString;
  readonly categoryId: EntityIdString;
  readonly name: string;
  readonly shortDescription: string;
  readonly description: string;
  readonly images: readonly string[];
  readonly pricePerPerson: PendingSerializedMoney;
  readonly minimumGuestCount: number;
  readonly menuItems: readonly PackageMenuItemDto[];
  readonly additionalInformation?: string;
  readonly isFeatured?: boolean;
  readonly availabilityStatus: PackageAvailabilityStatus;
  readonly visibility: PackageVisibility;
}
