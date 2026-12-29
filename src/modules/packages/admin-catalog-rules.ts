import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";

const CATEGORY_BODY_KEYS = ["name", "description", "imageOrIcon"] as const;

export const CATEGORY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const CATEGORY_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;

type CategoryImageMimeType = (typeof CATEGORY_IMAGE_MIME_TYPES)[number];

export interface ParsedCategoryImageUpload {
  readonly mimeType: CategoryImageMimeType;
  readonly base64: string;
  readonly byteLength: number;
}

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

function parseOptionalCategoryUpdateString(
  raw: unknown,
  field: string,
  maxLength: number,
  details: ApiErrorDetail[],
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    details.push({ field, message: "Must be a string." });
    return undefined;
  }

  const value = raw.trim();
  if (value.length > maxLength) {
    details.push({
      field,
      message: `Must be between 1 and ${maxLength} characters.`,
    });
    return undefined;
  }
  return value;
}

/** Validates Admin partial category updates and requires at least one field. */
export function parseCategoryUpdateInput(body: unknown): ParsedCategoryUpdateInput {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, CATEGORY_BODY_KEYS, details);
  const name =
    raw.name === undefined
      ? undefined
      : parseString(raw.name, "name", { required: true, maxLength: 160 }, details);
  const description = parseOptionalCategoryUpdateString(
    raw.description,
    "description",
    2000,
    details,
  );
  const imageOrIcon = parseOptionalCategoryUpdateString(
    raw.imageOrIcon,
    "imageOrIcon",
    1000,
    details,
  );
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

function failCategoryImageValidation(details: ApiErrorDetail[]): never {
  throwIfInvalid(details);
  throw new ApiError(422, "VALIDATION_ERROR", "One or more fields are invalid.", details);
}

/** Validates a base64 image data URL for Admin category image upload. */
export function parseCategoryImageUploadInput(body: unknown): ParsedCategoryImageUpload {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, ["image"], details);
  const image = raw.image;

  if (typeof image !== "string") {
    details.push({
      field: "image",
      message:
        image === undefined || image === null || image === ""
          ? "This field is required."
          : "Must be a base64 image data URL.",
    });
    failCategoryImageValidation(details);
  }

  const value = image.trim();
  if (value.length === 0) {
    details.push({ field: "image", message: "This field is required." });
    failCategoryImageValidation(details);
  }

  const prefixMatch = /^data:([a-z0-9.+/-]+);base64,/i.exec(value);
  if (!prefixMatch) {
    details.push({
      field: "image",
      message: "Must be a base64 image data URL.",
    });
    failCategoryImageValidation(details);
  }

  const mimeType = prefixMatch[1]!.toLowerCase();
  if (!(CATEGORY_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) {
    details.push({
      field: "image",
      message: "Unsupported image type. Use JPEG, PNG, WebP, or GIF.",
    });
    failCategoryImageValidation(details);
  }

  const base64 = value.slice(prefixMatch[0].length).replace(/\s+/g, "");
  if (
    base64.length === 0 ||
    base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
  ) {
    details.push({
      field: "image",
      message: "Invalid base64 image data.",
    });
    failCategoryImageValidation(details);
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0) {
    details.push({ field: "image", message: "The image file is empty." });
    failCategoryImageValidation(details);
  }
  if (bytes.length > CATEGORY_IMAGE_MAX_BYTES) {
    details.push({
      field: "image",
      message: "Image must be 5 MB or smaller.",
    });
    failCategoryImageValidation(details);
  }

  const typedMimeType = mimeType as CategoryImageMimeType;
  if (!hasExpectedImageSignature(typedMimeType, bytes)) {
    details.push({
      field: "image",
      message: "File content does not match the declared image type.",
    });
    failCategoryImageValidation(details);
  }

  throwIfInvalid(details);
  return { mimeType: typedMimeType, base64, byteLength: bytes.length };
}

function hasExpectedImageSignature(
  mimeType: CategoryImageMimeType,
  bytes: Buffer,
): boolean {
  switch (mimeType) {
    case "image/jpeg":
      return (
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      );
    case "image/png":
      return (
        bytes.length >= 8 &&
        bytes.subarray(0, 8).equals(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        )
      );
    case "image/gif": {
      const header = bytes.subarray(0, 6).toString("ascii");
      return header === "GIF87a" || header === "GIF89a";
    }
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
  }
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
