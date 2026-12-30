import { randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import { Int32, type ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { listPaymentAttempts } from "../payments/payment-attempt.repository.js";
import { PAYMENT_ATTEMPT_STATUSES } from "../payments/payment-attempt.types.js";
import { toBookingDto, toPaymentAttemptDto } from "../shared/dto.js";
import {
  assertAllowedBodyKeys,
  assertAllowedQueryKeys,
  buildPaginationMeta,
  getTrustedUserId,
  parseEnumValue,
  parseIsoDate,
  parseObjectIdParam,
  parsePaginationQuery,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import { findCategoryById } from "../packages/category.repository.js";
import { findPackageById } from "../packages/package.repository.js";
import { assertPackageBookable } from "../packages/package-policy.js";
import { findUserById } from "../users/user.repository.js";
import { notifyBookingSubmittedByEmail } from "../notifications/email.service.js";
import { recordSystemNotification } from "../notifications/notification.service.js";
import {
  cancelPendingBookingByIdForCustomer,
  countBookings,
  createBooking,
  decidePendingBookingByIdForManager,
  findBookingById,
  findBookingByIdForCustomer,
  findBookingByIdForManager,
  listBookings,
  updateConfirmedBookingEventProgressByIdForManager,
} from "./booking.repository.js";
import {
  buildAdminBookingFilter,
  calculateBookingTotal,
  getNextEventProgress,
  isBookingCancellable,
  isBookingDecidable,
  isBookingQuotationEligible,
  parseBookingCreationInput,
  resolveBookingDecision,
  validateEventDateRange,
} from "./booking-rules.js";
import { createBookingQuotationPdf } from "./booking-quotation-pdf.js";
import {
  BOOKING_STATUSES,
  BOOKING_PAYMENT_OUTCOMES,
  EVENT_PROGRESS_VALUES,
  type BookingDocument,
  type BookingStatus,
} from "./booking.types.js";
import type { ApiErrorDetail } from "../../types/api.js";

export const bookingsRouter = Router();
export const customerBookingsRouter = Router();
export const managerBookingsRouter = Router();
export const adminBookingsRouter = Router();

function generateBookingReference(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `CP-${datePart}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

interface BookingListOptions {
  readonly baseFilter: MongoFilter<BookingDocument>;
  readonly allowedQueryKeys: readonly string[];
  readonly allowCustomerName?: boolean;
}

function parseBookingListQuery(req: Request, options: BookingListOptions) {
  const details: ApiErrorDetail[] = [];
  assertAllowedQueryKeys(req.query, options.allowedQueryKeys, details);

  const pagination = parsePaginationQuery(req.query, details);
  const bookingStatus = parseEnumValue(
    req.query.bookingStatus,
    "bookingStatus",
    BOOKING_STATUSES,
    details,
  );
  const eventProgress = parseEnumValue(
    req.query.eventProgress,
    "eventProgress",
    EVENT_PROGRESS_VALUES,
    details,
  );
  const paymentOutcome = parseEnumValue(
    req.query.paymentOutcome,
    "paymentOutcome",
    BOOKING_PAYMENT_OUTCOMES,
    details,
  );
  const eventDateFrom = parseIsoDate(req.query.eventDateFrom, "eventDateFrom", {}, details);
  const eventDateTo = parseIsoDate(req.query.eventDateTo, "eventDateTo", {}, details);
  const customerName = options.allowCustomerName
    ? parseString(req.query.customerName, "customerName", { maxLength: 120 }, details)
    : undefined;
  const managerId = req.query.managerId
    ? parseObjectIdParam(req.query.managerId, "managerId")
    : undefined;

  throwIfInvalid(details);

  const conditions: MongoFilter<BookingDocument>[] = [options.baseFilter];

  if (bookingStatus) conditions.push({ bookingStatus });
  if (eventProgress) conditions.push({ eventProgress });
  if (paymentOutcome) conditions.push({ bookingPaymentOutcome: paymentOutcome });
  if (eventDateFrom || eventDateTo) {
    const eventDate: { $gte?: Date; $lte?: Date } = {};
    if (eventDateFrom) eventDate.$gte = eventDateFrom;
    if (eventDateTo) eventDate.$lte = eventDateTo;
    conditions.push({ "event.eventDate": eventDate });
  }
  if (customerName) {
    conditions.push({
      "customerSnapshot.name": { $regex: customerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" },
    });
  }
  if (managerId) conditions.push({ managerId });

  return {
    filter: conditions.length === 1 ? conditions[0]! : { $and: conditions },
    pagination: pagination!,
  };
}

async function respondWithBookingList(
  req: Request,
  res: import("express").Response,
  options: BookingListOptions,
): Promise<void> {
  const query = parseBookingListQuery(req, options);
  const [bookings, total] = await Promise.all([
    listBookings({ filter: query.filter, pagination: query.pagination.options }),
    countBookings(query.filter),
  ]);

  sendSuccess(res, bookings.map(toBookingDto), {
    meta: {
      pagination: buildPaginationMeta(query.pagination.page, query.pagination.limit, total),
    },
  });
}

/** POST /api/v1/bookings (FR-CUS-002/003, BR-BOOK-003/004/006/007). */
bookingsRouter.post(
  "/",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const input = parseBookingCreationInput(req.body);
      const customerId = getTrustedUserId(req);
      const { packageId, eventType, eventDate, eventLocation, guestCount, specialRequirements } =
        input;
      const [pkg, customer] = await Promise.all([
        findPackageById(packageId),
        findUserById(customerId),
      ]);

      if (!pkg) {
        throw new ApiError(404, "NOT_FOUND", "The selected package does not exist.");
      }
      assertPackageBookable(pkg);
      if (!customer) {
        throw new ApiError(401, "UNAUTHORIZED", "The authenticated profile does not exist.");
      }
      if (guestCount < Number(pkg.minimumGuestCount)) {
        throw new ApiError(422, "VALIDATION_ERROR", "Guest count is below the package minimum.", [
          {
            field: "guestCount",
            message: `Must be at least ${Number(pkg.minimumGuestCount)} for this package.`,
          },
        ]);
      }

      const [category, manager] = await Promise.all([
        findCategoryById(pkg.categoryId),
        findUserById(pkg.managerId),
      ]);

      const totalAmount = calculateBookingTotal(pkg.pricePerPerson, guestCount);
      const now = new Date();
      const bookingReference = generateBookingReference();

      const booking = await createBooking({
        bookingReference,
        customerId,
        managerId: pkg.managerId,
        packageId: pkg._id,
        pricingSnapshot: {
          pricePerPerson: pkg.pricePerPerson,
          guestCount: new Int32(guestCount),
          totalAmount,
          currency: "BDT",
          calculatedAt: now,
        },
        event: {
          eventDate,
          eventType,
          location: eventLocation,
          ...(specialRequirements !== undefined ? { specialRequirements } : {}),
        },
        bookingStatus: "Pending",
        eventProgress: "Not Applicable",
        bookingPaymentOutcome: "Awaiting Payment",
        packageSnapshot: {
          packageName: pkg.name,
          ...(pkg.description !== undefined ? { description: pkg.description } : {}),
          ...(category ? { categoryName: category.name } : {}),
          menuItems: pkg.menuItems.map((item) => ({
            menuItemId: item.menuItemId,
            name: item.name,
            ...(item.description !== undefined ? { description: item.description } : {}),
            foodCategory: item.foodCategory,
            ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
            ...(item.price !== undefined ? { price: item.price } : {}),
          })),
          ...(manager?.businessProfile
            ? {
                managerBusiness: {
                  ...(manager.businessProfile.businessName !== undefined
                    ? { businessName: manager.businessProfile.businessName }
                    : {}),
                  ...(manager.businessProfile.description !== undefined
                    ? { description: manager.businessProfile.description }
                    : {}),
                  ...(manager.businessProfile.contactNumber !== undefined
                    ? { contactNumber: manager.businessProfile.contactNumber }
                    : {}),
                  ...(manager.businessProfile.address !== undefined
                    ? { address: manager.businessProfile.address }
                    : {}),
                  ...(manager.businessProfile.imageUrl !== undefined
                    ? { imageUrl: manager.businessProfile.imageUrl }
                    : {}),
                },
              }
            : {}),
        },
        ...(customer.name ? { customerSnapshot: { name: customer.name } } : {}),
        bookingStatusHistory: [
          { from: "Pending", to: "Pending", changedAt: now, changedBy: customerId },
        ],
        createdAt: now,
        updatedAt: now,
      });

      await recordSystemNotification({
        customerId,
        eventType: "Booking Submitted",
        message: `Your booking ${bookingReference} has been submitted and is awaiting a manager decision.`,
        context: { bookingId: booking._id },
      });

      try {
        await notifyBookingSubmittedByEmail({ booking, customer });
      } catch (emailError) {
        console.error("[bookings] Booking submitted email failed after booking creation.", {
          bookingId: booking._id.toHexString(),
          errorName:
            emailError instanceof Error ? emailError.name : "UnknownError",
        });
      }

      sendSuccess(
        res,
        {
          bookingId: booking._id.toHexString(),
          bookingReference: booking.bookingReference,
          bookingStatus: booking.bookingStatus,
          eventProgress: booking.eventProgress,
          pricingSnapshot: {
            pricePerPerson: booking.pricingSnapshot.pricePerPerson.toString(),
            guestCount: Number(booking.pricingSnapshot.guestCount),
            totalAmount: booking.pricingSnapshot.totalAmount.toString(),
            currency: booking.pricingSnapshot.currency,
            calculatedAt: booking.pricingSnapshot.calculatedAt.toISOString(),
          },
        },
        {
          status: 201,
          location: `/api/v1/bookings/${booking._id.toHexString()}`,
        },
      );
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/customers/me/bookings */
customerBookingsRouter.get(
  "/bookings",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      await respondWithBookingList(req, res, {
        baseFilter: { customerId: getTrustedUserId(req) },
        allowedQueryKeys: [
          "bookingStatus",
          "eventProgress",
          "paymentOutcome",
          "eventDateFrom",
          "eventDateTo",
          "page",
          "limit",
        ],
      });
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/managers/me/bookings */
managerBookingsRouter.get(
  "/bookings",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      await respondWithBookingList(req, res, {
        baseFilter: { managerId: getTrustedUserId(req) },
        allowedQueryKeys: [
          "bookingStatus",
          "eventProgress",
          "paymentOutcome",
          "eventDateFrom",
          "eventDateTo",
          "customerName",
          "page",
          "limit",
        ],
        allowCustomerName: true,
      });
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/admin/bookings */
adminBookingsRouter.get(
  "/bookings",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(
        req.query,
        [
          "customerName",
          "managerId",
          "eventDateFrom",
          "eventDateTo",
          "bookingStatus",
          "eventProgress",
          "attemptStatus",
          "paymentOutcome",
          "page",
          "limit",
        ],
        details,
      );
      const pagination = parsePaginationQuery(req.query, details);
      const bookingStatus = parseEnumValue(req.query.bookingStatus, "bookingStatus", BOOKING_STATUSES, details);
      const eventProgress = parseEnumValue(req.query.eventProgress, "eventProgress", EVENT_PROGRESS_VALUES, details);
      const paymentOutcome = parseEnumValue(
        req.query.paymentOutcome,
        "paymentOutcome",
        BOOKING_PAYMENT_OUTCOMES,
        details,
      );
      const eventDateFrom = parseIsoDate(req.query.eventDateFrom, "eventDateFrom", {}, details);
      const eventDateTo = parseIsoDate(req.query.eventDateTo, "eventDateTo", {}, details);
      const customerName = parseString(req.query.customerName, "customerName", { maxLength: 120 }, details);
      validateEventDateRange(eventDateFrom, eventDateTo, details);
      throwIfInvalid(details);

      const managerId =
        req.query.managerId !== undefined
          ? parseObjectIdParam(req.query.managerId, "managerId")
          : undefined;
      const attemptStatus = parseEnumValue(
        req.query.attemptStatus,
        "attemptStatus",
        PAYMENT_ATTEMPT_STATUSES,
        details,
      );
      throwIfInvalid(details);

      let bookingIdsForAttemptStatus: ObjectId[] | undefined;
      if (attemptStatus) {
        const matching = await listPaymentAttempts({
          filter: { attemptStatus },
          pagination: { skip: 0, limit: 10_000 },
        });
        bookingIdsForAttemptStatus = matching.map((attempt) => attempt.bookingId);
      }

      const filter = buildAdminBookingFilter({
        ...(bookingStatus ? { bookingStatus } : {}),
        ...(eventProgress ? { eventProgress } : {}),
        ...(paymentOutcome ? { paymentOutcome } : {}),
        ...(eventDateFrom ? { eventDateFrom } : {}),
        ...(eventDateTo ? { eventDateTo } : {}),
        ...(customerName ? { customerName } : {}),
        ...(managerId ? { managerId } : {}),
        ...(bookingIdsForAttemptStatus !== undefined
          ? { bookingIdsForAttemptStatus }
          : {}),
      });
      const [bookings, total] = await Promise.all([
        listBookings({ filter, pagination: pagination!.options }),
        countBookings(filter),
      ]);

      sendSuccess(res, bookings.map(toBookingDto), {
        meta: {
          pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/bookings/:bookingId/quotation.pdf (Confirmed booking document, role-scoped). */
bookingsRouter.get(
  "/:bookingId/quotation.pdf",
  requireAuth,
  async (req, res, next) => {
    try {
      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const userId = getTrustedUserId(req);
      const role = req.auth!.trustedRole;
      const booking =
        role === "Admin"
          ? await findBookingById(bookingId)
          : role === "Customer"
            ? await findBookingByIdForCustomer(bookingId, userId)
            : await findBookingByIdForManager(bookingId, userId);

      if (!booking) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }
      if (!isBookingQuotationEligible(booking.bookingStatus)) {
        throw new ApiError(
          409,
          "CONFLICT",
          "Only confirmed bookings have an approved quotation document.",
        );
      }

      const safeReference = booking.bookingReference.replace(/[^A-Za-z0-9._-]/g, "-");
      const pdf = createBookingQuotationPdf(booking);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="CaterPro-Quotation-${safeReference}.pdf"`,
      );
      res.setHeader("Cache-Control", "private, no-store");
      res.status(200).send(pdf);
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/bookings/:bookingId (role-scoped ownership: FR-AUTH-009). */
bookingsRouter.get(
  "/:bookingId",
  requireAuth,
  async (req, res, next) => {
    try {
      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const userId = getTrustedUserId(req);
      const role = req.auth!.trustedRole;

      const booking =
        role === "Admin"
          ? await findBookingById(bookingId)
          : role === "Customer"
            ? await findBookingByIdForCustomer(bookingId, userId)
            : await findBookingByIdForManager(bookingId, userId);

      if (!booking) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }

      const attempts = await listPaymentAttempts({
        filter: { bookingId },
        pagination: { skip: 0, limit: 100 },
      });

      sendSuccess(res, {
        ...toBookingDto(booking),
        paymentAttempts: attempts.map(toPaymentAttemptDto),
      });
    } catch (error) {
      next(error);
    }
  },
);

/** POST /api/v1/bookings/:bookingId/cancellation (BR-STAT-006/007/008). */
bookingsRouter.post(
  "/:bookingId/cancellation",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedBodyKeys(req.body, [], details);
      throwIfInvalid(details);

      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const customerId = getTrustedUserId(req);
      const now = new Date();
      const existing = await findBookingByIdForCustomer(bookingId, customerId);

      if (!existing) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }
      if (!isBookingCancellable(existing.bookingStatus)) {
        throw new ApiError(409, "CONFLICT", "Only Pending bookings can be cancelled in the MVP.");
      }

      const updated = await cancelPendingBookingByIdForCustomer(bookingId, customerId, {
        bookingStatus: "Cancelled",
        eventProgress: "Not Applicable",
        updatedAt: now,
        bookingStatusHistoryEntry: {
          from: existing.bookingStatus as BookingStatus,
          to: "Cancelled",
          changedAt: now,
          changedBy: customerId,
        },
      });

      if (!updated) {
        throw new ApiError(409, "CONFLICT", "Booking status changed; please refresh and retry.");
      }

      sendSuccess(res, {
        bookingId: updated._id.toHexString(),
        bookingStatus: updated.bookingStatus,
        eventProgress: updated.eventProgress,
      });
    } catch (error) {
      next(error);
    }
  },
);

/** POST /api/v1/bookings/:bookingId/decision (BR-STAT-004/005). */
bookingsRouter.post(
  "/:bookingId/decision",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      const body = assertAllowedBodyKeys(req.body, ["decision"], details);
      const decision = parseEnumValue(
        body.decision,
        "decision",
        ["Accept", "Reject"] as const,
        details,
      );
      throwIfInvalid(details);

      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const managerId = getTrustedUserId(req);
      const now = new Date();
      const existing = await findBookingByIdForManager(bookingId, managerId);

      if (!existing) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }
      if (!isBookingDecidable(existing.bookingStatus)) {
        throw new ApiError(409, "CONFLICT", "Only Pending bookings can be accepted or rejected.");
      }

      const resolvedDecision = resolveBookingDecision(decision!);
      const historyEntry = {
        from: existing.bookingStatus as BookingStatus,
        changedAt: now,
        changedBy: managerId,
      };
      const updated = await decidePendingBookingByIdForManager(
        bookingId,
        managerId,
        resolvedDecision.bookingStatus === "Confirmed"
          ? {
              ...resolvedDecision,
              updatedAt: now,
              bookingStatusHistoryEntry: { ...historyEntry, to: resolvedDecision.bookingStatus },
            }
          : {
              ...resolvedDecision,
              updatedAt: now,
              bookingStatusHistoryEntry: { ...historyEntry, to: resolvedDecision.bookingStatus },
            },
      );

      if (!updated) {
        throw new ApiError(409, "CONFLICT", "Booking status changed; please refresh and retry.");
      }

      await recordSystemNotification({
        customerId: updated.customerId,
        eventType: decision === "Accept" ? "Booking Accepted" : "Booking Rejected",
        message:
          decision === "Accept"
            ? `Your booking ${updated.bookingReference} has been confirmed.`
            : `Your booking ${updated.bookingReference} was rejected.`,
        context: { bookingId: updated._id },
      });

      sendSuccess(res, {
        bookingId: updated._id.toHexString(),
        bookingStatus: updated.bookingStatus,
        eventProgress: updated.eventProgress,
      });
    } catch (error) {
      next(error);
    }
  },
);

/** PATCH /api/v1/bookings/:bookingId/event-progress (BR-STAT-009/010/011). */
bookingsRouter.patch(
  "/:bookingId/event-progress",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      const body = assertAllowedBodyKeys(req.body, ["eventProgress"], details);
      const requestedProgress = parseEnumValue(
        body.eventProgress,
        "eventProgress",
        ["Preparation", "In Progress", "Completed"],
        details,
      );
      throwIfInvalid(details);

      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const managerId = getTrustedUserId(req);
      const existing = await findBookingByIdForManager(bookingId, managerId);

      if (!existing) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }
      if (existing.bookingStatus !== "Confirmed") {
        throw new ApiError(409, "CONFLICT", "Event progress can only be updated for a Confirmed booking.");
      }

      const nextProgress = getNextEventProgress(existing.eventProgress);
      if (!nextProgress || requestedProgress !== nextProgress) {
        throw new ApiError(
          409,
          "CONFLICT",
          `Event progress must advance from ${existing.eventProgress} to ${nextProgress ?? "Completed"}.`,
        );
      }

      const now = new Date();
      const updated = await updateConfirmedBookingEventProgressByIdForManager(
        bookingId,
        managerId,
        existing.eventProgress as "Not Started" | "Preparation" | "In Progress",
        {
          eventProgress: nextProgress,
          updatedAt: now,
          eventProgressHistoryEntry: {
            from: existing.eventProgress,
            to: nextProgress,
            changedAt: now,
            changedBy: managerId,
          },
        },
      );

      if (!updated) {
        throw new ApiError(409, "CONFLICT", "Event progress changed; please refresh and retry.");
      }

      await recordSystemNotification({
        customerId: updated.customerId,
        eventType: "Event Progress Updated",
        message: `Event progress for booking ${updated.bookingReference} is now ${nextProgress}.`,
        context: { bookingId: updated._id },
      });

      sendSuccess(res, {
        bookingId: updated._id.toHexString(),
        eventProgress: updated.eventProgress,
        updatedAt: updated.updatedAt.toISOString(),
      });
    } catch (error) {
      next(error);
    }
  },
);
