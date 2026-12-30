import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { findBookingByIdForCustomer, listBookings } from "../bookings/booking.repository.js";
import { toBookingIssueCreatedDto, toBookingIssueDto } from "../shared/dto.js";
import {
  assertAllowedQueryKeys,
  buildPaginationMeta,
  getTrustedUserId,
  parseEnumValue,
  parseObjectIdParam,
  parseOptionalObjectId,
  parsePaginationQuery,
  throwIfInvalid,
} from "../shared/validation.js";
import {
  appendAdminNoteToBookingIssueById,
  countBookingIssues,
  createBookingIssue,
  findBookingIssueById,
  listBookingIssues,
  updateAdminIssueStatusById,
} from "./booking-issue.repository.js";
import {
  buildBookingIssueInsert,
  buildBookingIssueListFilter,
  isBookingOwnedByCustomer,
  parseBookingIssueInput,
  parseBookingIssueNoteInput,
  parseBookingIssueStatusInput,
  resolveBookingIssueStatus,
} from "./booking-issue-rules.js";
import { BOOKING_ISSUE_STATUSES } from "./booking-issue.types.js";

export const bookingIssuesRouter = Router();
export const adminBookingIssuesRouter = Router();

/**
 * POST /api/v1/bookings/:bookingId/issues
 *
 * A Customer may report an issue only against their own booking. Reporting
 * stores a separate issue document and never mutates booking, event, payment,
 * or account records.
 */
bookingIssuesRouter.post(
  "/:bookingId/issues",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const input = parseBookingIssueInput(req.body);
      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const customerId = getTrustedUserId(req);
      const booking = await findBookingByIdForCustomer(bookingId, customerId);

      if (!booking || !isBookingOwnedByCustomer(booking, customerId)) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }

      const now = new Date();
      const issue = await createBookingIssue(
        buildBookingIssueInsert({
          bookingId: booking._id,
          customerId,
          description: input.description,
          now,
        }),
      );

      sendSuccess(res, toBookingIssueCreatedDto(issue), {
        status: 201,
        location: `/api/v1/bookings/${booking._id.toHexString()}`,
      });
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/admin/booking-issues
 *
 * Admin-only list of reported booking issues with minimal linked booking
 * summaries. Supports optional bookingId filtering and pagination.
 */
adminBookingIssuesRouter.get(
  "/booking-issues",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(req.query, ["bookingId", "status", "page", "limit"], details);
      const pagination = parsePaginationQuery(req.query, details);
      const bookingId = parseOptionalObjectId(req.query.bookingId, "bookingId", details);
      const status = parseEnumValue(
        req.query.status,
        "status",
        BOOKING_ISSUE_STATUSES,
        details,
      );
      throwIfInvalid(details);

      const filter = buildBookingIssueListFilter({
        ...(bookingId ? { bookingId } : {}),
        ...(status ? { status } : {}),
      });
      const [issues, total] = await Promise.all([
        listBookingIssues({ filter, pagination: pagination!.options }),
        countBookingIssues(filter),
      ]);

      const uniqueBookingIds = [
        ...new Map(issues.map((issue) => [issue.bookingId.toHexString(), issue.bookingId])).values(),
      ];
      const bookings = uniqueBookingIds.length > 0
        ? await listBookings({
            filter: { _id: { $in: uniqueBookingIds } },
            pagination: { skip: 0, limit: uniqueBookingIds.length },
          })
        : [];
      const bookingById = new Map(bookings.map((booking) => [booking._id.toHexString(), booking]));

      sendSuccess(
        res,
        issues.map((issue) =>
          toBookingIssueDto(issue, bookingById.get(issue.bookingId.toHexString())),
        ),
        {
          meta: {
            pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total),
          },
        },
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * POST /api/v1/admin/booking-issues/:issueId/notes
 *
 * Admin-only append-only internal handling note. No booking status, event
 * progress, payment outcome, refund, or account state is changed.
 */
adminBookingIssuesRouter.post(
  "/booking-issues/:issueId/notes",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const input = parseBookingIssueNoteInput(req.body);
      const issueId = parseObjectIdParam(req.params.issueId, "issueId");
      const adminId = getTrustedUserId(req);
      const now = new Date();
      const updated = await appendAdminNoteToBookingIssueById(
        issueId,
        {
          note: input.note,
          recordedBy: adminId,
          recordedAt: now,
        },
        now,
      );

      if (!updated) {
        throw new ApiError(404, "NOT_FOUND", "Booking issue not found.");
      }

      sendSuccess(
        res,
        {
          issueId: updated._id.toHexString(),
          note: {
            note: input.note,
            recordedBy: adminId.toHexString(),
            recordedAt: now.toISOString(),
          },
          updatedAt: updated.updatedAt.toISOString(),
        },
        { status: 201 },
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * PATCH /api/v1/admin/booking-issues/:issueId/status
 *
 * Admin-only Open/Resolved tracking. Only the issue document is updated;
 * booking, payment, refund, and account records are never changed.
 */
adminBookingIssuesRouter.patch(
  "/booking-issues/:issueId/status",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const input = parseBookingIssueStatusInput(req.body);
      const issueId = parseObjectIdParam(req.params.issueId, "issueId");
      const adminId = getTrustedUserId(req);
      const existing = await findBookingIssueById(issueId);

      if (!existing) {
        throw new ApiError(404, "NOT_FOUND", "Booking issue not found.");
      }

      const previousStatus = resolveBookingIssueStatus(existing);
      if (previousStatus === input.status) {
        sendSuccess(res, {
          issueId: existing._id.toHexString(),
          status: previousStatus,
          resolvedAt: existing.resolvedAt?.toISOString(),
          resolvedBy: existing.resolvedBy?.toHexString(),
          updatedAt: existing.updatedAt.toISOString(),
        });
        return;
      }

      const now = new Date();
      const updated = await updateAdminIssueStatusById(
        issueId,
        previousStatus,
        input.status,
        {
          from: previousStatus,
          to: input.status,
          changedBy: adminId,
          changedAt: now,
        },
        now,
      );

      if (!updated) {
        throw new ApiError(
          409,
          "CONFLICT",
          "Booking issue status changed; please refresh and retry.",
        );
      }

      sendSuccess(res, {
        issueId: updated._id.toHexString(),
        status: resolveBookingIssueStatus(updated),
        ...(updated.resolvedAt !== undefined
          ? { resolvedAt: updated.resolvedAt.toISOString() }
          : {}),
        ...(updated.resolvedBy !== undefined
          ? { resolvedBy: updated.resolvedBy.toHexString() }
          : {}),
        updatedAt: updated.updatedAt.toISOString(),
      });
    } catch (error) {
      next(error);
    }
  },
);
