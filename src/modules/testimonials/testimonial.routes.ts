import { Router } from "express";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { listBookings } from "../bookings/booking.repository.js";
import { countReviews, findReviewById, listReviews } from "../reviews/review.repository.js";
import {
  toAdminReviewDto,
  toPublicTestimonialDto,
  toTestimonialPublicationDto,
} from "../shared/dto.js";
import {
  assertAllowedQueryKeys,
  buildPaginationMeta,
  getTrustedUserId,
  parseObjectIdParam,
  parsePaginationQuery,
  throwIfInvalid,
} from "../shared/validation.js";
import {
  countTestimonials,
  createTestimonialPublication,
  findTestimonialPublicationByReviewId,
  listTestimonials,
  republishTestimonialById,
  unpublishTestimonialByReviewId,
} from "./testimonial.repository.js";
import {
  buildPublishedTestimonialFilter,
  buildTestimonialPublicationInsert,
  parseTestimonialActionBody,
  resolvePublishTestimonialAction,
  resolveUnpublishTestimonialAction,
} from "./testimonial-rules.js";

export const testimonialRouter = Router();
export const adminTestimonialsRouter = Router();

/**
 * GET /api/v1/testimonials
 *
 * Public, read-only list of explicitly Admin-published testimonials. The
 * public DTO is strictly allowlisted and never exposes review/booking/customer
 * or other internal identifiers.
 */
testimonialRouter.get("/", async (req, res, next) => {
  try {
    const details: ApiErrorDetail[] = [];
    assertAllowedQueryKeys(req.query, ["page", "limit"], details);
    const pagination = parsePaginationQuery(req.query, details);
    throwIfInvalid(details);

    const filter = buildPublishedTestimonialFilter();
    const [publications, total] = await Promise.all([
      listTestimonials({ filter, pagination: pagination!.options }),
      countTestimonials(filter),
    ]);

    const reviewIds = [
      ...new Map(
        publications.map((publication) => [
          publication.reviewId.toHexString(),
          publication.reviewId,
        ]),
      ).values(),
    ];
    const reviews = reviewIds.length > 0
      ? await listReviews({
          filter: { _id: { $in: reviewIds } },
          pagination: { skip: 0, limit: reviewIds.length },
        })
      : [];
    const reviewById = new Map(reviews.map((review) => [review._id.toHexString(), review]));

    const items = publications.flatMap((publication) => {
      const review = reviewById.get(publication.reviewId.toHexString());
      return review ? [toPublicTestimonialDto(review, publication)] : [];
    });

    sendSuccess(res, items, {
      meta: {
        pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total),
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/admin/reviews
 *
 * Admin-only review moderation listing with publication state. Internal IDs
 * needed for the explicit publish action are limited to the review ID.
 */
adminTestimonialsRouter.get(
  "/reviews",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(req.query, ["page", "limit"], details);
      const pagination = parsePaginationQuery(req.query, details);
      throwIfInvalid(details);

      const [reviews, total] = await Promise.all([
        listReviews({ pagination: pagination!.options }),
        countReviews(),
      ]);

      const reviewIds = reviews.map((review) => review._id);
      const bookingIds = [
        ...new Map(reviews.map((review) => [review.bookingId.toHexString(), review.bookingId])).values(),
      ];
      const [bookings, publications] = await Promise.all([
        bookingIds.length > 0
          ? listBookings({
              filter: { _id: { $in: bookingIds } },
              pagination: { skip: 0, limit: bookingIds.length },
            })
          : Promise.resolve([]),
        reviewIds.length > 0
          ? listTestimonials({
              filter: { reviewId: { $in: reviewIds } },
              pagination: { skip: 0, limit: reviewIds.length },
            })
          : Promise.resolve([]),
      ]);

      const bookingById = new Map(bookings.map((booking) => [booking._id.toHexString(), booking]));
      const publicationByReviewId = new Map(
        publications.map((publication) => [publication.reviewId.toHexString(), publication]),
      );

      sendSuccess(
        res,
        reviews.map((review) =>
          toAdminReviewDto(
            review,
            publicationByReviewId.get(review._id.toHexString()),
            bookingById.get(review.bookingId.toHexString()),
          ),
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
 * POST /api/v1/admin/reviews/:reviewId/publication
 *
 * Admin explicitly publishes a review as a testimonial. Publication creates
 * or reactivates only a separate publication artifact; the review, booking,
 * payment, and user records remain unchanged. Duplicate and concurrent
 * publications are rejected with HTTP 409 via conditional updates and the
 * unique reviewId index.
 */
adminTestimonialsRouter.post(
  "/reviews/:reviewId/publication",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      parseTestimonialActionBody(req.body);
      const reviewId = parseObjectIdParam(req.params.reviewId, "reviewId");
      const adminId = getTrustedUserId(req);
      const review = await findReviewById(reviewId);

      if (!review) {
        throw new ApiError(404, "NOT_FOUND", "Review not found.");
      }

      const existing = await findTestimonialPublicationByReviewId(reviewId);
      const action = resolvePublishTestimonialAction(existing);
      const now = new Date();

      if (action === "already-published") {
        throw new ApiError(
          409,
          "CONFLICT",
          "This review is already published as a testimonial.",
        );
      }

      if (action === "republish") {
        const updated = await republishTestimonialById(existing!._id, adminId, now);
        if (!updated) {
          throw new ApiError(
            409,
            "CONFLICT",
            "Testimonial publication state changed; please refresh and retry.",
          );
        }
        sendSuccess(res, toTestimonialPublicationDto(updated));
        return;
      }

      try {
        const publication = await createTestimonialPublication(
          buildTestimonialPublicationInsert({ reviewId, adminId, now }),
        );
        sendSuccess(res, toTestimonialPublicationDto(publication), {
          status: 201,
          location: `/api/v1/admin/reviews/${reviewId.toHexString()}/publication`,
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw new ApiError(
            409,
            "CONFLICT",
            "This review is already published as a testimonial.",
          );
        }
        throw error;
      }
    } catch (error) {
      next(error);
    }
  },
);

/**
 * DELETE /api/v1/admin/reviews/:reviewId/publication
 *
 * Admin unpublishes a published testimonial. Only the publication artifact is
 * updated; the original review and all booking/payment records are preserved.
 */
adminTestimonialsRouter.delete(
  "/reviews/:reviewId/publication",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      parseTestimonialActionBody(req.body);
      const reviewId = parseObjectIdParam(req.params.reviewId, "reviewId");
      const adminId = getTrustedUserId(req);
      const review = await findReviewById(reviewId);

      if (!review) {
        throw new ApiError(404, "NOT_FOUND", "Review not found.");
      }

      const now = new Date();
      const unpublished = await unpublishTestimonialByReviewId(reviewId, adminId, now);
      if (!unpublished) {
        const existing = await findTestimonialPublicationByReviewId(reviewId);
        const action = resolveUnpublishTestimonialAction(existing);
        if (action === "not-found") {
          throw new ApiError(404, "NOT_FOUND", "Testimonial publication not found.");
        }
        throw new ApiError(
          409,
          "CONFLICT",
          "This testimonial is not currently published.",
        );
      }

      sendSuccess(res, toTestimonialPublicationDto(unpublished));
    } catch (error) {
      next(error);
    }
  },
);
