import { Router } from "express";
import type { MongoFilter } from "../../data/mongo-types.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess, sendNoContent } from "../../utils/http.js";
import { countBookingsByPackageId } from "../bookings/booking.repository.js";
import { toCategoryDto, toPackageDto } from "../shared/dto.js";
import {
  assertAllowedBodyKeys,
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
  "/categories",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      const body = assertAllowedBodyKeys(
        req.body,
        ["name", "description", "imageOrIcon"],
        details,
      );
      const name = parseString(body.name, "name", { required: true, maxLength: 160 }, details);
      const description = parseString(body.description, "description", { maxLength: 2000 }, details);
      const imageOrIcon = parseString(body.imageOrIcon, "imageOrIcon", { maxLength: 1000 }, details);
      throwIfInvalid(details);

      const now = new Date();
      const category = await createCategory({
        name: name!,
        ...(description !== undefined ? { description } : {}),
        ...(imageOrIcon !== undefined ? { imageOrIcon } : {}),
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
      const details: ApiErrorDetail[] = [];
      const body = assertAllowedBodyKeys(
        req.body,
        ["name", "description", "imageOrIcon"],
        details,
      );
      const name = parseString(body.name, "name", { maxLength: 160 }, details);
      const description = parseString(body.description, "description", { maxLength: 2000 }, details);
      const imageOrIcon = parseString(body.imageOrIcon, "imageOrIcon", { maxLength: 1000 }, details);
      throwIfInvalid(details);

      const update = {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(imageOrIcon !== undefined ? { imageOrIcon } : {}),
      };
      if (Object.keys(update).length === 0) {
        throw new ApiError(422, "VALIDATION_ERROR", "At least one permitted field is required.");
      }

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
      const linked = await countPackagesByCategoryId(category._id);
      if (linked > 0) {
        throw new ApiError(
          409,
          "CONFLICT",
          "This category is referenced by packages and cannot be deleted.",
        );
      }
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
      const fields = parsePackageFields(req.body, { partial: true, allowFeatured: true });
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
      const linked = await countBookingsByPackageId(pkg._id);
      if (linked > 0) {
        throw new ApiError(
          409,
          "CONFLICT",
          "This package has historical bookings and cannot be removed without preserving history.",
        );
      }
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
