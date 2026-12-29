
import cors from "cors";
import express, { type Express } from "express";
import { getEnvironment } from "../config/env.js";
import { getAuth } from "../lib/auth.js";
import { errorHandler } from "../middlewares/errorHandler.js";
import { notFoundHandler } from "../middlewares/notFound.js";
import { requestContext } from "../middlewares/requestContext.js";
import { stripeWebhookRouter } from "../modules/payments/stripe-webhook.routes.js";
import { registerRoutes } from "./routes.js";
import { toNodeHandler } from "better-auth/node";

export function createApp(): Express {
  const app = express();
  const environment = getEnvironment();

  app.disable("x-powered-by");

  app.use(
    cors({
      origin: environment.clientUrl,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Idempotency-Key",
      ],
    }),
  );

  app.use(requestContext);

  // Stripe signature verification requires the exact raw request body.
  // Mount the webhook route before global express.json().
  app.use(
    "/api/v1/webhooks/stripe",
    express.raw({ type: "application/json", limit: "256kb" }),
    stripeWebhookRouter,
  );

  // Better Auth must receive the original request body.
  // Therefore, mount it before express.json().
  app.all("/api/auth/*splat", toNodeHandler(getAuth()));

  app.use(express.json({ limit: "10mb" }));

  registerRoutes(app);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
