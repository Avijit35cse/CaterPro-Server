import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import {
  assertAllowedBodyKeys,
  getTrustedUserId,
  throwIfInvalid,
} from "../shared/validation.js";
import { createManagerAccessRequest } from "./manager-access-request.repository.js";
import { findUserById } from "./user.repository.js";

export const managerAccessRequestsRouter = Router();

/**
 * POST /api/v1/manager-access-requests (FR-CUS-011, BR-AUTH-004).
 * Request form fields beyond baseline metadata remain PENDING (SRS 8.3),
 * so no client-supplied role, document, or criteria fields are accepted.
 */
managerAccessRequestsRouter.post(
  "/",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedBodyKeys(req.body, [], details);
      throwIfInvalid(details);

      const userId = getTrustedUserId(req);
      const user = await findUserById(userId);
      if (!user) {
        throw new ApiError(401, "UNAUTHORIZED", "The authenticated profile does not exist.");
      }
      if (user.role !== "Customer") {
        throw new ApiError(403, "FORBIDDEN", "Only Customers can request Catering Manager access.");
      }

      const now = new Date();
      const request = await createManagerAccessRequest({
        userId,
        requestedRole: "Catering Manager",
        status: "Pending",
        submittedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      sendSuccess(
        res,
        {
          requestId: request._id.toHexString(),
          status: request.status,
          submittedAt: request.submittedAt.toISOString(),
        },
        { status: 201 },
      );
    } catch (error) {
      next(error);
    }
  },
);
