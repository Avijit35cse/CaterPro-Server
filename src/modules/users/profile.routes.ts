import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { toUserDto } from "../shared/dto.js";
import {
  assertAllowedBodyKeys,
  getBody,
  getTrustedUserId,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import { findUserById, updateProfileById } from "./user.repository.js";
import type {
  ManagerBusinessProfileDocument,
  UserProfileDocument,
} from "./user.types.js";

export const customerProfileRouter = Router();
export const managerProfileRouter = Router();

const PERSONAL_FIELDS = ["name", "contactNumber", "address", "imageUrl"] as const;
const BUSINESS_FIELDS = [
  "businessName",
  "businessDescription",
  "businessContactNumber",
  "businessAddress",
  "businessImageUrl",
] as const;

async function updateProfile(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
  includeBusiness: boolean,
): Promise<void> {
  try {
    const allowed = includeBusiness
      ? [...PERSONAL_FIELDS, ...BUSINESS_FIELDS]
      : [...PERSONAL_FIELDS];
    const details: ApiErrorDetail[] = [];
    const body = assertAllowedBodyKeys(req.body, allowed, details);
    const name = parseString(body.name, "name", { maxLength: 160 }, details);
    const contactNumber = parseString(body.contactNumber, "contactNumber", { maxLength: 40 }, details);
    const address = parseString(body.address, "address", { maxLength: 300 }, details);
    const imageUrl = parseString(body.imageUrl, "imageUrl", { maxLength: 1000 }, details);

    const businessName = includeBusiness
      ? parseString(body.businessName, "businessName", { maxLength: 160 }, details)
      : undefined;
    const businessDescription = includeBusiness
      ? parseString(body.businessDescription, "businessDescription", { maxLength: 2000 }, details)
      : undefined;
    const businessContactNumber = includeBusiness
      ? parseString(body.businessContactNumber, "businessContactNumber", { maxLength: 40 }, details)
      : undefined;
    const businessAddress = includeBusiness
      ? parseString(body.businessAddress, "businessAddress", { maxLength: 300 }, details)
      : undefined;
    const businessImageUrl = includeBusiness
      ? parseString(body.businessImageUrl, "businessImageUrl", { maxLength: 1000 }, details)
      : undefined;

    throwIfInvalid(details);

    const userId = getTrustedUserId(req);
    const existing = await findUserById(userId);
    if (!existing) {
      throw new ApiError(401, "UNAUTHORIZED", "The authenticated profile does not exist.");
    }
    if (Object.keys(getBody(req)).length === 0) {
      throw new ApiError(422, "VALIDATION_ERROR", "At least one permitted field is required.");
    }

    const profile: UserProfileDocument = {
      ...(existing.profile ?? {}),
      ...(contactNumber !== undefined ? { contactNumber } : {}),
      ...(address !== undefined ? { address } : {}),
      ...(imageUrl !== undefined ? { imageUrl } : {}),
    };

    const businessProfile: ManagerBusinessProfileDocument | undefined = includeBusiness
      ? {
          ...(existing.businessProfile ?? {}),
          ...(businessName !== undefined ? { businessName } : {}),
          ...(businessDescription !== undefined ? { description: businessDescription } : {}),
          ...(businessContactNumber !== undefined ? { contactNumber: businessContactNumber } : {}),
          ...(businessAddress !== undefined ? { address: businessAddress } : {}),
          ...(businessImageUrl !== undefined ? { imageUrl: businessImageUrl } : {}),
        }
      : undefined;

    const updated = await updateProfileById(
      userId,
      {
        ...(name !== undefined ? { name } : {}),
        profile,
        ...(businessProfile ? { businessProfile } : {}),
      },
      new Date(),
    );

    if (!updated) {
      throw new ApiError(404, "NOT_FOUND", "Authenticated profile not found.");
    }

    const dto = toUserDto(updated);
    sendSuccess(res, {
      id: dto.id,
      ...(dto.name ? { name: dto.name } : {}),
      profile: dto.profile,
      ...(dto.businessProfile ? { businessProfile: dto.businessProfile } : {}),
    });
  } catch (error) {
    next(error);
  }
}

customerProfileRouter.get(
  "/profile",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const user = await findUserById(getTrustedUserId(req));
      if (!user) {
        throw new ApiError(404, "NOT_FOUND", "Profile not found.");
      }
      const dto = toUserDto(user);
      sendSuccess(res, { id: dto.id, name: dto.name, email: dto.email, profile: dto.profile });
    } catch (error) {
      next(error);
    }
  },
);

customerProfileRouter.patch("/profile", requireAuth, requireRole("Customer"), (req, res, next) => {
  void updateProfile(req, res, next, false);
});

managerProfileRouter.get(
  "/profile",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const user = await findUserById(getTrustedUserId(req));
      if (!user) {
        throw new ApiError(404, "NOT_FOUND", "Profile not found.");
      }
      const dto = toUserDto(user);
      sendSuccess(res, {
        id: dto.id,
        name: dto.name,
        email: dto.email,
        profile: dto.profile,
        businessProfile: dto.businessProfile,
      });
    } catch (error) {
      next(error);
    }
  },
);

managerProfileRouter.patch("/profile", requireAuth, requireRole("Catering Manager"), (req, res, next) => {
  void updateProfile(req, res, next, true);
});
