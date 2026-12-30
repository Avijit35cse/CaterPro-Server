import { ObjectId } from "mongodb";
import type { ApiErrorDetail } from "../../types/api.js";
import {
  OBJECT_ID_PATTERN,
  assertAllowedBodyKeys,
  throwIfInvalid,
} from "../shared/validation.js";
import type { WishlistItemInsertDocument } from "./wishlist.types.js";

export interface ParsedWishlistInput {
  readonly packageId: ObjectId;
}

/** Validates the add-to-wishlist request body. */
export function parseWishlistItemInput(rawBody: unknown): ParsedWishlistInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, ["packageId"], details);
  const packageId = body.packageId;

  if (packageId === undefined || packageId === null || packageId === "") {
    details.push({ field: "packageId", message: "This field is required." });
  } else if (typeof packageId !== "string" || !OBJECT_ID_PATTERN.test(packageId)) {
    details.push({
      field: "packageId",
      message: "Must be a 24-character hexadecimal identifier.",
    });
  }

  throwIfInvalid(details);
  return { packageId: new ObjectId(packageId as string) };
}

/** Ownership filter used for every Customer wishlist operation. */
export function buildWishlistItemFilter(customerId: ObjectId, packageId?: ObjectId) {
  return packageId ? { customerId, packageId } : { customerId };
}

export function buildWishlistItemInsert(
  customerId: ObjectId,
  packageId: ObjectId,
  now: Date,
): WishlistItemInsertDocument {
  return {
    customerId,
    packageId,
    createdAt: now,
    updatedAt: now,
  };
}
