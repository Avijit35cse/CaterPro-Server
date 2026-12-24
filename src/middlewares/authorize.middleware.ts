
import type { RequestHandler } from "express";
import type { UserRole } from "../modules/users/user.types.js";
import { ApiError } from "../utils/api-error.js";

/**
 * Restricts access to authenticated users with one of the allowed roles.
 *
 * Must always be mounted after requireAuth.
 * Roles are read from the trusted CaterPro database-backed auth context.
 */
export function requireRole(
  ...allowedRoles: readonly UserRole[]
): RequestHandler {
  if (allowedRoles.length === 0) {
    throw new Error(
      "requireRole must receive at least one allowed role.",
    );
  }

  return (req, _res, next) => {
    if (!req.auth) {
      return next(
        new ApiError(
          401,
          "UNAUTHORIZED",
          "Authentication is required.",
        ),
      );
    }

    if (!allowedRoles.includes(req.auth.trustedRole)) {
      return next(
        new ApiError(
          403,
          "FORBIDDEN",
          "You do not have permission to access this resource.",
        ),
      );
    }

    next();
  };
}
