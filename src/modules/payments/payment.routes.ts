import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import { getEnvironment } from "../../config/env.js";
import {
  getStripeReturnUrlPolicy,
  parseBdtToMinorUnits,
  validateStripeReturnUrl,
} from "../../lib/stripe.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { paymentRateLimit } from "../../middlewares/rate-limit.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import {
  findBookingById,
  findBookingByIdForCustomer,
  findBookingByIdForManager,
} from "../bookings/booking.repository.js";
import { findUserById } from "../users/user.repository.js";
import type { StoredUserDocument } from "../users/user.types.js";
import { toAdminPaymentAttemptDto, toPaymentAttemptDto } from "../shared/dto.js";
import {
  assertAllowedBodyKeys,
  assertAllowedQueryKeys,
  buildPaginationMeta,
  getTrustedUserId,
  parseEnumValue,
  parseIsoDate,
  parseObjectIdParam,
  parsePaginationQuery,
  throwIfInvalid,
} from "../shared/validation.js";
import {
  countPaymentAttempts,
  findPaymentAttemptById,
  findPaymentAttemptByIdForCustomer,
  findPaymentAttemptByIdForManager,
  listPaymentAttempts,
} from "./payment-attempt.repository.js";
import {
  PAYMENT_ATTEMPT_STATUSES,
  type PaymentAttemptDocument,
  type StoredPaymentAttemptDocument,
} from "./payment-attempt.types.js";
import { initiateStripeCheckout } from "./payment-initiation.service.js";
import {
  isBookingEligibleForPayment,
  paymentProfileIssueMessage,
  resolvePaymentProfileContact,
} from "./payment-rules.js";

export const bookingPaymentAttemptsRouter = Router();
export const paymentAttemptsRouter = Router();
export const customerPaymentAttemptsRouter = Router();
export const managerPaymentAttemptsRouter = Router();
export const adminPaymentAttemptsRouter = Router();

interface InitiationDescriptor {
  readonly checkoutUrl: string;
  readonly providerSessionId: string;
}

function getIdempotencyKey(req: Request): string | undefined {
  const raw = req.get("idempotency-key");

  if (!raw) return undefined;

  const trimmed = raw.trim();

  return /^[\w-]{8,128}$/.test(trimmed) ? trimmed : undefined;
}

function buildClientReturnUrl(
  bookingId: ObjectId,
  paymentStatus: "returned" | "cancelled",
): string {
  const clientUrl = getEnvironment().clientUrl;
  const url = new URL(
    `/dashboard/customer/bookings/${bookingId.toHexString()}`,
    clientUrl,
  );
  url.searchParams.set("payment", paymentStatus);
  return url.toString();
}

function toInitiationResponse(
  attempt: StoredPaymentAttemptDocument,
  descriptor: InitiationDescriptor,
) {
  return {
    attemptId: attempt._id.toHexString(),
    internalTransactionId: attempt.internalTransactionId,
    amount: attempt.amount.toString(),
    currency: attempt.currency,
    provider: attempt.provider,
    attemptStatus: attempt.attemptStatus,
    paymentFlowDescriptor: descriptor,
  };
}

async function respondWithAttemptList(
  req: Request,
  res: Response,
  baseFilter: MongoFilter<PaymentAttemptDocument>,
  allowedKeys: readonly string[],
  options: { readonly includeCustomer?: boolean } = {},
): Promise<void> {
  const details: ApiErrorDetail[] = [];

  assertAllowedQueryKeys(req.query, allowedKeys, details);

  const pagination = parsePaginationQuery(req.query, details);

  const attemptStatus = parseEnumValue(
    req.query.attemptStatus,
    "attemptStatus",
    PAYMENT_ATTEMPT_STATUSES,
    details,
  );

  const bookingId =
    req.query.bookingId !== undefined
      ? parseObjectIdParam(req.query.bookingId, "bookingId")
      : undefined;

  const customerId =
    req.query.customerId !== undefined
      ? parseObjectIdParam(req.query.customerId, "customerId")
      : undefined;

  const managerId =
    req.query.managerId !== undefined
      ? parseObjectIdParam(req.query.managerId, "managerId")
      : undefined;

  const createdAtFrom = parseIsoDate(
    req.query.createdAtFrom,
    "createdAtFrom",
    {},
    details,
  );

  const createdAtTo = parseIsoDate(
    req.query.createdAtTo,
    "createdAtTo",
    {},
    details,
  );

  throwIfInvalid(details);

  const conditions: MongoFilter<PaymentAttemptDocument>[] = [baseFilter];

  if (attemptStatus) conditions.push({ attemptStatus });
  if (bookingId) conditions.push({ bookingId });
  if (customerId) conditions.push({ customerId });
  if (managerId) conditions.push({ managerId });

  if (createdAtFrom || createdAtTo) {
    const createdAt: {
      $gte?: Date;
      $lte?: Date;
    } = {};

    if (createdAtFrom) createdAt.$gte = createdAtFrom;
    if (createdAtTo) createdAt.$lte = createdAtTo;

    conditions.push({ createdAt });
  }

  const filter: MongoFilter<PaymentAttemptDocument> =
    conditions.length === 1 ? conditions[0]! : { $and: conditions };

  const [attempts, total] = await Promise.all([
    listPaymentAttempts({
      filter,
      pagination: pagination!.options,
    }),
    countPaymentAttempts(filter),
  ]);

  const customerById = new Map<string, StoredUserDocument>();
  if (options.includeCustomer && attempts.length > 0) {
    const uniqueCustomers = new Map<string, ObjectId>();
    for (const attempt of attempts) {
      uniqueCustomers.set(attempt.customerId.toHexString(), attempt.customerId);
    }
    await Promise.all(
      [...uniqueCustomers.entries()].map(async ([id, customerObjectId]) => {
        const customer = await findUserById(customerObjectId);
        if (customer) customerById.set(id, customer);
      }),
    );
  }

  const data = options.includeCustomer
    ? attempts.map((attempt) =>
        toAdminPaymentAttemptDto(
          attempt,
          customerById.get(attempt.customerId.toHexString()),
        ),
      )
    : attempts.map(toPaymentAttemptDto);

  sendSuccess(res, data, {
    meta: {
      pagination: buildPaginationMeta(
        pagination!.page,
        pagination!.limit,
        total,
      ),
    },
  });
}

/**
 * POST /api/v1/bookings/:bookingId/payment-attempts
 *
 * FR-CUS-007, BR-PAY-001/002/006
 */
bookingPaymentAttemptsRouter.post(
  "/:bookingId/payment-attempts",
  requireAuth,
  requireRole("Customer"),
  paymentRateLimit,
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];

      assertAllowedBodyKeys(req.body, [], details);
      throwIfInvalid(details);

      const bookingId = parseObjectIdParam(req.params.bookingId, "bookingId");
      const customerId = getTrustedUserId(req);

      const booking = await findBookingByIdForCustomer(bookingId, customerId);

      if (!booking) {
        throw new ApiError(404, "NOT_FOUND", "Booking not found.");
      }

      if (!isBookingEligibleForPayment(booking)) {
        throw new ApiError(
          409,
          "CONFLICT",
          "Payment requires your own Confirmed, Completed booking with no verified successful payment.",
        );
      }

      if (booking.pricingSnapshot.currency !== "BDT") {
        throw new ApiError(
          409,
          "CONFLICT",
          "Stripe payment supports BDT bookings only.",
        );
      }

      const amountMinorUnits = parseBdtToMinorUnits(
        booking.pricingSnapshot.totalAmount.toString(),
      );
      if (amountMinorUnits === null) {
        throw new ApiError(
          409,
          "CONFLICT",
          "The booking amount is outside the supported Stripe BDT range.",
        );
      }

      const customer = await findUserById(customerId);
      const paymentProfile = resolvePaymentProfileContact(customer);
      if (!paymentProfile.ok) {
        throw new ApiError(
          409,
          "CONFLICT",
          paymentProfileIssueMessage(paymentProfile.issue),
        );
      }

      const returnUrlPolicy = getStripeReturnUrlPolicy();
      const successUrl = validateStripeReturnUrl(
        buildClientReturnUrl(booking._id, "returned"),
        "success URL",
        returnUrlPolicy,
      );
      const cancelUrl = validateStripeReturnUrl(
        buildClientReturnUrl(booking._id, "cancelled"),
        "cancel URL",
        returnUrlPolicy,
      );

      const idempotencyKey = getIdempotencyKey(req);
      const initiation = await initiateStripeCheckout({
        booking,
        customerId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        customerEmail: paymentProfile.email,
        amountMinorUnits,
        successUrl,
        cancelUrl,
      });

      sendSuccess(
        res,
        toInitiationResponse(initiation.attempt, initiation.descriptor),
        { status: initiation.reusedExisting ? 200 : 201 },
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/bookings/:bookingId/payment-attempts
 */
bookingPaymentAttemptsRouter.get(
  "/:bookingId/payment-attempts",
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

      await respondWithAttemptList(
        req,
        res,
        { bookingId },
        ["attemptStatus", "page", "limit"],
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/payment-attempts/:attemptId
 */
paymentAttemptsRouter.get(
  "/:attemptId",
  requireAuth,
  async (req, res, next) => {
    try {
      const attemptId = parseObjectIdParam(req.params.attemptId, "attemptId");

      const userId = getTrustedUserId(req);
      const role = req.auth!.trustedRole;

      const attempt =
        role === "Admin"
          ? await findPaymentAttemptById(attemptId)
          : role === "Customer"
            ? await findPaymentAttemptByIdForCustomer(attemptId, userId)
            : await findPaymentAttemptByIdForManager(attemptId, userId);

      if (!attempt) {
        throw new ApiError(404, "NOT_FOUND", "Payment attempt not found.");
      }

      if (role === "Admin") {
        const customer = await findUserById(attempt.customerId);
        sendSuccess(res, toAdminPaymentAttemptDto(attempt, customer));
        return;
      }

      sendSuccess(res, toPaymentAttemptDto(attempt));
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/customers/me/payment-attempts
 */
customerPaymentAttemptsRouter.get(
  "/payment-attempts",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      await respondWithAttemptList(
        req,
        res,
        {
          customerId: getTrustedUserId(req),
        },
        [
          "attemptStatus",
          "bookingId",
          "createdAtFrom",
          "createdAtTo",
          "page",
          "limit",
        ],
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/managers/me/payment-attempts
 */
managerPaymentAttemptsRouter.get(
  "/payment-attempts",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      await respondWithAttemptList(
        req,
        res,
        {
          managerId: getTrustedUserId(req),
        },
        [
          "attemptStatus",
          "bookingId",
          "customerId",
          "createdAtFrom",
          "createdAtTo",
          "page",
          "limit",
        ],
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/admin/payment-attempts
 */
adminPaymentAttemptsRouter.get(
  "/payment-attempts",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      await respondWithAttemptList(
        req,
        res,
        {},
        [
          "attemptStatus",
          "bookingId",
          "customerId",
          "managerId",
          "createdAtFrom",
          "createdAtTo",
          "page",
          "limit",
        ],
        { includeCustomer: true },
      );
    } catch (error) {
      next(error);
    }
  },
);
