import { Router } from "express";
import { Int32 } from "mongodb";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { findBookingByIdForCustomer } from "../bookings/booking.repository.js";
import { getTrustedUserId, parseObjectIdParam } from "../shared/validation.js";
import { createReview, findReviewByBookingId } from "./review.repository.js";
import {
  isReviewEligibleForSubmission,
  parseReviewSubmissionInput,
} from "./review-rules.js";

export const bookingReviewsRouter = Router();

/** POST /api/v1/bookings/:bookingId/reviews (BR-REV-001..004). */
bookingReviewsRouter.post(
  "/:bookingId/reviews",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const input = parseReviewSubmissionInput(req.body);
      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const customerId = getTrustedUserId(req);
      const booking = await findBookingByIdForCustomer(bookingId, customerId);

      if (!booking) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }
      if (!isReviewEligibleForSubmission(booking)) {
        throw new ApiError(
          409,
          "CONFLICT",
          "Reviews are available only for bookings with event progress Completed.",
        );
      }

      const existing = await findReviewByBookingId(bookingId);
      if (existing) {
        throw new ApiError(409, "CONFLICT", "A review already exists for this booking.");
      }

      const now = new Date();
      const review = await createReview({
        bookingId,
        customerId,
        packageId: booking.packageId,
        managerId: booking.managerId,
        rating: new Int32(input.rating),
        ...(input.text !== undefined ? { text: input.text } : {}),
        createdAt: now,
        updatedAt: now,
      });

      sendSuccess(
        res,
        {
          reviewId: review._id.toHexString(),
          bookingId: review.bookingId.toHexString(),
          rating: Number(review.rating),
          ...(review.text !== undefined ? { text: review.text } : {}),
          createdAt: review.createdAt.toISOString(),
        },
        { status: 201, location: `/api/v1/bookings/${bookingId.toHexString()}` },
      );
    } catch (error) {
      next(error);
    }
  },
);
