import type { MongoFilter } from "../../data/mongo-types.js";
import { ApiError } from "../../utils/api-error.js";
import {
  DEFAULT_PACKAGE_AVAILABILITY_STATUS,
  DEFAULT_PACKAGE_VISIBILITY,
  type PackageAvailabilityStatus,
  type PackageDocument,
  type PackageVisibility,
} from "./package.types.js";

type PackageAvailabilitySource = Pick<PackageDocument, "availabilityStatus">;
type PackageVisibilitySource = Pick<PackageDocument, "visibility">;
type PackagePolicySource = PackageAvailabilitySource & PackageVisibilitySource;

/** Legacy packages without the field keep the safe default Available state. */
export function resolvePackageAvailability(
  pkg: PackageAvailabilitySource,
): PackageAvailabilityStatus {
  return pkg.availabilityStatus ?? DEFAULT_PACKAGE_AVAILABILITY_STATUS;
}

/** Legacy packages without the field keep the safe default Visible state. */
export function resolvePackageVisibility(
  pkg: PackageVisibilitySource,
): PackageVisibility {
  return pkg.visibility ?? DEFAULT_PACKAGE_VISIBILITY;
}

export function isPackagePubliclyVisible(pkg: PackageVisibilitySource): boolean {
  return resolvePackageVisibility(pkg) === "Visible";
}

/** A package can accept new bookings only when visible and Available. */
export function isPackageBookable(pkg: PackagePolicySource): boolean {
  return (
    isPackagePubliclyVisible(pkg) &&
    resolvePackageAvailability(pkg) === "Available"
  );
}

/**
 * Adds public catalog restrictions to a Mongo filter:
 * hide only Admin-hidden packages. Manager availability controls new booking
 * acceptance and does not remove a Visible package from public discovery.
 * Legacy documents with a missing or null visibility remain eligible via the
 * safe Visible default.
 */
export function buildPublicPackageCatalogFilter(
  filter: MongoFilter<PackageDocument> = {},
): MongoFilter<PackageDocument> {
  const conditions: MongoFilter<PackageDocument>[] = [];

  if (Object.keys(filter).length > 0) {
    conditions.push(filter);
  }

  conditions.push({
    $or: [
      { visibility: "Visible" },
      { visibility: null },
    ],
  });

  return conditions.length === 1 ? conditions[0]! : { $and: conditions };
}

/**
 * Adds the canonical public-discovery and booking-eligibility restrictions:
 * Admin-hidden packages are excluded and only Manager-Available packages remain.
 * Legacy documents with missing or null fields keep their safe Visible/Available
 * defaults, matching isPackageBookable().
 */
export function buildPublicBookablePackageFilter(
  filter: MongoFilter<PackageDocument> = {},
): MongoFilter<PackageDocument> {
  const publicFilter = buildPublicPackageCatalogFilter(filter);
  const availabilityFilter: MongoFilter<PackageDocument> = {
    $or: [
      { availabilityStatus: "Available" },
      { availabilityStatus: null },
    ],
  };

  return { $and: [publicFilter, availabilityFilter] };
}

/**
 * Validates that a package can accept a new Customer booking.
 * Hidden packages are reported as not found so their existence is not exposed.
 */
export function assertPackageBookable(pkg: PackagePolicySource): void {
  if (!isPackagePubliclyVisible(pkg)) {
    throw new ApiError(
      404,
      "NOT_FOUND",
      "The selected package does not exist.",
    );
  }

  if (!isPackageBookable(pkg)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "This package is not currently available for new booking requests.",
    );
  }
}
