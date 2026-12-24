import { randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import { getEnvironment } from "../../config/env.js";
import { callStripe, getStripeClient, getStripeSettlementConfig, toStripeSmallestUnit } from "../../lib/stripe.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { paymentRateLimit, webhookRateLimit } from "../../middlewares/rate-limit.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError, UpstreamServiceError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import {
  findBookingById,
  findBookingByIdForCustomer,
  findBookingByIdForManager,
} from "../bookings/booking.repository.js";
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
  listPaymentAttempts,
  markPendingPaymentAttemptFailedById,
  setStripeIdentifierById,
} from "./payment-attempt.repository.js";
import {
  PAYMENT_ATTEMPT_STATUSES,
  type PaymentAttemptDocument,
} from "./payment-attempt.types.js";
import {
  constructStripeEvent,
  processStripeEvent,
  refreshAttemptFromStripe,
} from "./payment-verification.service.js";

export const bookingPaymentAttemptsRouter = Router();
export const paymentAttemptsRouter = Router();
export const customerPaymentAttemptsRouter = Router();
export const managerPaymentAttemptsRouter = Router();
export const adminPaymentAttemptsRouter = Router();
export const stripeWebhookRouter = Router();

const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;
const idempotencyCache = new Map<string, { readonly attemptId: string; readonly expiresAt: number }>();

interface InitiationDescriptor {
  readonly checkoutUrl: string | null;
  readonly stripeSessionId: string;
  readonly settlementCurrency: string;
}

function getIdempotencyKey(req: Request): string | undefined {
  const raw = req.get("idempotency-key");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return /^[\w-]{8,128}$/.test(trimmed) ? trimmed : undefined;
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
  const createdAtFrom = parseIsoDate(req.query.createdAtFrom, "createdAtFrom", {}, details);
  const createdAtTo = parseIsoDate(req.query.createdAtTo, "createdAtTo", {}, details);
  throwIfInvalid(details);

  const conditions: MongoFilter<PaymentAttemptDocument>[] = [baseFilter];
  if (attemptStatus) conditions.push({ attemptStatus });
  if (bookingId) conditions.push({ bookingId });
  if (customerId) conditions.push({ customerId });
  if (managerId) conditions.push({ managerId });
  if (createdAtFrom || createdAtTo) {
    const createdAt: { $gte?: Date; $lte?: Date } = {};
    if (createdAtFrom) createdAt.$gte = createdAtFrom;
    if (createdAtTo) createdAt.$lte = createdAtTo;
    conditions.push({ createdAt });
  }

  const filter: MongoFilter<PaymentAttemptDocument> =
    conditions.length === 1 ? conditions[0]! : { $and: conditions };
  const [attempts, total] = await Promise.all([
    listPaymentAttempts({ filter, pagination: pagination!.options }),
    countPaymentAttempts(filter),
  ]);

  sendSuccess(res, attempts.map(toPaymentAttemptDto), {
    meta: {
      pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total),
    },
  });
}

async function initiateStripeCheckout(
  attemptId: ObjectId,
  internalTransactionId: string,
  bookingReference: string,
  bookingId: string,
  amountBdt: string,
  clientUrl: string,
): Promise<InitiationDescriptor> {
  const stripe = getStripeClient();
  if (!stripe) {
    throw new UpstreamServiceError("Stripe is not configured on this deployment.");
  }

  const settlement = getStripeSettlementConfig();
  const chargeAmount = toStripeSmallestUnit(amountBdt, settlement.amountMultiplier);
  const returnUrl = `${clientUrl}/dashboard/customer/bookings/${bookingId}`;
  const metadata = { internalTransactionId, bookingReference };

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: settlement.currency,
            unit_amount: chargeAmount,
            product_data: {
              name: `CaterPro booking ${bookingReference}`,
            },
          },
          quantity: 1,
        },
      ],
      client_reference_id: internalTransactionId,
      metadata,
      payment_intent_data: { metadata },
      success_url: `${returnUrl}?payment=returned`,
      cancel_url: `${returnUrl}?payment=cancelled`,
    });

    const updated = await setStripeIdentifierById(attemptId, session.id, new Date());
    if (!updated) {
      throw new UpstreamServiceError("The payment attempt is no longer pending.");
    }

    return {
      checkoutUrl: session.url,
      stripeSessionId: session.id,
      settlementCurrency: settlement.currency,
    };
  } catch (error) {
    if (error instanceof UpstreamServiceError) {
      await markPendingPaymentAttemptFailedById(attemptId, {
        failedAt: new Date(),
        updatedAt: new Date(),
        verificationEvent: {
          reason: "checkout_initiation_failed",
          processedAt: new Date().toISOString(),
        },
      });
      throw error;
    }
    throw new UpstreamServiceError("Stripe checkout could not be initiated.");
  }
}

/** POST /api/v1/bookings/:bookingId/payment-attempts (FR-CUS-007, BR-PAY-001/002/006). */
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
      if (
        booking.bookingStatus !== "Confirmed" ||
        booking.eventProgress !== "Completed" ||
        booking.bookingPaymentOutcome === "Paid"
      ) {
        throw new ApiError(
          409,
          "CONFLICT",
          "Payment requires your own Confirmed, Completed booking with no verified successful payment.",
        );
      }

      const idempotencyKey = getIdempotencyKey(req);
      const cacheKey = `${customerId.toHexString()}:${bookingId.toHexString()}:${idempotencyKey}`;
      if (idempotencyKey) {
        const cached = idempotencyCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          const existing = await findPaymentAttemptById(new ObjectId(cached.attemptId));
          if (existing && existing.attemptStatus === "Pending" && existing.stripeIdentifier) {
            const stripe = getStripeClient();
            if (stripe) {
              const session = await callStripe(() =>
                stripe.checkout.sessions.retrieve(existing.stripeIdentifier!),
              );
              sendSuccess(
                res,
                {
                  attemptId: existing._id.toHexString(),
                  internalTransactionId: existing.internalTransactionId,
                  amount: existing.amount.toString(),
                  currency: existing.currency,
                  provider: existing.provider,
                  attemptStatus: existing.attemptStatus,
                  paymentFlowDescriptor: {
                    checkoutUrl: session.url,
                    stripeSessionId: session.id,
                  },
                },
                { status: 200 },
              );
              return;
            }
          }
        } else {
          idempotencyCache.delete(cacheKey);
        }
      }

      const now = new Date();
      const internalTransactionId = `CPTX-${randomBytes(12).toString("hex")}`;
      const attempt = await createPaymentAttempt({
        internalTransactionId,
        bookingId: booking._id,
        customerId,
        managerId: booking.managerId,
        amount: booking.pricingSnapshot.totalAmount,
        currency: booking.pricingSnapshot.currency,
        provider: "Stripe",
        attemptStatus: "Pending",
        initiatedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      const descriptor = await initiateStripeCheckout(
        attempt._id,
        internalTransactionId,
        booking.bookingReference,
        booking._id.toHexString(),
        attempt.amount.toString(),
        getEnvironment().clientUrl,
      );

      if (idempotencyKey) {
        idempotencyCache.set(cacheKey, {
          attemptId: attempt._id.toHexString(),
          expiresAt: Date.now() + IDEMPOTENCY_WINDOW_MS,
        });
      }

      sendSuccess(
        res,
        {
          attemptId: attempt._id.toHexString(),
          internalTransactionId,
          amount: attempt.amount.toString(),
          currency: attempt.currency,
          provider: attempt.provider,
          attemptStatus: attempt.attemptStatus,
          paymentFlowDescriptor: {
            checkoutUrl: descriptor.checkoutUrl,
            stripeSessionId: descriptor.stripeSessionId,
            settlementCurrency: descriptor.settlementCurrency,
          },
        },
        { status: 201 },
      );
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/bookings/:bookingId/payment-attempts */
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

/** GET /api/v1/payment-attempts/:attemptId */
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

/** POST /api/v1/payment-attempts/:attemptId/verification (FR-PAY-006/007). */
paymentAttemptsRouter.post(
  "/:attemptId/verification",
  requireAuth,
  requireRole("Customer"),
  paymentRateLimit,
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedBodyKeys(req.body, [], details);
      throwIfInvalid(details);

      const attemptId = parseObjectIdParam(req.params.attemptId, "attemptId");
      const customerId = getTrustedUserId(req);
      const attempt = await findPaymentAttemptByIdForCustomer(attemptId, customerId);

      if (!attempt) {
        throw new ApiError(404, "NOT_FOUND", "Payment attempt not found.");
      }
      if (attempt.attemptStatus === "Failed") {
        throw new ApiError(
          409,
          "CONFLICT",
          "This payment attempt failed. Start a new payment attempt for the booking.",
        );
      }

      const refreshed = await refreshAttemptFromStripe(attempt);
      const booking = await findBookingByIdForCustomer(refreshed.bookingId, customerId);

      sendSuccess(res, {
        attemptId: refreshed._id.toHexString(),
        attemptStatus: refreshed.attemptStatus,
        bookingPaymentOutcome: booking?.bookingPaymentOutcome ?? "Awaiting Payment",
        ...(refreshed.verifiedAt ? { verifiedAt: refreshed.verifiedAt.toISOString() } : {}),
      });
    } catch (error) {
      next(error);
    }
  },
);

customerPaymentAttemptsRouter.get(
  "/payment-attempts",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      await respondWithAttemptList(
        req,
        res,
        { customerId: getTrustedUserId(req) },
        ["attemptStatus", "bookingId", "createdAtFrom", "createdAtTo", "page", "limit"],
      );
    } catch (error) {
      next(error);
    }
  },
);

managerPaymentAttemptsRouter.get(
  "/payment-attempts",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      await respondWithAttemptList(
        req,
        res,
        { managerId: getTrustedUserId(req) },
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

/** POST /api/v1/webhooks/stripe (provider-authenticated, no user JWT). */
stripeWebhookRouter.post("/", webhookRateLimit, async (req, res, next) => {
  try {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    const event = constructStripeEvent(rawBody, req.get("stripe-signature"));
    await processStripeEvent(event);
    sendSuccess(res, { received: true });
  } catch (error) {
    next(error);
  }
});
