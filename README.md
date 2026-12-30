# CaterPro — Server

CaterPro is a catering marketplace that connects customers with approved catering businesses. This repository contains the CaterPro backend API: an Express 5 + TypeScript + MongoDB service that provides authentication and role-based access control, catalog management, booking and event lifecycle handling, Stripe Checkout payment processing, in-app notifications, reviews, analytics aggregations, ImgBB category image upload, and the Gemini-powered CaterPro Assistant endpoint.

> **Documentation scope:** This README documents the repository implementation and required configuration. It does not claim that production runtime behavior, hosting settings, external provider integrations, or deployed flows have been verified. Deployment configuration must be confirmed in the hosting/provider dashboards.

## Production URL

- **Server:** https://caterpro-server-6nlg.onrender.com
- **Client:** https://cater-pro-client-tau.vercel.app

These are the configured production endpoints. They are listed for reference only; Vercel/Render dashboard configuration and live behavior require independent verification.

## Architecture

```text
HTTP request
  -> Express app (src/app/app.ts)
     -> CORS (CLIENT_URL origin, credentials enabled)
     -> requestContext middleware
     -> Stripe webhook POST /api/v1/webhooks/stripe (express.raw, mounted before express.json)
     -> Better Auth handler at /api/auth/* (mounted before express.json)
     -> express.json({ limit: "10mb" })
     -> /api/health (health router)
     -> /api/v1 (v1Router, src/app/v1.router.ts)
        -> module routers with validation/auth/role middleware
           -> repository/service functions
              -> MongoDB (database name: CaterPro)
     -> notFound / centralized error handler
```

**Startup sequence** (`src/index.ts`): load environment -> connect to MongoDB -> initialize approved MongoDB indexes (`src/config/indexes.ts`) -> initialize Better Auth using the shared MongoDB connection -> create Express app -> listen on the configured port. SIGINT/SIGTERM trigger graceful HTTP server and MongoDB shutdown.

**Source layout**

```text
src/
  app/            Express app, root routes, /api/v1 router composition
  config/         Environment validation, MongoDB connection, indexes, collection names
  data/           Aggregation pipelines, transaction helper, pagination, BSON/error helpers
  lib/            Better Auth configuration, Stripe server client
  middlewares/    Authentication, authorization, rate limiting, request context, errors
  modules/        Domain modules: ai, analytics, bookings, health, notifications,
                  packages, payments, reviews, shared, users
  types/          Express request augmentation and domain types
  utils/          API error, HTTP response helpers
scripts/          Operational/development utilities (not part of server startup)
tests/            Node test runner suites (*.test.ts via tsx)
```

## Technology stack and dependencies

Actual dependencies from `package.json` (ESM project, `"type": "module"`):

**Runtime dependencies**

| Package | Version | Role |
|---|---|---|
| `express` | ^5.1.0 | HTTP server and routing |
| `mongodb` | ^7.10.1 | MongoDB driver, sessions/transactions, aggregation |
| `better-auth` | ^1.7.31 | Authentication (email/password, optional Google OAuth, JWT plugin) |
| `@better-auth/mongo-adapter` | ^1.7.31 | Better Auth MongoDB persistence adapter |
| `jose` | ^6.3.1 | JWT verification/JWKS handling in Express middleware |
| `@google/genai` | ^3.12.0 | Gemini client for CaterPro Assistant |
| `stripe` | ^23.4.0 | Official Stripe Node.js SDK for Checkout Sessions and webhook signature verification |
| `cors` | ^2.8.6 | CORS configuration for the configured Client origin |
| `dotenv` | ^18.0.10 | Loads local `.env` into `process.env` |

Stripe is the only active payment provider and is integrated through the official SDK in `src/lib/stripe.ts`. Historical SSLCommerz payment attempts remain readable from MongoDB but no SSLCommerz SDK, callback, IPN, or initiation code is active.

**Dev dependencies:** `typescript` ^5.9.3, `tsx` ^4.21.0, `eslint` ^10.0.0, `@eslint/js` ^10.0.1, `typescript-eslint` ^8.57.0, `globals` ^16.0.0, `@types/node` ^24.0.0, `@types/express` ^5.0.6, `@types/cors` ^2.8.19.

**Engines:** `package.json` does not declare a Node.js `engines` range. Use a current Node.js LTS release compatible with the dependencies and native `fetch`/`FormData`/`AbortSignal` support. Stripe SDK 23 requires Node.js 20 or newer.

## API modules and major responsibilities

All application endpoints are mounted under `/api/v1`; Better Auth is mounted at `/api/auth/*` and health at `/api/health`.

| Module / mount | Major responsibilities |
|---|---|
| **Auth** `/api/auth/*` | Better Auth handler: email/password registration and login, optional Google OAuth, sessions, JWT token endpoint via Better Auth JWT plugin. |
| **Health** `/api/health` | Service health response. |
| **Identity** `/api/v1/me` | Returns the authenticated user's MongoDB-backed identity/profile/role context. |
| **Public catalog** `/api/v1/categories`, `/api/v1/packages` | Public categories and packages; package list supports backend search, category/price filters, price sorting, pagination; featured packages and package detail endpoints. |
| **Customer self-service** `/api/v1/customers/me/*` | Customer dashboard metrics, profile get/update, own booking list, own payment-attempt list. |
| **Manager self-service** `/api/v1/managers/me/*` | Manager dashboard metrics, profile/business profile get/update, own package CRUD (embedded menu items), own booking list, own payment-attempt list. |
| **Bookings** `/api/v1/bookings` | Create booking requests; role-scoped booking list/detail; Customer pending-booking cancellation and own-booking issue reporting; Manager accept/reject decision; Manager event-progress transitions; booking-scoped payment attempts and reviews. |
| **Payments** `/api/v1/payment-attempts`, `/api/v1/bookings/:bookingId/payment-attempts`, `/api/v1/webhooks/stripe` | Stripe Checkout Session initiation and pending-session reconciliation (Customer), attempt detail, role-scoped attempt lists for Customer/Manager/Admin, and signed Stripe webhook settlement/failure handling for `checkout.session.completed`, `checkout.session.expired`, and `checkout.session.async_payment_failed`. |
| **Admin** `/api/v1/admin/*` | Admin dashboard, platform bookings list/filter/pagination, reported booking-issue list/detail filtering and append-only internal handling notes, review moderation and testimonial publish/unpublish, payment-attempt monitoring, category CRUD + `POST /categories/upload-image`, package list/detail/update/delete, manager-access request list/detail/decision, customer list/detail, manager list/detail/activation, Admin-only user role changes. |
| **Notifications** `/api/v1/notifications` | Customer-scoped in-app notification list and mark-as-read (own notifications only). |
| **Manager access requests** `/api/v1/manager-access-requests` | Customer requests for Catering Manager access (status-only/empty request body; no self-approval). |
| **Reviews** `/api/v1/bookings/:bookingId/reviews` | Customer review submission for own completed booking (one per booking, payment not required). |
| **Testimonials** `/api/v1/testimonials`, `/api/v1/admin/reviews*` | Admin-only review moderation listing and explicit testimonial publish/unpublish; public read-only list of explicitly published testimonials with anonymous attribution and no internal IDs or private customer/package data. |
| **AI** `/api/v1/ai/chat` | Rate-limited CaterPro Assistant endpoint; server-side Gemini call grounded in MongoDB catalog data with validation and deterministic fallback. |
| **Analytics** (`src/modules/analytics/dashboard.routes.ts`, `src/data/aggregations.ts`) | MongoDB aggregation pipelines providing booking status/event-progress distributions, monthly verified revenue, verified-revenue summary, awaiting-payment counts, failed attempts, popular packages, and bookings per manager for role dashboards. |

**Shared infrastructure**

- Validation helpers (`modules/shared/validation.ts`), DTO serializers (`modules/shared/dto.ts`).
- Centralized error handling (`middlewares/errorHandler.ts`, `utils/api-error.ts`) and 404 handler.
- Request context and in-memory rate limiting (`middlewares/rate-limit.middleware.ts`) for auth, AI, payment initiation, and webhooks.

## Authentication and RBAC overview

- **Provider:** Better Auth with the MongoDB adapter. Email/password is enabled; Google OAuth is enabled only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are configured. New authentication identities are synchronized to an application profile with the default `Customer` role via a Better Auth database hook.
- **JWT verification:** Better Auth's JWT plugin issues tokens. The Express `requireAuth` middleware verifies `Authorization: Bearer <token>` using `jose` against the configured issuer/audience and JWKS; it does not trust role or identity claims from the browser. User roles are loaded from the MongoDB application user record.
- **Profile recovery:** If a verified identity has no application profile yet, a Customer profile may be created only from verified JWT `email` and `name` claims.
- **Roles:** `Customer`, `Catering Manager`, `Admin` (unauthenticated visitors are Guests). `requireRole(...)` guards role-specific routers; repository queries enforce ownership using the trusted user id (Customer own bookings/payments/notifications; Manager own packages/bookings/payment attempts; Admin platform-wide oversight).
- **Manager access:** Catering Manager access is granted only through a Customer access request approved by an Admin (or an Admin-only role change). Self-service profile updates cannot change roles or protected pricing/payment fields.
- **Inactive Managers:** An explicit `managerActive === false` on a Catering Manager account causes authenticated requests to be rejected with `403`; legacy Manager records without the flag remain allowed. Account activation/deactivation and role changes are Admin-only.
- **CORS / origins:** CORS allows the configured `CLIENT_URL` origin with credentials. Better Auth `baseURL`/trusted origin and payment redirect URLs use `CLIENT_URL`; JWT issuer/audience and JWKS origin use `BETTER_AUTH_URL`.

## MongoDB configuration

- **Connection:** required `MONGODB_URI` environment variable. The driver connects at startup; the application uses the fixed database name `CaterPro` (`src/config/database.ts`).
- **Indexes:** approved application indexes are created idempotently at startup (`src/config/indexes.ts`), including unique user email/auth-id indexes and text indexes used by package/booking search. Startup fails if index initialization fails.
- **Transactions:** payment settlement updates the payment attempt and booking atomically inside a MongoDB transaction using `withMongoTransaction(..., { requireTransaction: true })`. **A MongoDB deployment with replica-set transaction support is required for payment settlement.** On a standalone deployment that does not support transactions, payment settlement fails closed rather than settling non-transactionally.
- **Data:** Better Auth collections and application collections live in the same `CaterPro` database. Do not commit connection strings or credentials; keep them in Server environment variables/host secrets.

## Stripe payment integration overview

- **Gateway/model:** Stripe Checkout is the only active payment provider, using Test Mode for local/development verification. The model is full payment after service completion: no advance, partial, quotation, or negotiation payments are supported. Initial Checkout Sessions allow card payments only, with BDT as the presentment currency.
- **Eligibility:** a Customer can initiate payment only for their own booking when Booking Status is `Confirmed`, Event Progress is `Completed`, the booking payment outcome is `Awaiting Payment`, and no verified payment exists. The Customer profile must also have a contact number and the account an email before initiation.
- **Attempts and initiation:** a booking can have at most one active `Pending` Stripe attempt/session at a time. Initiation reuses the existing `Pending` Stripe attempt where possible; a partial unique MongoDB index on `{ bookingId, provider, attemptStatus }` where `provider: "Stripe"` and `attemptStatus: "Pending"` prevents concurrent duplicate pending attempts. Before reusing, expiring, or replacing an attempt with a stored Checkout Session, the Server retrieves that session from Stripe and verifies its ID/attempt/booking/customer/manager correlation: `open` reuses the stored Checkout URL, `complete` + `paid` reconciles settlement through the verified settlement service, `complete` + unpaid remains unconfirmed and never becomes Paid, and only `expired` conditionally marks that Pending attempt Failed. Stripe retrieval failure leaves the attempt Pending and creates no replacement session. Each new attempt has a unique backend-generated internal transaction ID and an amount taken from the booking's immutable pricing snapshot (never from the browser). BDT is converted to exact Stripe minor units (poisha) using integer arithmetic. The server creates a Stripe Checkout Session in `mode: "payment"` with card-only payment methods, stores the Checkout Session ID and hosted URL, and uses Stripe API idempotency per attempt. `Idempotency-Key` requests are persisted on the attempt with a unique index.
- **Return URL validation:** success/cancel return URLs are validated **before** creating a `Pending` attempt. HTTPS is required in production and for all non-local origins. HTTP localhost/loopback return URLs are allowed only when `NODE_ENV !== "production"` and a Stripe Test Mode secret key (`sk_test_`/`rk_test_`) is configured.
- **Webhook verification:** `POST /api/v1/webhooks/stripe` is mounted with `express.raw()` before global `express.json()`. The endpoint verifies the `Stripe-Signature` header against the raw request body using `STRIPE_WEBHOOK_SECRET`; missing or invalid signatures return `400` without state changes. Success/cancel return URLs are never treated as payment proof.
- **Correlation and settlement:** `checkout.session.completed`, `checkout.session.expired`, and `checkout.session.async_payment_failed` are handled. A completed session is settled only when Stripe reports `payment_status: "paid"`, `mode: "payment"`, card payment method, exact session/internal/booking/customer/manager metadata correlation, exact BDT currency, and exact amount matching the booking snapshot. A Pending or legitimately Failed attempt may be settled only through this verified paid-session path; arbitrary Failed attempts never become Paid. Expired and async-failed events conditionally mark only the matching Pending attempt Failed and never change the booking to Paid. Settlement marks the attempt `Paid` and the booking `Paid` atomically in a MongoDB transaction. Managers and Admins have no endpoint to mark payments as Paid manually. Post-commit notification creation is best-effort with sanitized logging; notification failure does not cause an already-settled event to be retried as unprocessed.
- **Idempotency:** `stripeWebhookEvents.eventId` has a unique index; paid reconciliation records use a deterministic `reconcile:<sessionId>` event ID. Duplicate or concurrent deliveries return an idempotent response without a second payment or notification. `paymentAttempts.internalTransactionId` is unique; the partial unique index on `paymentAttempts.bookingId` where `attemptStatus: "Paid"` prevents more than one `Paid` attempt per booking; the partial unique index on `{ bookingId, provider, attemptStatus }` prevents more than one active `Pending` Stripe attempt per booking.
- **Statuses:** payment attempts use `Pending`, `Paid`, `Failed`, and `Refunded` as status values (display/monitoring filters include `Refunded` where supported). `Refunded` as a display/tracking value does not imply a refund workflow exists.
- **Historical SSLCommerz records:** historical attempts with `provider: "SSLCommerz"` remain readable through Customer, Manager, and Admin payment-attempt APIs and dashboards. Their stored fields are not converted, migrated, or deleted; no active SSLCommerz initiation, callback, IPN, verification, or configuration remains.

### Payment policy — important limitations

- **Automatic refunds are NOT implemented.** There is no automatic refund logic, refund initiation endpoint, approval workflow, or refund processing action.
- **Refund workflows are pending business rules** (eligibility, authority, approval, processing). Do not assume refunds can be issued through the API or dashboards.
- **Late/second captured payment reconciliation, disputes, Admin manual-review workflows, and `checkout.session.async_payment_succeeded` remain unimplemented.** Pending-session expiry and async failure are reconciled/handled as above, and duplicate settlement is blocked by the unique Paid index; however live payment methods are card-only, and a second captured payment or dispute requires separately approved reconciliation/refund rules. Do not infer refund or manual-review semantics from tests or field names.

## Gemini AI integration overview

- **Endpoint:** `POST /api/v1/ai/chat` (rate-limited; currently public/guest-accessible; exact Guest vs Customer access scope remains a pending policy item).
- **Grounding:** the Server loads listed packages from MongoDB, evaluates guest-count and budget constraints against actual package price/minimum-guest data, and builds a prompt containing verified FAQ facts plus untrusted catalog/constraint/conversation sections with explicit trust labels.
- **Generation:** calls Gemini through `@google/genai` using the server-side `GEMINI_API_KEY` (optional; when absent the endpoint returns a safe configuration error). The key is never sent to the Client.
- **Safety/fallback:** deterministic policy/FAQ handling bypasses the model for policy topics; model replies are validated against the catalog, pricing, availability/status/policy, and disclosure rules; invalid or unavailable model output is replaced by a deterministic, sanitized fallback. Chat history is bounded and filtered; error messages are not treated as conversation context.
- **Runtime note:** live Gemini behavior, quotas, latency, and production model availability are not verified by this README. The validator is heuristic defense-in-depth, not a formal guarantee.

## ImgBB category image upload requirement

- **Endpoint:** Admin-only `POST /api/v1/admin/categories/upload-image`, body `{ "image": "<base64 data URL>" }`.
- **Validation:** JPEG, PNG, WebP, or GIF data URL; maximum 5 MB decoded; base64/signature validation; request body limit is 10 MB for this endpoint's JSON payload.
- **Configuration:** requires `IMGBB_API_KEY` in the Server environment. If the key is missing, the endpoint returns `503` with a configuration error message. The key stays server-side; the uploaded ImgBB URL is returned to the Admin Client and stored on the category field.
- **Usage:** optional category image upload; category create/update still accepts an image/icon URL directly.

## Local installation and development

**Prerequisites**

- A current Node.js LTS release with npm (the repository does not pin an `engines` range).
- A MongoDB deployment reachable from the Server; use a replica-set-capable deployment to exercise payment settlement transactions.
- Optional external accounts/keys for Google OAuth, Stripe Test Mode, Gemini, and ImgBB.

**Setup**

```bash
npm install
```

Copy `.env.example` to `.env` and fill in required values locally. `.env` and `.env.*` are ignored by Git; only `.env.example` is tracked. Never commit real credentials.

Ensure MongoDB is reachable and set `MONGODB_URI` (plus the Better Auth variables). Then start the development server:

```bash
npm run dev
```

The HTTP server listens on `PORT` (default `5000` when `PORT` is omitted). Verify startup logs for MongoDB connection, index initialization, Better Auth initialization, and listening port.

### npm scripts (verified from `package.json`)

| Command | Actual script | Purpose |
|---|---|---|
| `npm run dev` | `tsx watch src/index.ts` | Development server with watch mode. |
| `npm run build` | `tsc --project tsconfig.json` | Compile TypeScript to `dist/` for production. |
| `npm run start` | `node dist/index.js` | Run compiled production build. |
| `npm run lint` | `eslint .` | Lint repository TypeScript. |
| `npm test` | `tsx --test tests/*.test.ts` | Run the Node test-runner suite via tsx. |

### Test, lint and TypeScript verification commands

```bash
npm run lint
npx tsc --noEmit --project tsconfig.json
npm test
npm run build
```

The current tests are fast unit/rule-level suites (pure helper validation, booking/payment rules, Stripe amount/correlation/signature checks, webhook idempotency/rollback simulation, historical record readability, AI grounding/security, profile/catalog/user rules). They do not replace live Stripe Test Mode API/webhook delivery, MongoDB-backed integration tests, or deployment verification.

## Environment variables (names and descriptions only)

Only variable names and purposes are listed. No values or credential material are included in this README.

| Variable | Required | Description |
|---|---|---|
| `PORT` | Optional | HTTP port; defaults to `5000`. Must be an integer from 1 to 65535 when provided. |
| `MONGODB_URI` | Required | MongoDB connection string. Application database name is fixed to `CaterPro`. |
| `NODE_ENV` | Optional | Read by `src/config/env.ts`; defaults to `development` when omitted. When set to `production`, HTTP localhost Stripe return URLs are rejected even in Test Mode. |
| `BETTER_AUTH_SECRET` | Required | Better Auth secret; must be at least 32 characters. |
| `BETTER_AUTH_URL` | Required | Public Server origin; used as JWT issuer/audience and direct JWKS origin. |
| `CLIENT_URL` | Required | Public Client origin; used for Better Auth base URL/trusted origins, CORS, and payment redirect URLs. |
| `GOOGLE_CLIENT_ID` | Optional | Google OAuth client ID; enables Google sign-in/sign-up when paired with the secret. |
| `GOOGLE_CLIENT_SECRET` | Optional | Google OAuth client secret. |
| `STRIPE_SECRET_KEY` | Optional (required for payments) | Stripe Test Mode server-side secret key only (`sk_test_...` or restricted `rk_test_...`). Live key prefixes (`sk_live_`, `rk_live_`) are rejected by environment validation in this phase. Optional at startup; payment endpoints fail safely when absent. |
| `STRIPE_WEBHOOK_SECRET` | Optional (required for webhooks) | Stripe webhook signing secret (`whsec_...`) for `POST /api/v1/webhooks/stripe`; verify it matches the deployed endpoint in Stripe Dashboard. Optional at startup. |
| `GEMINI_API_KEY` | Optional | Gemini API key for CaterPro Assistant; server-side only. Endpoint returns a safe configuration error when absent. |
| `IMGBB_API_KEY` | Required for category image uploads | ImgBB API key used by the Admin category image upload endpoint; server-side only. Upload returns `503` when absent. |

## Deployment configuration (requires dashboard verification)

> **These settings are documented requirements only. They have not been verified in Vercel or Render dashboards by this README and must be checked there before claiming a working deployment.**

### Client deployment (Vercel) environment variables

| Variable | Required | Purpose / relationship |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | Yes | Public Client origin (Vercel deployment origin). Browser sends `/api/*` requests here for Next.js rewriting; must not be the Server origin; never a secret. |
| `API_PROXY_TARGET` | Yes | Public Server origin (Render deployment origin). Used by `next.config.ts` `/api/:path*` rewrite and by Server Components for direct catalog requests. Bare HTTP(S) origin only; do not prefix with `NEXT_PUBLIC_`. |

### Server deployment (Render) environment variables

Verify all names below in the Render dashboard; values belong in host secrets/environment settings, never in the repository:

`PORT`, `MONGODB_URI`, `NODE_ENV`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `CLIENT_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GEMINI_API_KEY`, and `IMGBB_API_KEY`.

See the environment-variable table above for each variable's purpose and required/optional status. `NODE_ENV` is consumed by the Server environment loader for return-URL safety (`production` requires HTTPS). Use a MongoDB deployment with replica-set support for payment transactions.

### Expected URL relationships

- `NEXT_PUBLIC_API_URL` (Client/Vercel) and `CLIENT_URL` (Server) must both equal the public **Client** origin.
- `API_PROXY_TARGET` (Client/Vercel) and `BETTER_AUTH_URL` (Server) must both equal the public **Server** origin (Render).
- Stripe webhook endpoint to configure in Stripe Dashboard: `POST https://caterpro-server-6nlg.onrender.com/api/v1/webhooks/stripe` (public HTTPS **Server** origin, not the Client proxy). Configure the Render `STRIPE_WEBHOOK_SECRET` from the matching Stripe webhook endpoint signing secret. Confirm the exact production URL and webhook secret in the hosting/Stripe dashboards before enabling live traffic; the URL above is the documented target, not runtime verification.
- Client browser traffic stays same-origin at the Client `/api/*` proxy so Better Auth cookies remain first-party; the Server CORS/trusted-origin configuration uses `CLIENT_URL`.
- Verify that `API_PROXY_TARGET` is present in the Client build/runtime environment; when absent it defaults to a localhost origin, which will break server-rendered catalog fetches in a hosted deployment.

### Local Stripe Test Mode webhook testing (documentation only; not live-verified)

1. Use Stripe Test Mode keys in `Server/.env` locally (`sk_test_...`/`rk_test_...` and the matching `whsec_...`); never commit them. Keep `NODE_ENV` unset/`development` locally so `http://localhost:3000` return URLs are accepted only for localhost and Test Mode.
2. Start the API locally and expose the local Server port to Stripe CLI (for example, Stripe CLI `listen --forward-to localhost:5000/api/v1/webhooks/stripe`) or use the Stripe Dashboard test webhook with the deployed HTTPS endpoint.
3. Trigger `checkout.session.completed`, `checkout.session.expired`, and `checkout.session.async_payment_failed` in Test Mode only. The endpoint requires the raw request body and a valid `Stripe-Signature`; missing/invalid signatures return `400`.
4. Verify an unpaid completed session is not settled, a paid completed session settles once, duplicate deliveries return an idempotent response without duplicate payment/notification, and a repeated initiation for the same booking retrieves/reuses the existing Checkout Session instead of creating another. Also verify an open session older than 24 hours remains reusable, an expired session only after Stripe retrieval marks the matching Pending attempt Failed, a delayed paid completion can reconcile that attempt safely, and Stripe retrieval failure leaves the attempt Pending with no replacement session. No real-money transaction is part of these instructions.

## Package availability and visibility

- Each package stores Manager-controlled `availabilityStatus` (`Available`, `Unavailable`) and Admin-controlled `visibility` (`Visible`, `Hidden`). Legacy packages missing either field default to `Available` and `Visible`.
- Managers can update availability only for their own packages; Admins inspect availability and control visibility.
- Hidden packages are excluded from public package listings, search, featured results, category-filtered package queries, direct public details, and new booking requests. Visible but Unavailable packages remain publicly discoverable and show an Unavailable state, but new booking requests are rejected. Existing bookings, booking snapshots, and pricing remain unchanged.

## Public testimonials

- Customer reviews remain private by default and never become public automatically. Only an Admin can explicitly publish an existing review through a separate `testimonials` publication artifact (`testimonials.reviewId` unique).
- Admin-only endpoints: `GET /api/v1/admin/reviews` lists existing reviews with publication state; `POST /api/v1/admin/reviews/:reviewId/publication` publishes/reactivates a review as a testimonial; `DELETE /api/v1/admin/reviews/:reviewId/publication` unpublishes it. Duplicate and concurrent publication attempts return `409 CONFLICT`; unpublishing preserves the original review and all booking/payment records.
- Public endpoint `GET /api/v1/testimonials` returns only published testimonials. The public DTO is strictly allowlisted to `rating`, optional `text`, `attribution: "CaterPro Customer"`, and `publishedAt`; it never exposes customer, booking, review, package, manager, profile, or contact identifiers, and creates no package links.
- Publication/unpublication does not change review eligibility, submission, rating, uniqueness, booking, payment, or customer account rules. Review editing/deletion remains unimplemented.

## Reported booking issues

- A Customer can submit a free-text issue report only for their own booking via `POST /api/v1/bookings/:bookingId/issues`. The issue is stored separately in `bookingIssues`; no issue categories, fraud scores, status values, automatic detection, or automatic booking/payment/account actions are introduced.
- Admins can list reports via `GET /api/v1/admin/booking-issues` (optional `bookingId`, `page`, `limit`) and inspect the linked booking through existing Admin booking detail APIs. Admins can append internal handling notes via `POST /api/v1/admin/booking-issues/:issueId/notes`.
- Reporting and notes never mutate booking status, event progress, payment attempts/outcome, pricing snapshots, users, packages, or existing booking history. Multiple reports for the same booking are stored separately because no duplicate-suppression rule is confirmed.
- Customer responses expose only the submitted report receipt; internal Admin notes are returned only through Admin-only endpoints. Cancellation/rejection exceptions, refunds/reversals, account penalties, resolution statuses, and escalation workflows remain pending approval.

## Pending business-rule features and operational notes

### Pending business-rule items (not implemented as confirmed policy — do not assume)

- **Automatic refunds and refund workflows:** not implemented. No automatic refunds, no refund initiation/approval/processing endpoint.
- **Payment reconciliation/expiry workflows:** pending-session expiry is reconciled through Stripe Checkout Session retrieval and the signed expiry/async-failure webhooks; late/second captured payment reconciliation, `checkout.session.async_payment_succeeded`, disputes, and Admin manual-review case workflows remain unimplemented. Do not infer additional refund or late-capture semantics from helper functions or unit tests; approved rules are required before implementation.
- **Booking-issue resolution actions:** issue categories, statuses, scoring, automated detection/action, resolution rules, booking cancellation/rejection exceptions, refunds/reversals, and account penalties remain pending; the implemented workflow is limited to own-booking reporting, Admin review, and append-only internal notes.
- **Quotations and price negotiation:** not supported; the model is fixed-price packages with full payment after service completion.
- **Review editing/deletion and non-publication moderation states:** not implemented. Reviews remain private by default and are published only through explicit Admin publication artifacts; no Pending/Rejected/Approved review workflow or rating aggregation is defined.
- **Manager deactivation/role-change policy details:** explicit `managerActive === false` currently denies authenticated access for Catering Managers; broader session/display/audit effects remain subject to pending business-rule confirmation.
- **AI access scope:** `/api/v1/ai/chat` is public and rate-limited; exact Guest vs Customer scope remains pending.

### Operational notes

- **MongoDB transactions:** payment settlement requires replica-set transaction support and fails closed otherwise. Do not point production at a standalone MongoDB if payment settlement must work.
- **Secrets:** keep all credentials in server-side environment variables; `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `IMGBB_API_KEY`, `MONGODB_URI`, and `BETTER_AUTH_SECRET` must never be exposed to the browser or committed. `.env` files are ignored by Git.
- **CORS/origins:** Server CORS and Better Auth trusted origin are constrained to `CLIENT_URL`; a mismatched Client origin breaks browser auth/API requests.
- **Rate limiting:** current rate limiting is in-memory per process (auth 60 requests/15 min, AI 20 requests/min, payment initiation 20 requests/5 min, webhooks 120 requests/min). Production limits remain pending; multi-instance deployments require a shared rate-limit store to be effective consistently.
- **Request size:** JSON body limit is 10 MB to support category image data-URL uploads for files up to 5 MB decoded (base64 inflates payload size).
- **Operational scripts:** scripts under `scripts/` (where present) are not part of server startup. Do not run migration, recovery, or operational scripts without explicit approval and a verified backup/plan; they are not exercised by normal API traffic.
- **Health checks:** `/api/health` is available for platform health checks; cold-start behavior of free hosting tiers is a deployment consideration to verify on the hosting provider.
- **Logging/errors:** centralized error handling avoids exposing raw database/provider details in API responses; provider errors are mapped to safe messages.

## Related repository

- **Client:** Next.js App Router frontend, role dashboards, booking/payment UI, and CaterPro Assistant chat. See the Client repository README for Client environment variables, architecture, scripts, and URL relationships.
