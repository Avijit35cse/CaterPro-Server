import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";

const CATEGORY_BODY_KEYS = ["name", "description", "imageOrIcon"] as const;

export interface ParsedCategoryCreateInput {
  readonly name: string;
  readonly description?: string;
  readonly imageOrIcon?: string;
}

export interface ParsedCategoryUpdateInput {
  readonly name?: string;
  readonly description?: string;
  readonly imageOrIcon?: string;
}

/** Validates Admin category creation input (FR-ADM-006). */
export function parseCategoryCreateInput(body: unknown): ParsedCategoryCreateInput {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, CATEGORY_BODY_KEYS, details);
  const name = parseString(raw.name, "name", { required: true, maxLength: 160 }, details);
  const description = parseString(raw.description, "description", { maxLength: 2000 }, details);
  const imageOrIcon = parseString(raw.imageOrIcon, "imageOrIcon", { maxLength: 1000 }, details);
  throwIfInvalid(details);

  return {
    name: name!,
    ...(description !== undefined ? { description } : {}),
    ...(imageOrIcon !== undefined ? { imageOrIcon } : {}),
  };
}

/** Validates Admin partial category updates and requires at least one field. */
export function parseCategoryUpdateInput(body: unknown): ParsedCategoryUpdateInput {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, CATEGORY_BODY_KEYS, details);
  const name = parseString(raw.name, "name", { maxLength: 160 }, details);
  const description = parseString(raw.description, "description", { maxLength: 2000 }, details);
  const imageOrIcon = parseString(raw.imageOrIcon, "imageOrIcon", { maxLength: 1000 }, details);
  throwIfInvalid(details);

  const update: ParsedCategoryUpdateInput = {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(imageOrIcon !== undefined ? { imageOrIcon } : {}),
  };
  if (Object.keys(update).length === 0) {
    throw new ApiError(422, "VALIDATION_ERROR", "At least one permitted field is required.");
  }
  return update;
}

/** Referenced categories must not be cascade-deleted (NFR-REL-002). */
export function assertCategoryDeletable(linkedPackageCount: number): void {
  if (linkedPackageCount > 0) {
    throw new ApiError(
      409,
      "CONFLICT",
      "This category is referenced by packages and cannot be deleted.",
    );
  }
}

/** Packages with historical bookings must remain intact (NFR-REL-002). */
export function assertPackageDeletable(linkedBookingCount: number): void {
  if (linkedBookingCount > 0) {
    throw new ApiError(
      409,
      "CONFLICT",
      "This package has historical bookings and cannot be removed without preserving history.",
    );
  }
}
