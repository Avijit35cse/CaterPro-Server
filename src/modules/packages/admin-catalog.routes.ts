import { Router } from "express";
import type { MongoFilter } from "../../data/mongo-types.js";
import { getEnvironment } from "../../config/env.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess, sendNoContent } from "../../utils/http.js";
import { countBookingsByPackageId } from "../bookings/booking.repository.js";
import { toCategoryDto, toPackageDto } from "../shared/dto.js";
import {
  assertAllowedQueryKeys,
  buildPaginationMeta,
  escapeRegex,
  parseObjectIdParam,
  parsePaginationQuery,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import { findUserById } from "../users/user.repository.js";
import {
  assertCategoryDeletable,
  assertPackageDeletable,
  parseCategoryCreateInput,
  parseCategoryImageUploadInput,
  parseCategoryUpdateInput,
} from "./admin-catalog-rules.js";
import {
  countCategories,
  createCategory,
  deleteCategoryById,
  findCategoryById,
  listCategories,
  updateCategoryById,
} from "./category.repository.js";
import type { CategoryDocument, CategoryInsertDocument } from "./category.types.js";
import {
  buildPackageQueryFilter,
  parsePackageFields,
} from "./package-input.js";
import {
  countPackages,
  countPackagesByCategoryId,
  deletePackageById,
  findPackageById,
  listPackages,
  updatePackageById,
} from "./package.repository.js";

export const adminCategoriesRouter = Router();
export const adminPackagesRouter = Router();

adminCategoriesRouter.get(
  "/categories",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(req.query, ["search", "page", "limit"], details);
      const pagination = parsePaginationQuery(req.query, details);
      const search = parseString(req.query.search, "search", { maxLength: 160 }, details);
      throwIfInvalid(details);

      const filter: MongoFilter<CategoryDocument> = search
        ? { name: { $regex: `^${escapeRegex(search)}`, $options: "i" } }
        : {};
      const [categories, total] = await Promise.all([
        listCategories({ filter, pagination: pagination!.options }),
        countCategories(filter),
      ]);

      sendSuccess(res, categories.map(toCategoryDto), {
        meta: {
          pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

adminCategoriesRouter.post(
  "/categories/upload-image",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const input = parseCategoryImageUploadInput(req.body);
      const { imgbbApiKey } = getEnvironment();
      if (!imgbbApiKey) {
        throw new ApiError(
          503,
          "UPSTREAM_ERROR",
          "Image upload is not configured. Add IMGBB_API_KEY to the Server environment.",
        );
      }

      const form = new FormData();
      form.append("image", input.base64);

      const response = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(imgbbApiKey)}`,
        {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(20_000),
        },
      ).catch(() => {
        throw new ApiError(
          502,
          "UPSTREAM_ERROR",
          "ImgBB could not be reached. Please try again.",
        );
      });

      const payload: unknown = await response.json().catch(() => null);
      const record =
        typeof payload === "object" && payload !== null
          ? (payload as { success?: unknown; data?: unknown })
          : null;
      const data =
        record && typeof record.data === "object" && record.data !== null
          ? (record.data as { url?: unknown })
          : null;
      const url =
        data && typeof data.url === "string" && data.url.startsWith("https://")
          ? data.url
          : null;

      if (!response.ok || record?.success !== true || !url || url.length > 1000) {
        throw new ApiError(
          502,
          "UPSTREAM_ERROR",
          "ImgBB rejected the image upload. Please try a different image.",
        );
      }

      sendSuccess(res, { url });
    } catch (error) {
      next(error);
    }
  },
);

adminCategoriesRouter.post(
  "/categories",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const input = parseCategoryCreateInput(req.body);

      const now = new Date();
      const category = await createCategory({
        ...input,
        createdAt: now,
        updatedAt: now,
      } as CategoryInsertDocument);

      sendSuccess(
        res,
        toCategoryDto(category),
        { status: 201, location: `/api/v1/admin/categories/${category._id.toHexString()}` },
      );
    } catch (error) {
      next(error);
    }
  },
);

adminCategoriesRouter.patch(
  "/categories/:categoryId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const categoryId = parseObjectIdParam(req.params.categoryId, "categoryId");
      const update = parseCategoryUpdateInput(req.body);

      const updated = await updateCategoryById(categoryId, update, new Date());
      if (!updated) {
        throw new ApiError(404, "NOT_FOUND", "Category not found.");
      }
      sendSuccess(res, toCategoryDto(updated));
    } catch (error) {
      next(error);
    }
  },
);

adminCategoriesRouter.delete(
  "/categories/:categoryId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const categoryId = parseObjectIdParam(req.params.categoryId, "categoryId");
      const category = await findCategoryById(categoryId);
      if (!category) {
        throw new ApiError(404, "NOT_FOUND", "Category not found.");
      }
      assertCategoryDeletable(await countPackagesByCategoryId(category._id));
      const deleted = await deleteCategoryById(category._id);
      if (!deleted) {
        throw new ApiError(404, "NOT_FOUND", "Category not found.");
      }
      sendNoContent(res);
    } catch (error) {
      next(error);
    }
  },
);

adminPackagesRouter.get(
  "/packages",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const query = buildPackageQueryFilter(
        req.query as Record<string, unknown>,
        ["search", "categoryId", "managerId", "minPrice", "maxPrice", "page", "limit"],
        req.query,
      );
      const [packages, total] = await Promise.all([
        listPackages({ filter: query.filter, pagination: query.pagination.options }),
        countPackages(query.filter),
      ]);

      sendSuccess(res, packages.map(toPackageDto), {
        meta: {
          pagination: buildPaginationMeta(query.pagination.page, query.pagination.limit, total),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

adminPackagesRouter.get(
  "/packages/:packageId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const packageId = parseObjectIdParam(req.params.packageId, "packageId");
      const pkg = await findPackageById(packageId);
      if (!pkg) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      const [manager, category] = await Promise.all([
        findUserById(pkg.managerId),
        findCategoryById(pkg.categoryId),
      ]);
      sendSuccess(res, {
        ...toPackageDto(pkg),
        ...(manager
          ? { manager: { id: manager._id.toHexString(), name: manager.name, email: manager.email } }
          : {}),
        ...(category ? { category: toCategoryDto(category) } : {}),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminPackagesRouter.patch(
  "/packages/:packageId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const packageId = parseObjectIdParam(req.params.packageId, "packageId");
      const existingPackage = await findPackageById(packageId);
      if (!existingPackage) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      const fields = parsePackageFields(req.body, {
        partial: true,
        allowFeatured: true,
        allowVisibility: true,
        existingMenuItems: existingPackage.menuItems,
      });
      if (Object.keys(fields).length === 0) {
        throw new ApiError(422, "VALIDATION_ERROR", "At least one permitted field is required.");
      }
      if (fields.categoryId) {
        const category = await findCategoryById(fields.categoryId);
        if (!category) {
          throw new ApiError(404, "NOT_FOUND", "The selected category does not exist.");
        }
      }
      const updated = await updatePackageById(packageId, fields, new Date());
      if (!updated) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      sendSuccess(res, {
        packageId: updated._id.toHexString(),
        updatedFields: Object.keys(fields),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminPackagesRouter.delete(
  "/packages/:packageId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const packageId = parseObjectIdParam(req.params.packageId, "packageId");
      const pkg = await findPackageById(packageId);
      if (!pkg) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      assertPackageDeletable(await countBookingsByPackageId(pkg._id));
      const deleted = await deletePackageById(pkg._id);
      if (!deleted) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      sendNoContent(res);
    } catch (error) {
      next(error);
    }
  },
);
