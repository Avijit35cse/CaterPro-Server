import { Router } from "express";
import type { MongoFilter } from "../../data/mongo-types.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import {
  assertAllowedBodyKeys,
  assertAllowedQueryKeys,
  buildPaginationMeta,
  getTrustedUserId,
  parseEnumValue,
  parseObjectIdParam,
  parsePaginationQuery,
  throwIfInvalid,
} from "../shared/validation.js";
import { toNotificationDto } from "../shared/dto.js";
import {
  countNotifications,
  listNotifications,
  markNotificationReadByIdForCustomer,
} from "./notification.repository.js";
import {
  NOTIFICATION_READ_STATES,
  type NotificationDocument,
} from "./notification.types.js";

export const notificationsRouter = Router();

notificationsRouter.get(
  "/",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(req.query, ["readState", "page", "limit"], details);
      const pagination = parsePaginationQuery(req.query, details);
      const readState = parseEnumValue(
        req.query.readState,
        "readState",
        NOTIFICATION_READ_STATES,
        details,
      );
      throwIfInvalid(details);

      const filter: MongoFilter<NotificationDocument> = {
        customerId: getTrustedUserId(req),
        ...(readState ? { readState } : {}),
      };
      const [notifications, total] = await Promise.all([
        listNotifications({ filter, pagination: pagination!.options }),
        countNotifications(filter),
      ]);

      sendSuccess(res, notifications.map(toNotificationDto), {
        meta: {
          pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

notificationsRouter.patch(
  "/:notificationId",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      const body = assertAllowedBodyKeys(req.body, ["readState"], details);
      const readState = parseEnumValue(
        body.readState,
        "readState",
        NOTIFICATION_READ_STATES,
        details,
      );
      throwIfInvalid(details);

      if (readState !== "Read") {
        throw new ApiError(422, "VALIDATION_ERROR", "Only the Read transition is confirmed.", [
          { field: "readState", message: "Must be Read." },
        ]);
      }

      const notificationId = parseObjectIdParam(req.params.notificationId, "notificationId");
      const now = new Date();
      const updated = await markNotificationReadByIdForCustomer(
        notificationId,
        getTrustedUserId(req),
        { readState: "Read", readAt: now, updatedAt: now },
      );

      if (!updated) {
        throw new ApiError(404, "NOT_FOUND", "Unread notification not found.");
      }

      sendSuccess(res, {
        notificationId: updated._id.toHexString(),
        readState: updated.readState,
        readAt: updated.readAt?.toISOString() ?? now.toISOString(),
      });
    } catch (error) {
      next(error);
    }
  },
);
