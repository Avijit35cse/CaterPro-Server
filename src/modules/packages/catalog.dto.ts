import type {
  PackageAvailabilityStatus,
  PackageMenuItemDocument,
  StoredPackageDocument,
} from "./package.types.js";
import type { PackageMenuItemDto } from "./package.types.js";
import { resolvePackageAvailability } from "./package-policy.js";
import type { PublicCategoryDto, StoredCategoryDocument } from "./category.types.js";
import type { StoredUserDocument } from "../users/user.types.js";
import type { EntityIdString, PendingSerializedMoney } from "../../types/domain.js";

const LEGACY_CATERMANGER_NAME = "CaterManger";
const CORRECT_CATERMANAGER_NAME = "CaterPro CaterManager";

/** Corrects only the known legacy business/display name value; all other values pass through. */
export function normalizeCaterManagerBusinessName(value: string): string {
  return value.trim() === LEGACY_CATERMANGER_NAME
    ? CORRECT_CATERMANAGER_NAME
    : value;
}

/**
 * Public package card DTO (`GET /api/v1/packages` and `/featured`).
 * Excludes manager/audit internals, embedded menu items, and raw BSON values.
 */
export interface PublicPackageCardDto {
  readonly id: EntityIdString;
  readonly name: string;
  readonly shortDescription: string;
  readonly categoryId: EntityIdString;
  readonly category: string;
  readonly pricePerPerson: PendingSerializedMoney;
  readonly minimumGuestCount: number;
  readonly image: string | null;
  readonly availabilityStatus: PackageAvailabilityStatus;
}

/** Public manager/business contact details shown on package details. */
export interface PublicManagerBusinessInfo {
  readonly managerName: string;
  readonly businessName?: string;
  readonly description?: string;
  readonly contactNumber?: string;
  readonly address?: string;
  readonly imageUrl?: string;
}

/** Public package detail DTO (`GET /api/v1/packages/{packageId}`). */
export interface PublicPackageDetailDto {
  readonly id: EntityIdString;
  readonly name: string;
  readonly shortDescription: string;
  readonly description: string;
  readonly images: readonly string[];
  readonly categoryId: EntityIdString;
  readonly category: string;
  readonly pricePerPerson: PendingSerializedMoney;
  readonly minimumGuestCount: number;
  readonly menuItems: readonly PackageMenuItemDto[];
  readonly additionalInformation?: string;
  readonly isFeatured: boolean;
  readonly availabilityStatus: PackageAvailabilityStatus;
  readonly managerBusinessInfo: PublicManagerBusinessInfo | null;
}

export function toPublicCategoryDto(
  category: StoredCategoryDocument,
): PublicCategoryDto {
  return {
    id: category._id.toHexString(),
    name: category.name,
    ...(category.description !== undefined
      ? { description: category.description }
      : {}),
    ...(category.imageOrIcon !== undefined
      ? { imageOrIcon: category.imageOrIcon }
      : {}),
  };
}

function toPublicMenuItemDto(item: PackageMenuItemDocument): PackageMenuItemDto {
  return {
    menuItemId: item.menuItemId.toHexString(),
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
    foodCategory: item.foodCategory,
    ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
    ...(item.price !== undefined ? { price: item.price.toString() } : {}),
  };
}

/**
 * Decimal-compatible string representation of Decimal128.
 * docs/07-api-documentation.md 3.2 permits string or numeric decimal-compatible
 * amounts while exact JSON money serialization remains PENDING (SRS 8.9).
 */
function serializePrice(pkg: StoredPackageDocument): PendingSerializedMoney {
  return pkg.pricePerPerson.toString();
}

export function toPublicPackageCardDto(
  pkg: StoredPackageDocument,
  categoryName: string,
): PublicPackageCardDto {
  return {
    id: pkg._id.toHexString(),
    name: pkg.name,
    shortDescription: pkg.shortDescription,
    categoryId: pkg.categoryId.toHexString(),
    category: categoryName,
    pricePerPerson: serializePrice(pkg),
    minimumGuestCount: pkg.minimumGuestCount.valueOf(),
    image: pkg.images[0] ?? null,
    availabilityStatus: resolvePackageAvailability(pkg),
  };
}

export function toPublicPackageDetailDto(
  pkg: StoredPackageDocument,
  categoryName: string,
  manager: StoredUserDocument | null,
): PublicPackageDetailDto {
  const business = manager?.businessProfile;
  const managerName = manager
    ? normalizeCaterManagerBusinessName(manager.name)
    : undefined;
  const businessName = business?.businessName !== undefined
    ? normalizeCaterManagerBusinessName(business.businessName)
    : undefined;

  return {
    id: pkg._id.toHexString(),
    name: pkg.name,
    shortDescription: pkg.shortDescription,
    description: pkg.description,
    images: pkg.images,
    categoryId: pkg.categoryId.toHexString(),
    category: categoryName,
    pricePerPerson: serializePrice(pkg),
    minimumGuestCount: pkg.minimumGuestCount.valueOf(),
    menuItems: pkg.menuItems.map(toPublicMenuItemDto),
    ...(pkg.additionalInformation !== undefined
      ? { additionalInformation: pkg.additionalInformation }
      : {}),
    isFeatured: pkg.isFeatured === true,
    availabilityStatus: resolvePackageAvailability(pkg),
    managerBusinessInfo: manager
      ? {
          managerName: managerName!,
          ...(businessName !== undefined
            ? { businessName }
            : {}),
          ...(business?.description !== undefined
            ? { description: business.description }
            : {}),
          ...(business?.contactNumber !== undefined
            ? { contactNumber: business.contactNumber }
            : {}),
          ...(business?.address !== undefined
            ? { address: business.address }
            : {}),
          ...(business?.imageUrl !== undefined
            ? { imageUrl: business.imageUrl }
            : {}),
        }
      : null,
  };
}
