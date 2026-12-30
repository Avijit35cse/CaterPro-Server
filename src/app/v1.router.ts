import { Router } from "express";
import {
  adminDashboardRouter,
  customerDashboardRouter,
  managerDashboardRouter,
} from "../modules/analytics/dashboard.routes.js";
import { aiRouter } from "../modules/ai/ai.routes.js";
import {
  bookingsRouter,
  customerBookingsRouter,
  managerBookingsRouter,
  adminBookingsRouter,
} from "../modules/bookings/booking.routes.js";
import {
  adminBookingIssuesRouter,
  bookingIssuesRouter,
} from "../modules/booking-issues/booking-issue.routes.js";
import { adminCategoriesRouter, adminPackagesRouter } from "../modules/packages/admin-catalog.routes.js";
import { categoryRouter, packageRouter } from "../modules/packages/catalog.routes.js";
import { managerPackagesRouter } from "../modules/packages/manager-package.routes.js";
import { contactRouter } from "../modules/contact/contact.routes.js";
import { wishlistRouter } from "../modules/wishlist/wishlist.routes.js";
import {
  adminPaymentAttemptsRouter,
  bookingPaymentAttemptsRouter,
  customerPaymentAttemptsRouter,
  managerPaymentAttemptsRouter,
  paymentAttemptsRouter,
} from "../modules/payments/payment.routes.js";
import { notificationsRouter } from "../modules/notifications/notification.routes.js";
import { bookingReviewsRouter } from "../modules/reviews/review.routes.js";
import {
  adminTestimonialsRouter,
  testimonialRouter,
} from "../modules/testimonials/testimonial.routes.js";
import { adminAccessRequestsRouter, adminUsersRouter } from "../modules/users/admin-users.routes.js";
import { managerAccessRequestsRouter } from "../modules/users/manager-access-request.routes.js";
import { meRouter } from "../modules/users/me.routes.js";
import { customerProfileRouter, managerProfileRouter } from "../modules/users/profile.routes.js";

export const v1Router = Router();

// The Stripe webhook is mounted in app.ts before express.json() so signature
// verification receives the raw request body.

// Public catalog endpoints are mounted without requireAuth.
v1Router.use("/categories", categoryRouter);
v1Router.use("/packages", packageRouter);
v1Router.use("/testimonials", testimonialRouter);
v1Router.use("/contact-messages", contactRouter);

// Identity context and domain module routers.
v1Router.use("/me", meRouter);
v1Router.use(
  "/bookings",
  bookingPaymentAttemptsRouter,
  bookingReviewsRouter,
  bookingIssuesRouter,
  bookingsRouter,
);
v1Router.use("/payment-attempts", paymentAttemptsRouter);
v1Router.use("/customers/me/wishlist", wishlistRouter);
v1Router.use("/notifications", notificationsRouter);
v1Router.use("/manager-access-requests", managerAccessRequestsRouter);
v1Router.use("/ai", aiRouter);
v1Router.use(
  "/customers/me",
  customerDashboardRouter,
  customerProfileRouter,
  customerBookingsRouter,
  customerPaymentAttemptsRouter,
);
v1Router.use(
  "/managers/me",
  managerDashboardRouter,
  managerProfileRouter,
  managerPackagesRouter,
  managerBookingsRouter,
  managerPaymentAttemptsRouter,
);
v1Router.use(
  "/admin",
  adminDashboardRouter,
  adminBookingsRouter,
  adminBookingIssuesRouter,
  adminPaymentAttemptsRouter,
  adminCategoriesRouter,
  adminPackagesRouter,
  adminAccessRequestsRouter,
  adminUsersRouter,
  adminTestimonialsRouter,
);
