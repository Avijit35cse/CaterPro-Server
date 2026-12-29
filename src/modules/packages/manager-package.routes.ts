import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess, sendNoContent } from "../../utils/http.js";
import { countBookingsByPackageId } from "../bookings/booking.repository.js";
import { toPackageDto } from "../shared/dto.js";
import {
  buildPaginationMeta,
  getTrustedUserId,
  parseObjectIdParam,
} from "../shared/validation.js";
import { findCategoryById } from "./category.repository.js";
import {
  countPackages,
  createPackage,
  deletePackageByIdForManager,
  findPackageByIdForManager,
  listPackages,
  updatePackageByIdForManager,
} from "./package.repository.js";
import { buildPackageQueryFilter, parsePackageFields } from "./package-input.js";
import {
  DEFAULT_PACKAGE_AVAILABILITY_STATUS,
  DEFAULT_PACKAGE_VISIBILITY,
} from "./package.types.js";

export const managerPackagesRouter = Router();

managerPackagesRouter.get(
  "/packages",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const managerId = getTrustedUserId(req);
      const query = buildPackageQueryFilter(
        req.query as Record<string, unknown>,
        ["search", "categoryId", "minPrice", "maxPrice", "page", "limit"],
        req.query,
      );
      const filter = { $and: [query.filter, { managerId }] };
      const [packages, total] = await Promise.all([
        listPackages({ filter, pagination: query.pagination.options }),
        countPackages(filter),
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

managerPackagesRouter.post(
  "/packages",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const fields = parsePackageFields(req.body, {
        partial: false,
        allowFeatured: false,
        allowAvailability: true,
      });
      const category = await findCategoryById(fields.categoryId!);
      if (!category) {
        throw new ApiError(404, "NOT_FOUND", "The selected category does not exist.");
      }

      const now = new Date();
      const pkg = await createPackage({
        managerId: getTrustedUserId(req),
        categoryId: fields.categoryId!,
        name: fields.name!,
        shortDescription: fields.shortDescription!,
        description: fields.description!,
        images: fields.images!,
        pricePerPerson: fields.pricePerPerson!,
        minimumGuestCount: fields.minimumGuestCount!,
        menuItems: fields.menuItems!,
        ...(fields.additionalInformation !== undefined
          ? { additionalInformation: fields.additionalInformation }
          : {}),
        availabilityStatus:
          fields.availabilityStatus ?? DEFAULT_PACKAGE_AVAILABILITY_STATUS,
        visibility: DEFAULT_PACKAGE_VISIBILITY,
        createdAt: now,
        updatedAt: now,
      });

      const dto = toPackageDto(pkg);
      sendSuccess(res, dto, {
        status: 201,
        location: `/api/v1/managers/me/packages/${dto.id}`,
      });
    } catch (error) {
      next(error);
    }
  },
);

managerPackagesRouter.get(
  "/packages/:packageId",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const packageId = parseObjectIdParam(req.params.packageId, "packageId");
      const pkg = await findPackageByIdForManager(packageId, getTrustedUserId(req));
      if (!pkg) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      sendSuccess(res, toPackageDto(pkg));
    } catch (error) {
      next(error);
    }
  },
);

managerPackagesRouter.patch(
  "/packages/:packageId",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const packageId = parseObjectIdParam(req.params.packageId, "packageId");
      const managerId = getTrustedUserId(req);
      const existingPackage = await findPackageByIdForManager(packageId, managerId);
      if (!existingPackage) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      const fields = parsePackageFields(req.body, {
        partial: true,
        allowFeatured: false,
        allowAvailability: true,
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

      const updated = await updatePackageByIdForManager(packageId, managerId, fields, new Date());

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

managerPackagesRouter.delete(
  "/packages/:packageId",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const packageId = parseObjectIdParam(req.params.packageId, "packageId");
      const managerId = getTrustedUserId(req);
      const pkg = await findPackageByIdForManager(packageId, managerId);
      if (!pkg) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      const linkedBookings = await countBookingsByPackageId(packageId);
      if (linkedBookings > 0) {
        throw new ApiError(
          409,
          "CONFLICT",
          "This package has historical bookings and cannot be deleted without preserving booking history.",
        );
      }

      const deleted = await deletePackageByIdForManager(packageId, managerId);
      if (!deleted) {
        throw new ApiError(404, "NOT_FOUND", "Package not found.");
      }
      sendNoContent(res);
    } catch (error) {
      next(error);
    }
  },
);
