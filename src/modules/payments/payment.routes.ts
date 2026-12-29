import { randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import { getEnvironment } from "../../config/env.js";
import {
  createStripeCheckoutSession,
  getStripeReturnUrlPolicy,
  parseBdtToMinorUnits,
  validateStripeReturnUrl,
} from "../../lib/stripe.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { paymentRateLimit } from "../../middlewares/rate-limit.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import {
  ApiError,
  UpstreamServiceError,
} from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import {
  findBookingById,
  findBookingByIdForCustomer,
  findBookingByIdForManager,
} from "../bookings/booking.repository.js";
import { findUserById } from "../users/user.repository.js";
import { toPaymentAttemptDto } from "../shared/dto.js";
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
  createPaymentAttempt,
  findPaymentAttemptById,
  findPaymentAttemptByIdForCustomer,
  findPaymentAttemptByIdForManager,
  findPaymentAttemptByIdempotencyKey,
  findPendingStripePaymentAttemptByBookingId,
  listPaymentAttempts,
  setProviderCheckoutSessionById,
} from "./payment-attempt.repository.js";
import {
  ACTIVE_PAYMENT_PROVIDER,
  PAYMENT_ATTEMPT_STATUSES,
  type PaymentAttemptDocument,
  type StoredPaymentAttemptDocument,
} from "./payment-attempt.types.js";
import {
  isBookingEligibleForPayment,
  isReusablePendingStripeAttempt,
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

  sendSuccess(res, attempts.map(toPaymentAttemptDto), {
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
      let attempt: StoredPaymentAttemptDocument | null = null;
      let reusedExisting = false;

      if (idempotencyKey) {
        attempt = await findPaymentAttemptByIdempotencyKey(
          customerId,
          bookingId,
          idempotencyKey,
        );
        if (attempt) reusedExisting = true;
      }

      if (!attempt) {
        const pendingAttempt =
          await findPendingStripePaymentAttemptByBookingId(bookingId);
        if (
          pendingAttempt &&
          isReusablePendingStripeAttempt(pendingAttempt, bookingId)
        ) {
          attempt = pendingAttempt;
          reusedExisting = true;
        }
      }

      if (!attempt) {
        const now = new Date();
        const internalTransactionId = `CPTX-${randomBytes(12).toString("hex")}`;

        try {
          attempt = await createPaymentAttempt({
            internalTransactionId,
            bookingId: booking._id,
            customerId,
            managerId: booking.managerId,
            amount: booking.pricingSnapshot.totalAmount,
            currency: booking.pricingSnapshot.currency,
            provider: ACTIVE_PAYMENT_PROVIDER,
            attemptStatus: "Pending",
            initiatedAt: now,
            createdAt: now,
            updatedAt: now,
            ...(idempotencyKey ? { initiationIdempotencyKey: idempotencyKey } : {}),
          });
        } catch (error) {
          if (isDuplicateKeyError(error)) {
            let existing: StoredPaymentAttemptDocument | null = null;
            if (idempotencyKey) {
              existing = await findPaymentAttemptByIdempotencyKey(
                customerId,
                bookingId,
                idempotencyKey,
              );
            }
            if (!existing) {
              existing =
                await findPendingStripePaymentAttemptByBookingId(bookingId);
            }
            if (!existing) throw error;
            attempt = existing;
            reusedExisting = true;
          } else {
            throw error;
          }
        }
      }

      if (!attempt) {
        throw new ApiError(
          409,
          "CONFLICT",
          "The payment attempt could not be created.",
        );
      }

      if (attempt.provider !== ACTIVE_PAYMENT_PROVIDER) {
        throw new ApiError(
          409,
          "CONFLICT",
          "This payment attempt is not eligible for Stripe checkout.",
        );
      }

      if (attempt.attemptStatus !== "Pending") {
        throw new ApiError(
          409,
          "CONFLICT",
          "This payment attempt is no longer pending.",
        );
      }

      if (attempt.providerSessionId && attempt.checkoutUrl) {
        sendSuccess(
          res,
          toInitiationResponse(attempt, {
            checkoutUrl: attempt.checkoutUrl,
            providerSessionId: attempt.providerSessionId,
          }),
          { status: 200 },
        );
        return;
      }

      const attemptAmountMinorUnits = parseBdtToMinorUnits(
        attempt.amount.toString(),
      );
      if (attemptAmountMinorUnits === null) {
        throw new ApiError(
          409,
          "CONFLICT",
          "The payment attempt amount is outside the supported Stripe BDT range.",
        );
      }

      const stripeSession = await createStripeCheckoutSession(
        {
          attemptId: attempt._id.toHexString(),
          internalTransactionId: attempt.internalTransactionId,
          bookingId: booking._id.toHexString(),
          bookingReference: booking.bookingReference,
          customerId: customerId.toHexString(),
          managerId: booking.managerId.toHexString(),
          amountMinorUnits: attemptAmountMinorUnits,
          customerEmail: paymentProfile.email,
          successUrl,
          cancelUrl,
        },
        undefined,
        returnUrlPolicy,
      );
      const descriptor: InitiationDescriptor = {
        checkoutUrl: stripeSession.checkoutUrl,
        providerSessionId: stripeSession.sessionId,
      };

      const updated = await setProviderCheckoutSessionById(
        attempt._id,
        descriptor.providerSessionId,
        descriptor.checkoutUrl,
        new Date(),
      );

      if (!updated) {
        throw new UpstreamServiceError(
          "The payment attempt is no longer pending.",
          {
            code: "PERSISTENCE_FAILED",
            stage: "payment.session_persist",
          },
        );
      }

      sendSuccess(res, toInitiationResponse(updated, descriptor), {
        status: reusedExisting ? 200 : 201,
      });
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
      );
    } catch (error) {
      next(error);
    }
  },
);
