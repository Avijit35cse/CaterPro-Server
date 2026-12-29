import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { calculatePaginationMeta } from "../../data/pagination.js";
import type { MongoFilter, MongoSort } from "../../data/mongo-types.js";
import { ApiError } from "../../utils/api-error.js";
import {
  countCategories,
  findCategoryById,
  listCategories,
} from "./category.repository.js";
import type { CategoryDocument } from "./category.types.js";
import {
  countPackages,
  findPackageById,
  listPackages,
} from "./package.repository.js";
import type { PackageDocument, StoredPackageDocument } from "./package.types.js";
import { findUserById } from "../users/user.repository.js";
import {
  toPublicCategoryDto,
  toPublicPackageCardDto,
  toPublicPackageDetailDto,
  type PublicPackageCardDto,
} from "./catalog.dto.js";
import {
  parseCategoryQuery,
  parseFeaturedQuery,
  parsePackageListQuery,
  validatePackageIdParam,
  type ValidatedPagination,
} from "./catalog.validation.js";
import {
  buildPublicPackageCatalogFilter,
  isPackagePubliclyVisible,
} from "./package-policy.js";

export const categoryRouter = Router();
export const packageRouter = Router();

const CARD_PROJECTION = {
  name: 1,
  shortDescription: 1,
  categoryId: 1,
  pricePerPerson: 1,
  minimumGuestCount: 1,
  images: 1,
} as const;

const CATEGORY_NAME_PROJECTION = { name: 1 } as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Uses the approved `categories_name` index for case-insensitive prefix search. */
function buildCategoryFilter(search?: string): MongoFilter<CategoryDocument> {
  if (!search) return {};

  return { name: { $regex: `^${escapeRegex(search)}`, $options: "i" } };
}

/**
 * Converts a user text query into quoted `$text` terms so all terms must match
 * (MongoDB's default unquoted text search uses OR semantics).
 */
function buildTextSearch(search: string): string | undefined {
  const tokens = search.match(/[\p{L}\p{N}]+/gu)?.slice(0, 10) ?? [];
  return tokens.length > 0 ? tokens.map((token) => `"${token}"`).join(" ") : undefined;
}

/** Uses the approved `packages_search_text` index. */
function buildPackageFilter(query: ReturnType<typeof parsePackageListQuery>): MongoFilter<PackageDocument> {
  const conditions: MongoFilter<PackageDocument>[] = [];

  if (query.search) {
    const textSearch = buildTextSearch(query.search);
    if (textSearch) {
      conditions.push({ $text: { $search: textSearch } });
    }
  }

  if (query.categoryId) {
    conditions.push({ categoryId: query.categoryId });
  }

  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    const priceCondition: { $gte?: typeof query.minPrice; $lte?: typeof query.maxPrice } = {};
    if (query.minPrice !== undefined) priceCondition.$gte = query.minPrice;
    if (query.maxPrice !== undefined) priceCondition.$lte = query.maxPrice;
    conditions.push({ pricePerPerson: priceCondition });
  }

  if (conditions.length === 0) return {};
  return conditions.length === 1 ? conditions[0]! : { $and: conditions };
}

function buildPackageSort(sort: ReturnType<typeof parsePackageListQuery>["sort"]): MongoSort {
  switch (sort) {
    case "priceAsc":
      return { pricePerPerson: 1, _id: 1 };
    case "priceDesc":
      return { pricePerPerson: -1, _id: 1 };
    case "createdAtDesc":
      return { createdAt: -1, _id: -1 };
  }
}

function paginationMetaOrError(pagination: ValidatedPagination, total: number) {
  const meta = calculatePaginationMeta(pagination.request, total);
  if (!meta.ok) {
    throw new ApiError(500, "INTERNAL_ERROR", "Unable to calculate pagination metadata.");
  }

  return { pagination: meta.value };
}

async function getCategoryNames(
  packages: readonly StoredPackageDocument[],
): Promise<Map<string, string>> {
  const categoryIds = Array.from(new Set(packages.map((pkg) => pkg.categoryId.toHexString())));
  if (categoryIds.length === 0) return new Map();

  const categories = await listCategories({
    filter: { _id: { $in: categoryIds.map((id) => new ObjectId(id)) } },
    projection: CATEGORY_NAME_PROJECTION,
    pagination: { skip: 0, limit: categoryIds.length },
  });

  return new Map(categories.map((category) => [category._id.toHexString(), category.name]));
}

function toCards(
  packages: readonly StoredPackageDocument[],
  categoryNames: Map<string, string>,
): PublicPackageCardDto[] {
  return packages.map((pkg) =>
    toPublicPackageCardDto(pkg, categoryNames.get(pkg.categoryId.toHexString()) ?? ""),
  );
}

/** GET /api/v1/categories - public categories for display and filtering. */
categoryRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = parseCategoryQuery(req);
    const filter = buildCategoryFilter(query.search);
    const [categories, total] = await Promise.all([
      listCategories({
        filter,
        projection: {
          name: 1,
          description: 1,
          imageOrIcon: 1,
        },
        sort: { name: 1, _id: 1 },
        pagination: query.pagination.options,
      }),
      countCategories(filter),
    ]);

    res.status(200).json({
      success: true,
      data: categories.map(toPublicCategoryDto),
      meta: paginationMetaOrError(query.pagination, total),
    });
  } catch (error) {
    next(error);
  }
});

/** GET /api/v1/packages - backend-driven search, filter, sort, and pagination. */
packageRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = parsePackageListQuery(req);
    const filter = buildPublicPackageCatalogFilter(buildPackageFilter(query));
    const [packages, total] = await Promise.all([
      listPackages({
        filter,
        projection: CARD_PROJECTION,
        sort: buildPackageSort(query.sort),
        pagination: query.pagination.options,
      }),
      countPackages(filter),
    ]);
    const categoryNames = await getCategoryNames(packages);

    res.status(200).json({
      success: true,
      data: toCards(packages, categoryNames),
      meta: paginationMetaOrError(query.pagination, total),
    });
  } catch (error) {
    next(error);
  }
});

/** GET /api/v1/packages/featured - home page featured package cards. */
packageRouter.get("/featured", async (req: Request, res: Response, next) => {
  try {
    const { limit } = parseFeaturedQuery(req);
    const packages = await listPackages({
      filter: buildPublicPackageCatalogFilter({ isFeatured: true }),
      projection: CARD_PROJECTION,
      sort: { createdAt: -1, _id: -1 },
      pagination: { skip: 0, limit },
    });
    const categoryNames = await getCategoryNames(packages);

    res.status(200).json({
      success: true,
      data: toCards(packages, categoryNames),
    });
  } catch (error) {
    next(error);
  }
});

/** GET /api/v1/packages/{packageId} - complete package and embedded menu details. */
packageRouter.get("/:packageId", async (req: Request, res: Response, next) => {
  try {
    const packageId = validatePackageIdParam(req.params.packageId);
    const pkg = await findPackageById(packageId);

    if (!pkg || !isPackagePubliclyVisible(pkg)) {
      throw new ApiError(404, "NOT_FOUND", "Package was not found.");
    }

    const [category, manager] = await Promise.all([
      findCategoryById(pkg.categoryId),
      findUserById(pkg.managerId),
    ]);

    res.status(200).json({
      success: true,
      data: toPublicPackageDetailDto(
        pkg,
        category?.name ?? "",
        manager,
      ),
    });
  } catch (error) {
    next(error);
  }
});
