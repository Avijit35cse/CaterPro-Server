
import { randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import type { MongoFilter } from "../../data/mongo-types.js";
import { getEnvironment } from "../../config/env.js";
import {
  createSSLCommerzSession,
  parseBdtToPoisha,
} from "../../lib/sslcommerz.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import {
  paymentRateLimit,
  webhookRateLimit,
} from "../../middlewares/rate-limit.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import {
  ApiError,
  rewrapUpstreamServiceError,
  UpstreamServiceError,
  type UpstreamServiceStage,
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
  appendPendingPaymentAttemptEventById,
  countPaymentAttempts,
  createPaymentAttempt,
  findPaymentAttemptById,
  findPaymentAttemptByIdForCustomer,
  findPaymentAttemptByIdForManager,
  findPaymentAttemptByInternalTransactionId,
  listPaymentAttempts,
  setProviderSessionIdById,
} from "./payment-attempt.repository.js";
import {
  PAYMENT_ATTEMPT_STATUSES,
  type PaymentAttemptDocument,
} from "./payment-attempt.types.js";
import {
  isBookingEligibleForPayment,
  paymentProfileIssueMessage,
  resolvePaymentProfileContact,
} from "./payment-rules.js";
import {
  processSSLCommerzNotification,
  refreshAttemptFromSSLCommerz,
  type SSLCommerzNotificationChannel,
} from "./payment-verification.service.js";

export const bookingPaymentAttemptsRouter = Router();
export const paymentAttemptsRouter = Router();
export const customerPaymentAttemptsRouter = Router();
export const managerPaymentAttemptsRouter = Router();
export const adminPaymentAttemptsRouter = Router();
export const sslCommerzWebhookRouter = Router();

const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;

interface CachedCheckoutSession {
  readonly attemptId: string;
  readonly checkoutUrl: string;
  readonly providerSessionId: string;
  readonly expiresAt: number;
}

const idempotencyCache = new Map<string, CachedCheckoutSession>();

interface InitiationDescriptor {
  readonly checkoutUrl: string;
  readonly providerSessionId: string;
}

function getIdempotencyKey(req: Request): string | undefined {
  const raw = req.get("idempotency-key");

  if (!raw) return undefined;

  const trimmed = raw.trim();

  return /^[\w-]{8,128}$/.test(trimmed)
    ? trimmed
    : undefined;
}

function getCallbackBaseUrl(): string {
  const environment = getEnvironment();

  const baseUrl =
    environment.sslCommerzCallbackBaseUrl ??
    environment.betterAuthUrl;

  if (
    environment.sslCommerzIsLive &&
    !baseUrl.startsWith("https://")
  ) {
    throw new UpstreamServiceError(
      "SSLCommerz Live requires an HTTPS callback base URL.",
      {
        code: "INVALID_INPUT",
        stage: "payment.callback_build",
      },
    );
  }

  return baseUrl;
}

function buildCallbackUrl(
  channel: SSLCommerzNotificationChannel,
  attemptId: string,
): string {
  const url = new URL(
    `/api/v1/webhooks/sslcommerz/${channel}`,
    getCallbackBaseUrl(),
  );

  url.searchParams.set("attemptId", attemptId);

  return url.toString();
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

  const conditions: MongoFilter<PaymentAttemptDocument>[] = [
    baseFilter,
  ];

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
    conditions.length === 1
      ? conditions[0]!
      : { $and: conditions };

  const [attempts, total] = await Promise.all([
    listPaymentAttempts({
      filter,
      pagination: pagination!.options,
    }),
    countPaymentAttempts(filter),
  ]);

  sendSuccess(
    res,
    attempts.map(toPaymentAttemptDto),
    {
      meta: {
        pagination: buildPaginationMeta(
          pagination!.page,
          pagination!.limit,
          total,
        ),
      },
    },
  );
}

async function initiateSSLCommerzCheckout(
  attemptId: ObjectId,
  internalTransactionId: string,
  bookingReference: string,
  amountBdt: string,
  customerId: ObjectId,
): Promise<InitiationDescriptor> {
  const customer = await findUserById(customerId);
  const paymentProfile = resolvePaymentProfileContact(customer);

  if (!paymentProfile.ok) {
    throw new ApiError(
      409,
      "CONFLICT",
      paymentProfileIssueMessage(paymentProfile.issue),
    );
  }

  const startedAt = Date.now();
  let failureStage: UpstreamServiceStage = "payment.callback_build";

  try {
    const successUrl = buildCallbackUrl(
      "success",
      attemptId.toHexString(),
    );
    const failUrl = buildCallbackUrl(
      "fail",
      attemptId.toHexString(),
    );
    const cancelUrl = buildCallbackUrl(
      "cancel",
      attemptId.toHexString(),
    );
    const ipnUrl = buildCallbackUrl(
      "ipn",
      attemptId.toHexString(),
    );

    failureStage = "payment.checkout_init";
    const session = await createSSLCommerzSession({
      transactionId: internalTransactionId,
      bookingReference,
      amount: amountBdt,
      currency: "BDT",
      customer: {
        name: customer?.name ?? "CaterPro Customer",
        email: paymentProfile.email,
        phone: paymentProfile.contactNumber,
        ...(customer?.profile?.address
          ? { address: customer.profile.address }
          : {}),
      },
      productName: `CaterPro booking ${bookingReference}`,
      successUrl,
      failUrl,
      cancelUrl,
      ipnUrl,
    });

    failureStage = "payment.session_persist";
    const updated = await setProviderSessionIdById(
      attemptId,
      session.sessionKey,
      new Date(),
    );

    if (!updated) {
      throw new UpstreamServiceError(
        "The payment attempt is no longer pending.",
        {
          code: "PERSISTENCE_FAILED",
          stage: "payment.session_persist",
          elapsedMs: Math.max(0, Date.now() - startedAt),
        },
      );
    }

    return {
      checkoutUrl: session.checkoutUrl,
      providerSessionId: session.sessionKey,
    };
  } catch (error) {
    /*
     * IMPORTANT:
     * Do not mark the attempt Failed here.
     *
     * The provider may have created a checkout session even when
     * the response was lost or local persistence failed.
     *
     * The attempt remains Pending until provider-side verification
     * establishes its actual outcome.
     */
    if (error instanceof ApiError) {
      throw error;
    }

    if (error instanceof UpstreamServiceError) {
      throw rewrapUpstreamServiceError(
        error,
        "SSLCommerz checkout could not be confirmed. The payment attempt remains pending until its status is verified.",
      );
    }

    throw new UpstreamServiceError(
      "SSLCommerz checkout could not be confirmed. The payment attempt remains pending until its status is verified.",
      {
        code:
          failureStage === "payment.session_persist"
            ? "PERSISTENCE_FAILED"
            : failureStage === "payment.callback_build"
              ? "INVALID_INPUT"
              : "UNKNOWN",
        stage: failureStage,
        errorName: error instanceof Error ? error.name : undefined,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      },
    );
  }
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

      const bookingId = parseObjectIdParam(
        req.params.bookingId,
        "bookingId",
      );

      const customerId = getTrustedUserId(req);

      const booking = await findBookingByIdForCustomer(
        bookingId,
        customerId,
      );

      if (!booking) {
        throw new ApiError(
          404,
          "NOT_FOUND",
          "Booking not found.",
        );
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
          "SSLCommerz payment supports BDT bookings only.",
        );
      }

      const idempotencyKey = getIdempotencyKey(req);

      const cacheKey =
        `${customerId.toHexString()}:` +
        `${bookingId.toHexString()}:` +
        `${idempotencyKey}`;

      if (idempotencyKey) {
        const cached = idempotencyCache.get(cacheKey);

        if (cached && cached.expiresAt > Date.now()) {
          const existing = await findPaymentAttemptById(
            new ObjectId(cached.attemptId),
          );

          if (
            existing &&
            existing.attemptStatus === "Pending" &&
            existing.providerSessionId
          ) {
            sendSuccess(
              res,
              {
                attemptId: existing._id.toHexString(),
                internalTransactionId:
                  existing.internalTransactionId,
                amount: existing.amount.toString(),
                currency: existing.currency,
                provider: existing.provider,
                attemptStatus: existing.attemptStatus,
                paymentFlowDescriptor: {
                  checkoutUrl: cached.checkoutUrl,
                  providerSessionId: cached.providerSessionId,
                },
              },
              { status: 200 },
            );

            return;
          }

          idempotencyCache.delete(cacheKey);
        } else if (cached) {
          idempotencyCache.delete(cacheKey);
        }
      }

      if (parseBdtToPoisha(booking.pricingSnapshot.totalAmount.toString()) === null) {
        throw new ApiError(
          409,
          "CONFLICT",
          "The booking amount is outside the supported SSLCommerz BDT range.",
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

      const now = new Date();

      const internalTransactionId =
        `CPTX-${randomBytes(12).toString("hex")}`;

      const attempt = await createPaymentAttempt({
        internalTransactionId,
        bookingId: booking._id,
        customerId,
        managerId: booking.managerId,
        amount: booking.pricingSnapshot.totalAmount,
        currency: booking.pricingSnapshot.currency,
        provider: "SSLCommerz",
        attemptStatus: "Pending",
        initiatedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      const descriptor = await initiateSSLCommerzCheckout(
        attempt._id,
        internalTransactionId,
        booking.bookingReference,
        attempt.amount.toString(),
        customerId,
      );

      if (idempotencyKey) {
        idempotencyCache.set(cacheKey, {
          attemptId: attempt._id.toHexString(),
          checkoutUrl: descriptor.checkoutUrl,
          providerSessionId: descriptor.providerSessionId,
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
          paymentFlowDescriptor: descriptor,
        },
        { status: 201 },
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
      const bookingId = parseObjectIdParam(
        req.params.bookingId,
        "bookingId",
      );

      const userId = getTrustedUserId(req);
      const role = req.auth!.trustedRole;

      const booking =
        role === "Admin"
          ? await findBookingById(bookingId)
          : role === "Customer"
            ? await findBookingByIdForCustomer(
                bookingId,
                userId,
              )
            : await findBookingByIdForManager(
                bookingId,
                userId,
              );

      if (!booking) {
        throw new ApiError(
          404,
          "NOT_FOUND",
          "Booking not found.",
        );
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
      const attemptId = parseObjectIdParam(
        req.params.attemptId,
        "attemptId",
      );

      const userId = getTrustedUserId(req);
      const role = req.auth!.trustedRole;

      const attempt =
        role === "Admin"
          ? await findPaymentAttemptById(attemptId)
          : role === "Customer"
            ? await findPaymentAttemptByIdForCustomer(
                attemptId,
                userId,
              )
            : await findPaymentAttemptByIdForManager(
                attemptId,
                userId,
              );

      if (!attempt) {
        throw new ApiError(
          404,
          "NOT_FOUND",
          "Payment attempt not found.",
        );
      }

      sendSuccess(res, toPaymentAttemptDto(attempt));
    } catch (error) {
      next(error);
    }
  },
);

/**
 * POST /api/v1/payment-attempts/:attemptId/verification
 *
 * FR-PAY-006/007
 */
paymentAttemptsRouter.post(
  "/:attemptId/verification",
  requireAuth,
  requireRole("Customer"),
  paymentRateLimit,
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];

      assertAllowedBodyKeys(
        req.body,
        ["validationId"],
        details,
      );

      const validationId = req.body?.validationId;

      if (
        validationId !== undefined &&
        (
          typeof validationId !== "string" ||
          !/^\S{1,100}$/.test(validationId.trim())
        )
      ) {
        details.push({
          field: "validationId",
          message:
            "Must be a provider validation reference of up to 100 characters.",
        });
      }

      throwIfInvalid(details);

      const attemptId = parseObjectIdParam(
        req.params.attemptId,
        "attemptId",
      );

      const customerId = getTrustedUserId(req);

      const attempt = await findPaymentAttemptByIdForCustomer(
        attemptId,
        customerId,
      );

      if (!attempt) {
        throw new ApiError(
          404,
          "NOT_FOUND",
          "Payment attempt not found.",
        );
      }

      if (attempt.attemptStatus === "Failed") {
        throw new ApiError(
          409,
          "CONFLICT",
          "This payment attempt failed. Start a new payment attempt for the booking.",
        );
      }

      const refreshed = await refreshAttemptFromSSLCommerz(
        attempt,
        typeof validationId === "string"
          ? validationId.trim()
          : undefined,
      );

      const booking = await findBookingByIdForCustomer(
        refreshed.bookingId,
        customerId,
      );

      sendSuccess(res, {
        attemptId: refreshed._id.toHexString(),
        attemptStatus: refreshed.attemptStatus,
        bookingPaymentOutcome:
          booking?.bookingPaymentOutcome ?? "Awaiting Payment",
        ...(refreshed.verifiedAt
          ? {
              verifiedAt: refreshed.verifiedAt.toISOString(),
            }
          : {}),
      });
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/v1/customer/payment-attempts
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
 * GET /api/v1/manager/payment-attempts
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

/**
 * Builds a fixed frontend redirect URL.
 * No callback-supplied redirect URL is accepted.
 */
function bookingRedirectUrl(
  bookingId: ObjectId | undefined,
  paymentStatus: "returned" | "failed" | "review",
): string {
  const clientUrl = getEnvironment().clientUrl;

  const path = bookingId
    ? `/dashboard/customer/bookings/${bookingId.toHexString()}`
    : "/dashboard/customer/bookings";

  const url = new URL(path, clientUrl);

  url.searchParams.set("payment", paymentStatus);

  return url.toString();
}

/**
 * Resolves an attempt from untrusted notification hints.
 *
 * This function is used only for audit/redirect context.
 * It must never be used as proof of payment.
 */
async function findAttemptFromNotificationHint(
  req: Request,
) {
  const tranId = req.body?.tran_id;

  if (
    typeof tranId === "string" &&
    /^\S{1,64}$/.test(tranId.trim())
  ) {
    const byTranId =
      await findPaymentAttemptByInternalTransactionId(
        tranId.trim(),
      );

    if (byTranId) return byTranId;
  }

  const attemptId = req.query.attemptId;

  if (
    typeof attemptId === "string" &&
    ObjectId.isValid(attemptId)
  ) {
    return findPaymentAttemptById(
      new ObjectId(attemptId),
    );
  }

  return null;
}

/**
 * Unverified callbacks are audit-only.
 *
 * A fail/cancel/IPN callback without val_id cannot change
 * a Pending payment attempt to Failed.
 */
async function recordUnverifiedNotification(
  req: Request,
  channel: SSLCommerzNotificationChannel,
): Promise<ObjectId | undefined> {
  const attempt = await findAttemptFromNotificationHint(req);

  if (!attempt) return undefined;

  const now = new Date();

  await appendPendingPaymentAttemptEventById(
    attempt._id,
    {
      eventType: "sslcommerz_unverified_notification_received",
      channel,
      ...(typeof req.body?.tran_id === "string"
        ? {
            receivedTranId: req.body.tran_id.slice(0, 64),
          }
        : {}),
      processedAt: now.toISOString(),
      statusChanged: false,
    },
    now,
  );

  return attempt.bookingId;
}

/**
 * Maps the actual backend-verified result to a frontend redirect state.
 */
function getRedirectStatus(
  outcome:
    | "settled"
    | "already_paid"
    | "failed"
    | "risk_review",
): "returned" | "failed" | "review" {
  switch (outcome) {
    case "failed":
      return "failed";

    case "risk_review":
      return "review";

    case "settled":
    case "already_paid":
      return "returned";
  }
}

/**
 * Browser-facing SSLCommerz success callback.
 *
 * Payment settlement happens only after server-side provider validation.
 */
sslCommerzWebhookRouter.post(
  "/success",
  webhookRateLimit,
  async (req, res, next) => {
    try {
      const result = await processSSLCommerzNotification(
        req.body ?? {},
        "success",
      );

      res.redirect(
        303,
        bookingRedirectUrl(
          result.bookingId,
          getRedirectStatus(result.outcome),
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Browser-facing fail callback.
 *
 * A callback without val_id is unverified and audit-only.
 * A callback with val_id is checked directly with SSLCommerz.
 */
sslCommerzWebhookRouter.post(
  "/fail",
  webhookRateLimit,
  async (req, res, next) => {
    try {
      let bookingId: ObjectId | undefined;
      let status: "returned" | "failed" | "review" =
        "returned";

      if (
        typeof req.body?.val_id === "string" &&
        req.body.val_id.trim()
      ) {
        const result = await processSSLCommerzNotification(
          req.body,
          "fail",
        );

        bookingId = result.bookingId;
        status = getRedirectStatus(result.outcome);
      } else {
        bookingId = await recordUnverifiedNotification(
          req,
          "fail",
        );
      }

      res.redirect(
        303,
        bookingRedirectUrl(bookingId, status),
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Browser-facing cancel callback.
 *
 * A callback without val_id is not proof of cancellation.
 */
sslCommerzWebhookRouter.post(
  "/cancel",
  webhookRateLimit,
  async (req, res, next) => {
    try {
      let bookingId: ObjectId | undefined;
      let status: "returned" | "failed" | "review" =
        "returned";

      if (
        typeof req.body?.val_id === "string" &&
        req.body.val_id.trim()
      ) {
        const result = await processSSLCommerzNotification(
          req.body,
          "cancel",
        );

        bookingId = result.bookingId;
        status = getRedirectStatus(result.outcome);
      } else {
        bookingId = await recordUnverifiedNotification(
          req,
          "cancel",
        );
      }

      res.redirect(
        303,
        bookingRedirectUrl(bookingId, status),
      );
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Server-to-server SSLCommerz IPN.
 *
 * Only a provider-validated response can change payment state.
 */
sslCommerzWebhookRouter.post(
  "/ipn",
  webhookRateLimit,
  async (req, res, next) => {
    try {
      if (
        typeof req.body?.val_id === "string" &&
        req.body.val_id.trim()
      ) {
        await processSSLCommerzNotification(
          req.body,
          "ipn",
        );
      } else {
        await recordUnverifiedNotification(
          req,
          "ipn",
        );
      }

      sendSuccess(res, {
        received: true,
      });
    } catch (error) {
      next(error);
    }
  },
);
