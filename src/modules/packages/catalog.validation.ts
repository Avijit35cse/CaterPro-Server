import type { Request } from "express";
import { Decimal128, ObjectId } from "mongodb";
import {
  toMongoPaginationOptions,
  type MongoPaginationOptions,
  type PaginationRequest,
} from "../../data/pagination.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";

/**
 * Technical query-parameter defaults and upper bounds for the public catalog.
 * docs/07-api-documentation.md marks exact defaults/maxima as PENDING, so these
 * values are conservative technical safeguards rather than business policies.
 */
const DEFAULT_PAGE = 1;
const MAX_PAGE = 10_000;
const DEFAULT_PACKAGE_LIMIT = 12;
const MAX_PACKAGE_LIMIT = 50;
const DEFAULT_CATEGORY_LIMIT = 50;
const MAX_CATEGORY_LIMIT = 100;
const DEFAULT_FEATURED_LIMIT = 3;
const MAX_FEATURED_LIMIT = 12;
const MAX_SEARCH_LENGTH = 128;

const DECIMAL_PATTERN = /^\d{1,12}(?:\.\d{1,4})?$/;
const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

export const PACKAGE_SORT_VALUES = [
  "priceAsc",
  "priceDesc",
  "createdAtDesc",
] as const;

export type PackageSortValue = (typeof PACKAGE_SORT_VALUES)[number];

export interface ValidatedPagination {
  readonly request: PaginationRequest;
  readonly options: MongoPaginationOptions;
}

export interface ValidatedCategoryQuery {
  readonly search?: string;
  readonly pagination: ValidatedPagination;
}

export interface ValidatedPackageListQuery {
  readonly search?: string;
  readonly categoryId?: ObjectId;
  readonly minPrice?: Decimal128;
  readonly maxPrice?: Decimal128;
  readonly sort: PackageSortValue;
  readonly pagination: ValidatedPagination;
}

function throwIfInvalid(details: ApiErrorDetail[]): void {
  if (details.length > 0) {
    throw new ApiError(
      422,
      "VALIDATION_ERROR",
      "One or more query parameters are invalid.",
      details,
    );
  }
}

function assertAllowedQueryKeys(
  query: Request["query"],
  allowed: ReadonlySet<string>,
  details: ApiErrorDetail[],
): void {
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) {
      details.push({ field: key, message: "Unknown query parameter." });
    }
  }
}

function parseOptionalSearch(
  raw: unknown,
  details: ApiErrorDetail[],
): string | undefined {
  if (raw === undefined) return undefined;

  if (typeof raw !== "string") {
    details.push({ field: "search", message: "Must be a single text value." });
    return undefined;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;

  if (trimmed.length > MAX_SEARCH_LENGTH) {
    details.push({
      field: "search",
      message: `Must be at most ${MAX_SEARCH_LENGTH} characters.`,
    });
    return undefined;
  }

  return trimmed;
}

function parseOptionalDecimal(
  raw: unknown,
  field: string,
  details: ApiErrorDetail[],
): Decimal128 | undefined {
  if (raw === undefined) return undefined;

  if (typeof raw !== "string") {
    details.push({
      field,
      message: "Must be a single non-negative decimal value.",
    });
    return undefined;
  }

  const trimmed = raw.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    details.push({
      field,
      message: "Must be a non-negative decimal value with at most 4 decimal places.",
    });
    return undefined;
  }

  return Decimal128.fromString(trimmed);
}

function parseOptionalObjectId(
  raw: unknown,
  field: string,
  details: ApiErrorDetail[],
): ObjectId | undefined {
  if (raw === undefined) return undefined;

  if (typeof raw !== "string" || !OBJECT_ID_PATTERN.test(raw)) {
    details.push({
      field,
      message: "Must be a 24-character hexadecimal identifier.",
    });
    return undefined;
  }

  return new ObjectId(raw);
}

function parsePagination(
  rawPage: unknown,
  rawLimit: unknown,
  defaultLimit: number,
  maxLimit: number,
  details: ApiErrorDetail[],
): ValidatedPagination | null {
  let page = DEFAULT_PAGE;
  let limit = defaultLimit;

  if (rawPage !== undefined) {
    if (
      typeof rawPage !== "string" ||
      !/^\d+$/.test(rawPage.trim()) ||
      !Number.isSafeInteger(Number(rawPage.trim())) ||
      Number(rawPage.trim()) < 1 ||
      Number(rawPage.trim()) > MAX_PAGE
    ) {
      details.push({
        field: "page",
        message: `Must be an integer between 1 and ${MAX_PAGE}.`,
      });
    } else {
      page = Number(rawPage.trim());
    }
  }

  if (rawLimit !== undefined) {
    if (
      typeof rawLimit !== "string" ||
      !/^\d+$/.test(rawLimit.trim()) ||
      !Number.isSafeInteger(Number(rawLimit.trim())) ||
      Number(rawLimit.trim()) < 1 ||
      Number(rawLimit.trim()) > maxLimit
    ) {
      details.push({
        field: "limit",
        message: `Must be an integer between 1 and ${maxLimit}.`,
      });
    } else {
      limit = Number(rawLimit.trim());
    }
  }

  if (details.length > 0) return null;

  const request: PaginationRequest = { page, limit };
  const options = toMongoPaginationOptions(request);
  if (!options.ok) {
    details.push({ field: "page", message: options.message });
    return null;
  }

  return { request, options: options.value };
}

export function parseCategoryQuery(req: Request): ValidatedCategoryQuery {
  const details: ApiErrorDetail[] = [];
  assertAllowedQueryKeys(
    req.query,
    new Set(["search", "page", "limit"]),
    details,
  );

  const search = parseOptionalSearch(req.query.search, details);
  const pagination = parsePagination(
    req.query.page,
    req.query.limit,
    DEFAULT_CATEGORY_LIMIT,
    MAX_CATEGORY_LIMIT,
    details,
  );

  throwIfInvalid(details);
  return {
    ...(search !== undefined ? { search } : {}),
    pagination: pagination!,
  };
}

export function parsePackageListQuery(req: Request): ValidatedPackageListQuery {
  const details: ApiErrorDetail[] = [];
  assertAllowedQueryKeys(
    req.query,
    new Set([
      "search",
      "categoryId",
      "minPrice",
      "maxPrice",
      "sort",
      "page",
      "limit",
    ]),
    details,
  );

  const search = parseOptionalSearch(req.query.search, details);
  const categoryId = parseOptionalObjectId(req.query.categoryId, "categoryId", details);
  const minPrice = parseOptionalDecimal(req.query.minPrice, "minPrice", details);
  const maxPrice = parseOptionalDecimal(req.query.maxPrice, "maxPrice", details);

  let sort: PackageSortValue = "createdAtDesc";
  if (req.query.sort !== undefined) {
    if (
      typeof req.query.sort === "string" &&
      (PACKAGE_SORT_VALUES as readonly string[]).includes(req.query.sort)
    ) {
      sort = req.query.sort as PackageSortValue;
    } else {
      details.push({
        field: "sort",
        message: `Must be one of: ${PACKAGE_SORT_VALUES.join(", ")}.`,
      });
    }
  }

  const pagination = parsePagination(
    req.query.page,
    req.query.limit,
    DEFAULT_PACKAGE_LIMIT,
    MAX_PACKAGE_LIMIT,
    details,
  );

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
  return {
    ...(search !== undefined ? { search } : {}),
    ...(categoryId !== undefined ? { categoryId } : {}),
    ...(minPrice !== undefined ? { minPrice } : {}),
    ...(maxPrice !== undefined ? { maxPrice } : {}),
    sort,
    pagination: pagination!,
  };
}

export function parseFeaturedQuery(req: Request): { readonly limit: number } {
  const details: ApiErrorDetail[] = [];
  assertAllowedQueryKeys(req.query, new Set(["limit"]), details);

  let limit = DEFAULT_FEATURED_LIMIT;
  if (req.query.limit !== undefined) {
    if (
      typeof req.query.limit === "string" &&
      /^\d+$/.test(req.query.limit.trim()) &&
      Number(req.query.limit.trim()) >= 1 &&
      Number(req.query.limit.trim()) <= MAX_FEATURED_LIMIT
    ) {
      limit = Number(req.query.limit.trim());
    } else {
      details.push({
        field: "limit",
        message: `Must be an integer between 1 and ${MAX_FEATURED_LIMIT}.`,
      });
    }
  }

  throwIfInvalid(details);
  return { limit };
}

export function validatePackageIdParam(raw: unknown): ObjectId {
  if (typeof raw !== "string" || !OBJECT_ID_PATTERN.test(raw)) {
    throw new ApiError(400, "BAD_REQUEST", "Invalid package identifier.");
  }

  return new ObjectId(raw);
}
