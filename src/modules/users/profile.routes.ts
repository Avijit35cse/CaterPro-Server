import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { toUserDto } from "../shared/dto.js";
import { getTrustedUserId } from "../shared/validation.js";
import { findUserById, updateProfileById } from "./user.repository.js";
import {
  applyProfileUpdates,
  parseProfileUpdateInput,
} from "./profile-rules.js";

export const customerProfileRouter = Router();
export const managerProfileRouter = Router();

async function updateProfile(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
  includeBusiness: boolean,
): Promise<void> {
  try {
    const fields = parseProfileUpdateInput(req.body, includeBusiness);
    const userId = getTrustedUserId(req);
    const existing = await findUserById(userId);
    if (!existing) {
      throw new ApiError(401, "UNAUTHORIZED", "The authenticated profile does not exist.");
    }

    const merged = applyProfileUpdates(
      existing.profile,
      existing.businessProfile,
      fields,
      includeBusiness,
    );
    const updated = await updateProfileById(
      userId,
      {
        ...(fields.name !== undefined ? { name: fields.name } : {}),
        profile: merged.profile,
        ...(merged.businessProfile !== undefined
          ? { businessProfile: merged.businessProfile }
          : {}),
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
