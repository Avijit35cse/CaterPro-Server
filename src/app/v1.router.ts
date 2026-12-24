import { Router } from "express";
import {
  bookingsRouter,
  customerBookingsRouter,
  managerBookingsRouter,
  adminBookingsRouter,
} from "../modules/bookings/booking.routes.js";
import { categoryRouter, packageRouter } from "../modules/packages/catalog.routes.js";
import {
  adminPaymentAttemptsRouter,
  bookingPaymentAttemptsRouter,
  customerPaymentAttemptsRouter,
  managerPaymentAttemptsRouter,
  paymentAttemptsRouter,
} from "../modules/payments/payment.routes.js";
import { meRouter } from "../modules/users/me.routes.js";

export const v1Router = Router();

// Public catalog endpoints are mounted without requireAuth.
v1Router.use("/categories", categoryRouter);
v1Router.use("/packages", packageRouter);

// Identity context and domain module routers.
v1Router.use("/me", meRouter);
v1Router.use("/bookings", bookingPaymentAttemptsRouter, bookingsRouter);
v1Router.use("/payment-attempts", paymentAttemptsRouter);
v1Router.use("/customers/me", customerBookingsRouter, customerPaymentAttemptsRouter);
v1Router.use("/managers/me", managerBookingsRouter, managerPaymentAttemptsRouter);
v1Router.use("/admin", adminBookingsRouter, adminPaymentAttemptsRouter);
