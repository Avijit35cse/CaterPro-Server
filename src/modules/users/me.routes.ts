import { Router } from "express";
import { ObjectId } from "mongodb";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { findUserById } from "./user.repository.js";
import type { UserDto } from "./user.types.js";

export const meRouter = Router();

/**
 * Returns the authenticated user's identity and MongoDB-backed role context.
 * The role comes from the trusted auth context set by requireAuth, never from
 * a client payload or an unverified JWT role claim.
 */
meRouter.get("/", requireAuth, async (req, res, next) => {
  try {
    const user = await findUserById(new ObjectId(req.auth!.trustedUserId));

    if (!user) {
      throw new ApiError(404, "NOT_FOUND", "User profile was not found.");
    }

    const data: UserDto & { profileSummary: NonNullable<UserDto["profile"]> } = {
      id: user._id.toHexString(),
      name: user.name,
      email: user.email,
      role: user.role,
      ...(user.profile !== undefined ? { profile: user.profile } : {}),
      profileSummary: user.profile ?? {},
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
    };

    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});
