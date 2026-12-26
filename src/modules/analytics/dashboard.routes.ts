import { Router } from "express";
import { buildPipelinesResult } from "../../data/aggregations.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import { sendSuccess } from "../../utils/http.js";
import { countBookings, listBookings } from "../bookings/booking.repository.js";
import { countPackages } from "../packages/package.repository.js";
import { toBookingDto } from "../shared/dto.js";
import { getTrustedUserId } from "../shared/validation.js";
import { countUsers } from "../users/user.repository.js";

export const customerDashboardRouter = Router();
export const managerDashboardRouter = Router();
export const adminDashboardRouter = Router();

/** GET /api/v1/customers/me/dashboard (FR-CUS-001, FR-ANL-001). */
customerDashboardRouter.get(
  "/dashboard",
  requireAuth,
  requireRole("Customer"),
  async (req, res, next) => {
    try {
      const customerId = getTrustedUserId(req);
      const bookingMatch = { customerId };
      const paymentMatch = { customerId };
      const [pipelines, recentBookings, totalBookings] = await Promise.all([
        buildPipelinesResult({ bookingMatch, paymentMatch }),
        listBookings({ filter: bookingMatch, pagination: { skip: 0, limit: 5 } }),
        countBookings(bookingMatch),
      ]);

      const countFor = (key: string): number =>
        pipelines.bookingStatusDistribution.find((bucket) => bucket.key === key)?.count ?? 0;
      const completedEvents =
        pipelines.eventProgressDistribution.find((bucket) => bucket.key === "Completed")?.count ?? 0;

      sendSuccess(res, {
        totalBookings,
        pendingRequests: countFor("Pending"),
        confirmedBookings: countFor("Confirmed"),
        completedEvents,
        totalAmountPaid: pipelines.revenueReceived,
        recentBookings: recentBookings.map(toBookingDto),
        bookingStatusDistribution: pipelines.bookingStatusDistribution,
        eventProgressDistribution: pipelines.eventProgressDistribution,
        monthlyRevenue: pipelines.monthlyRevenue,
      });
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/managers/me/dashboard (FR-MGR-001, FR-ANL-001/002). */
managerDashboardRouter.get(
  "/dashboard",
  requireAuth,
  requireRole("Catering Manager"),
  async (req, res, next) => {
    try {
      const managerId = getTrustedUserId(req);
      const bookingMatch = { managerId };
      const paymentMatch = { managerId };
      const [pipelines, totalPackages, totalBookingRequests, recentBookings] = await Promise.all([
        buildPipelinesResult({ bookingMatch, paymentMatch }),
        countPackages({ managerId }),
        countBookings(bookingMatch),
        listBookings({ filter: bookingMatch, pagination: { skip: 0, limit: 5 } }),
      ]);

      const countFor = (key: string): number =>
        pipelines.bookingStatusDistribution.find((bucket) => bucket.key === key)?.count ?? 0;
      const completedEvents =
        pipelines.eventProgressDistribution.find((bucket) => bucket.key === "Completed")?.count ?? 0;

      sendSuccess(res, {
        totalPackages,
        totalBookingRequests,
        confirmedBookings: countFor("Confirmed"),
        completedEvents,
        revenueReceived: pipelines.revenueReceived,
        completedBookingsAwaitingPayment: pipelines.awaitingPaymentCount,
        recentBookings: recentBookings.map(toBookingDto),
        paymentSummary: {
          revenueReceived: pipelines.revenueReceived,
          successfulTransactions: pipelines.successfulTransactions,
          failedAttempts: pipelines.failedAttemptsCount,
          attemptStatusDistribution: pipelines.attemptStatusDistribution,
        },
        bookingStatusDistribution: pipelines.bookingStatusDistribution,
        eventProgressDistribution: pipelines.eventProgressDistribution,
        monthlyRevenue: pipelines.monthlyRevenue,
        popularPackages: pipelines.popularPackages,
      });
    } catch (error) {
      next(error);
    }
  },
);

/** GET /api/v1/admin/dashboard (FR-ADM-001, FR-ANL-001/002). */
adminDashboardRouter.get(
  "/dashboard",
  requireAuth,
  requireRole("Admin"),
  async (_req, res, next) => {
    try {
      const [pipelines, totalCustomers, totalManagers, totalPackages, totalBookings] =
        await Promise.all([
          buildPipelinesResult({ includeManagerGrouping: true }),
          countUsers({ role: "Customer" }),
          countUsers({ role: "Catering Manager" }),
          countPackages(),
          countBookings(),
        ]);

      const totalCompletedEvents =
        pipelines.eventProgressDistribution.find((bucket) => bucket.key === "Completed")?.count ?? 0;

      sendSuccess(res, {
        totalCustomers,
        totalManagers,
        totalPackages,
        totalBookings,
        totalBookingsByManager: pipelines.totalBookingsByManager,
        totalCompletedEvents,
        revenueReceived: pipelines.revenueReceived,
        awaitingPaymentSummary: {
          count: pipelines.awaitingPaymentCount,
        },
        failedAttemptsSummary: {
          count: pipelines.failedAttemptsCount,
        },
        bookingStatusDistribution: pipelines.bookingStatusDistribution,
        eventProgressDistribution: pipelines.eventProgressDistribution,
        attemptStatusDistribution: pipelines.attemptStatusDistribution,
        monthlyRevenue: pipelines.monthlyRevenue,
        popularPackages: pipelines.popularPackages,
      });
    } catch (error) {
      next(error);
    }
  },
);
