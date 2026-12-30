import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendNoContent, sendSuccess } from "../../utils/http.js";
import { toPublicPackageCardDto } from "../packages/catalog.dto.js";
import { findCategoryById } from "../packages/category.repository.js";
import { findPackageById } from "../packages/package.repository.js";
import { isPackagePubliclyVisible } from "../packages/package-policy.js";
import {
  getTrustedUserId,
  parseObjectIdParam,
} from "../shared/validation.js";
import {
  addWishlistItem,
  listWishlistItems,
  removeWishlistItem,
} from "./wishlist.repository.js";
import { parseWishlistItemInput } from "./wishlist-rules.js";
import type { WishlistItemDto } from "./wishlist.types.js";

export const wishlistRouter = Router();

wishlistRouter.use(requireAuth, requireRole("Customer"));

/** GET /api/v1/customers/me/wishlist */
wishlistRouter.get("/", async (req, res, next) => {
  try {
    const customerId = getTrustedUserId(req);
    const items = await listWishlistItems(customerId);

    const data: WishlistItemDto[] = await Promise.all(
      items.map(async (item): Promise<WishlistItemDto> => {
        const packageId = item.packageId.toHexString();
        const pkg = await findPackageById(item.packageId);
        if (!pkg || !isPackagePubliclyVisible(pkg)) {
          return {
            packageId,
            savedAt: item.createdAt.toISOString(),
            package: null,
            unavailableReason: "This package is no longer publicly available.",
          };
        }

        const category = await findCategoryById(pkg.categoryId);
        return {
          packageId,
          savedAt: item.createdAt.toISOString(),
          package: toPublicPackageCardDto(pkg, category?.name ?? ""),
        };
      }),
    );

    sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
});

/** POST /api/v1/customers/me/wishlist */
wishlistRouter.post("/", async (req, res, next) => {
  try {
    const customerId = getTrustedUserId(req);
    const { packageId } = parseWishlistItemInput(req.body);
    const pkg = await findPackageById(packageId);

    if (!pkg || !isPackagePubliclyVisible(pkg)) {
      throw new ApiError(404, "NOT_FOUND", "Package not found.");
    }

    const status = await addWishlistItem(customerId, packageId, new Date());
    sendSuccess(
      res,
      {
        packageId: pkg._id.toHexString(),
        saved: true,
        alreadySaved: status === "existing",
      },
      { status: status === "created" ? 201 : 200 },
    );
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/v1/customers/me/wishlist/:packageId */
wishlistRouter.delete("/:packageId", async (req, res, next) => {
  try {
    const customerId = getTrustedUserId(req);
    const packageId = parseObjectIdParam(req.params.packageId, "packageId");
    await removeWishlistItem(customerId, packageId);
    sendNoContent(res);
  } catch (error) {
    next(error);
  }
});
