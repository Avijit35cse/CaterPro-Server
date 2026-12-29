import { Int32, ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import type { ApiErrorDetail } from "../../types/api.js";
import {
  assertAllowedBodyKeys,
  assertAllowedQueryKeys,
  parseDecimal,
  parseObjectIdParam,
  parseOptionalObjectId,
  parsePaginationQuery,
  parsePositiveInteger,
  parseString,
  throwIfInvalid,
  type ValidatedPagination,
} from "../shared/validation.js";
import {
  PACKAGE_AVAILABILITY_STATUSES,
  PACKAGE_VISIBILITY_VALUES,
  type PackageAvailabilityStatus,
  type PackageDocument,
  type PackageMenuItemDocument,
  type PackageVisibility,
} from "./package.types.js";

export interface ValidatedPackageFields {
  readonly categoryId?: ObjectId;
  readonly name?: string;
  readonly shortDescription?: string;
  readonly description?: string;
  readonly images?: readonly string[];
  readonly pricePerPerson?: Exclude<ReturnType<typeof parseDecimal>, undefined>;
  readonly minimumGuestCount?: Int32;
  readonly menuItems?: readonly PackageMenuItemDocument[];
  readonly additionalInformation?: string;
  readonly isFeatured?: boolean;
  readonly availabilityStatus?: PackageAvailabilityStatus;
  readonly visibility?: PackageVisibility;
}

const PACKAGE_BODY_FIELDS = [
  "categoryId",
  "name",
  "shortDescription",
  "description",
  "images",
  "pricePerPerson",
  "minimumGuestCount",
  "menuItems",
  "additionalInformation",
  "isFeatured",
] as const;

function hasAsciiControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseHttpUrl(
  raw: unknown,
  field: string,
  options: { readonly required?: boolean; readonly maxLength?: number },
  details: ApiErrorDetail[],
): string | undefined {
  const normalizedRaw = typeof raw === "string" ? raw.trim() : raw;
  const value = parseString(normalizedRaw, field, options, details);
  if (value === undefined) return undefined;

  if (
    hasAsciiControlCharacters(value) ||
    !/^https?:\/\//i.test(value)
  ) {
    details.push({ field, message: "Must be a valid HTTP or HTTPS URL." });
    return undefined;
  }

  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname
    ) {
      throw new Error("Unsupported URL.");
    }
    return parsed.href;
  } catch {
    details.push({ field, message: "Must be a valid HTTP or HTTPS URL." });
    return undefined;
  }
}

function parseImageList(raw: unknown, field: string, details: ApiErrorDetail[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 12) {
    details.push({ field, message: "Must be an array of 1 to 12 image URLs." });
    return undefined;
  }
  const urls: string[] = [];
  for (const [index, item] of raw.entries()) {
    const value = parseHttpUrl(
      item,
      `${field}[${index}]`,
      { required: true, maxLength: 1000 },
      details,
    );
    if (value) urls.push(value);
  }
  return urls;
}

function parseMenuItems(
  raw: unknown,
  details: ApiErrorDetail[],
  existingMenuItems?: readonly PackageMenuItemDocument[],
): PackageMenuItemDocument[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
    details.push({ field: "menuItems", message: "Must be an array of 1 to 100 items." });
    return undefined;
  }

  const existingMenuItemById = existingMenuItems
    ? new Map(existingMenuItems.map((item) => [item.menuItemId.toHexString(), item]))
    : undefined;
  const seenMenuItemIds = new Set<string>();
  const items: PackageMenuItemDocument[] = [];
  for (const [index, entry] of raw.entries()) {
    const prefix = `menuItems[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      details.push({ field: prefix, message: "Must be an object." });
      continue;
    }
    const item = entry as Record<string, unknown>;
    const allowed = new Set(["name", "description", "foodCategory", "imageUrl", "price", "menuItemId"]);
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) {
        details.push({ field: `${prefix}.${key}`, message: "Unknown menu item field." });
      }
    }
    const name = parseString(item.name, `${prefix}.name`, { required: true, maxLength: 200 }, details);
    const foodCategory = parseString(
      item.foodCategory,
      `${prefix}.foodCategory`,
      { required: true, maxLength: 120 },
      details,
    );
    const description = parseString(
      item.description,
      `${prefix}.description`,
      { required: true, maxLength: 1000 },
      details,
    );
    const imageUrl = parseHttpUrl(
      item.imageUrl,
      `${prefix}.imageUrl`,
      { maxLength: 1000 },
      details,
    );

    const hasSuppliedMenuItemId = item.menuItemId !== undefined;
    const suppliedMenuItemId = hasSuppliedMenuItemId
      ? parseOptionalObjectId(item.menuItemId, `${prefix}.menuItemId`, details)
      : undefined;
    if (hasSuppliedMenuItemId && !suppliedMenuItemId) {
      continue;
    }
    const menuItemId = suppliedMenuItemId ?? new ObjectId();
    const menuItemIdHex = menuItemId.toHexString();
    if (seenMenuItemIds.has(menuItemIdHex)) {
      details.push({
        field: `${prefix}.menuItemId`,
        message: "Must be unique within the submitted menu items.",
      });
      continue;
    }
    seenMenuItemIds.add(menuItemIdHex);
    if (
      suppliedMenuItemId &&
      existingMenuItemById &&
      !existingMenuItemById.has(menuItemIdHex)
    ) {
      details.push({
        field: `${prefix}.menuItemId`,
        message: "Must reference an existing menu item on this package. Omit menuItemId to add a new item.",
      });
      continue;
    }

    const existingItem = suppliedMenuItemId
      ? existingMenuItemById?.get(menuItemIdHex)
      : undefined;
    let price = existingItem?.price;
    if (item.price !== undefined) {
      if (typeof item.price === "string" && item.price.trim() === "") {
        price = undefined;
      } else {
        price = parseDecimal(item.price, `${prefix}.price`, {}, details);
      }
    }

    if (name && foodCategory && description) {
      items.push({
        menuItemId,
        name,
        description,
        foodCategory,
        ...(imageUrl !== undefined ? { imageUrl } : {}),
        ...(price !== undefined ? { price } : {}),
      });
    }
  }
  return items;
}

/** Rejects privileged fields and validates package payload for create or partial update. */
export function parsePackageFields(
  body: unknown,
  options: {
    readonly partial: boolean;
    readonly allowFeatured: boolean;
    readonly allowAvailability?: boolean;
    readonly allowVisibility?: boolean;
    readonly existingMenuItems?: readonly PackageMenuItemDocument[];
  },
): ValidatedPackageFields {
  const allowed: string[] = PACKAGE_BODY_FIELDS.filter(
    (field) => field !== "isFeatured" || options.allowFeatured,
  );
  if (options.allowAvailability) allowed.push("availabilityStatus");
  if (options.allowVisibility) allowed.push("visibility");
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, allowed, details);

  const require = (field: string): boolean => !options.partial || raw[field] !== undefined;
  const categoryId =
    raw.categoryId === undefined
      ? undefined
      : parseObjectIdParam(raw.categoryId, "categoryId");
  if (require("categoryId") && !categoryId) {
    details.push({ field: "categoryId", message: "This field is required." });
  }

  const name = parseString(raw.name, "name", { required: require("name"), maxLength: 200 }, details);
  const shortDescription = parseString(
    raw.shortDescription,
    "shortDescription",
    { required: require("shortDescription"), maxLength: 500 },
    details,
  );
  const description = parseString(
    raw.description,
    "description",
    { required: require("description"), maxLength: 5000 },
    details,
  );
  const images = parseImageList(raw.images, "images", details);
  if (require("images") && raw.images === undefined) {
    details.push({ field: "images", message: "This field is required." });
  }

  const pricePerPerson = parseDecimal(
    raw.pricePerPerson,
    "pricePerPerson",
    { required: require("pricePerPerson") },
    details,
  );
  const guestCount = parsePositiveInteger(
    raw.minimumGuestCount,
    "minimumGuestCount",
    { required: require("minimumGuestCount"), max: 100_000 },
    details,
  );
  const menuItems = parseMenuItems(raw.menuItems, details, options.existingMenuItems);
  if (require("menuItems") && raw.menuItems === undefined) {
    details.push({ field: "menuItems", message: "This field is required." });
  }
  let additionalInformation: string | undefined;
  if (raw.additionalInformation !== undefined) {
    if (
      options.partial &&
      typeof raw.additionalInformation === "string" &&
      raw.additionalInformation.trim() === ""
    ) {
      additionalInformation = "";
    } else {
      additionalInformation = parseString(
        raw.additionalInformation,
        "additionalInformation",
        { maxLength: 5000 },
        details,
      );
    }
  }
  let isFeatured: boolean | undefined;
  if (options.allowFeatured && raw.isFeatured !== undefined) {
    if (typeof raw.isFeatured !== "boolean") {
      details.push({ field: "isFeatured", message: "Must be true or false." });
    } else {
      isFeatured = raw.isFeatured;
    }
  }

  let availabilityStatus: PackageAvailabilityStatus | undefined;
  if (options.allowAvailability && raw.availabilityStatus !== undefined) {
    if (
      typeof raw.availabilityStatus === "string" &&
      (PACKAGE_AVAILABILITY_STATUSES as readonly string[]).includes(
        raw.availabilityStatus,
      )
    ) {
      availabilityStatus =
        raw.availabilityStatus as PackageAvailabilityStatus;
    } else {
      details.push({
        field: "availabilityStatus",
        message: `Must be one of: ${PACKAGE_AVAILABILITY_STATUSES.join(", ")}.`,
      });
    }
  }

  let visibility: PackageVisibility | undefined;
  if (options.allowVisibility && raw.visibility !== undefined) {
    if (
      typeof raw.visibility === "string" &&
      (PACKAGE_VISIBILITY_VALUES as readonly string[]).includes(raw.visibility)
    ) {
      visibility = raw.visibility as PackageVisibility;
    } else {
      details.push({
        field: "visibility",
        message: `Must be one of: ${PACKAGE_VISIBILITY_VALUES.join(", ")}.`,
      });
    }
  }

  throwIfInvalid(details);

  return {
    ...(categoryId ? { categoryId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(shortDescription !== undefined ? { shortDescription } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(images !== undefined ? { images } : {}),
    ...(pricePerPerson !== undefined ? { pricePerPerson } : {}),
    ...(guestCount !== undefined ? { minimumGuestCount: new Int32(guestCount) } : {}),
    ...(menuItems !== undefined ? { menuItems } : {}),
    ...(additionalInformation !== undefined ? { additionalInformation } : {}),
    ...(isFeatured !== undefined ? { isFeatured } : {}),
    ...(availabilityStatus !== undefined ? { availabilityStatus } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
  };
}

export interface PackageListFilterInput {
  readonly search?: unknown;
  readonly categoryId?: unknown;
  readonly minPrice?: unknown;
  readonly maxPrice?: unknown;
  readonly managerId?: unknown;
}

export function buildPackageQueryFilter(
  input: PackageListFilterInput,
  allowedQueryKeys: readonly string[],
  query: unknown,
): { readonly filter: MongoFilter<PackageDocument>; readonly pagination: ValidatedPagination } {
  const details: ApiErrorDetail[] = [];
  assertAllowedQueryKeys(query, allowedQueryKeys, details);
  const pagination = parsePaginationQuery(query, details);
  const search = parseString(input.search, "search", { maxLength: 160 }, details);
  const categoryId =
    input.categoryId !== undefined ? parseObjectIdParam(input.categoryId, "categoryId") : undefined;
  const managerId =
    input.managerId !== undefined ? parseObjectIdParam(input.managerId, "managerId") : undefined;
  const minPrice = parseDecimal(input.minPrice, "minPrice", { allowZero: true }, details);
  const maxPrice = parseDecimal(input.maxPrice, "maxPrice", { allowZero: true }, details);
  if (
    minPrice !== undefined &&
    maxPrice !== undefined &&
    Number(minPrice.toString()) > Number(maxPrice.toString())
  ) {
    details.push({
      field: "maxPrice",
      message: "Must be greater than or equal to minPrice.",
    });
  }
  throwIfInvalid(details);

  const conditions: MongoFilter<PackageDocument>[] = [];
  if (search) {
    const tokens = search.match(/[\p{L}\p{N}]+/gu)?.slice(0, 10) ?? [];
    if (tokens.length > 0) {
      conditions.push({ $text: { $search: tokens.map((token) => `"${token}"`).join(" ") } });
    }
  }
  if (categoryId) conditions.push({ categoryId });
  if (managerId) conditions.push({ managerId });
  if (minPrice || maxPrice) {
    conditions.push({
      pricePerPerson: {
        ...(minPrice ? { $gte: minPrice } : {}),
        ...(maxPrice ? { $lte: maxPrice } : {}),
      },
    });
  }

  const filter: MongoFilter<PackageDocument> =
    conditions.length === 0
      ? {}
      : conditions.length === 1
        ? conditions[0]!
        : { $and: conditions };

  return { filter, pagination: pagination! };
}
