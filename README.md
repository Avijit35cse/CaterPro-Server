<p align="center">
  <img src="https://raw.githubusercontent.com/Avijit35cse/CaterPro-Client/main/public/images/caterpro-logo-refined.png" alt="CaterPro logo" width="120" />
</p>

<h1 align="center">CaterPro — Server</h1>

<p align="center">
  <strong>The secure API backbone for the CaterPro catering marketplace.</strong><br/>
  Express 5, TypeScript, MongoDB, Better Auth, role-based authorization, Stripe Checkout Test Mode, optional Gmail SMTP notifications and Gemini-grounded AI.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Express-5.1.0-442E13?style=for-the-badge&logo=express&logoColor=F3AE58" alt="Express 5.1.0" />
  <img src="https://img.shields.io/badge/MongoDB-7.10.1-442E13?style=for-the-badge&logo=mongodb&logoColor=F3AE58" alt="MongoDB 7.10.1" />
  <img src="https://img.shields.io/badge/Better_Auth-1.7.31-442E13?style=for-the-badge" alt="Better Auth 1.7.31" />
  <img src="https://img.shields.io/badge/Stripe-23.4.0-442E13?style=for-the-badge&logo=stripe&logoColor=F3AE58" alt="Stripe 23.4.0" />
  <img src="https://img.shields.io/badge/TypeScript-5.9.3-442E13?style=for-the-badge&logo=typescript&logoColor=F3AE58" alt="TypeScript 5.9.3" />
</p>

<p align="center">
  <a href="https://caterpro-server-6nlg.onrender.com"><img src="https://img.shields.io/badge/Live_API-Open-F3AE58?style=for-the-badge&labelColor=442E13" alt="Open live API" /></a>
  <a href="https://github.com/Avijit35cse/CaterPro"><img src="https://img.shields.io/badge/Official_Documentation-Explore-DE6F6F?style=for-the-badge&labelColor=442E13" alt="Explore official documentation" /></a>
</p>

> **Project scope:** This README documents the Server implementation and configuration requirements. Production runtime behavior, hosting dashboard settings, live Stripe payment flows and live Gmail delivery are not verified by this document.

---

## Project Navigation

| Destination | Link | What you will find |
|---|---|---|
| **Live API** | [caterpro-server-6nlg.onrender.com](https://caterpro-server-6nlg.onrender.com) | Express API, auth routes, Stripe webhook endpoint and health check |
| **Live Client** | [cater-pro-client-tau.vercel.app](https://cater-pro-client-tau.vercel.app) | Browser-facing CaterPro application |
| **Server Repository** | [Avijit35cse/CaterPro-Server](https://github.com/Avijit35cse/CaterPro-Server) | This Express + TypeScript + MongoDB implementation |
| **Client Repository** | [Avijit35cse/CaterPro-Client](https://github.com/Avijit35cse/CaterPro-Client) | Next.js App Router frontend and role dashboards |
| **Official Documentation** | [Avijit35cse/CaterPro](https://github.com/Avijit35cse/CaterPro) | Project documentation and supporting references |

### 📚 Official Project Documentation

| 📚 Official Documentation | |
| :---: | --- |
| **[📖 Explore Official CaterPro Documentation →](https://github.com/Avijit35cse/CaterPro)** | Explore the official project overview, system architecture, database design, API documentation, authorization matrix, test plan, deployment guide, ADRs and supporting resources. |

---

## Overview

CaterPro connects customers with approved catering businesses. This repository is the **CaterPro Server**: an Express 5 + TypeScript API backed by MongoDB. It provides authentication and role-based access control, public catalog and package management, booking and event lifecycle handling, wishlist persistence, read-only quotation PDFs, Stripe Checkout Test Mode payment processing and webhook verification, in-app notifications, optional Gmail SMTP email notifications, reviews and testimonials, booking issue tracking, contact-message storage, analytics aggregations, ImgBB category image upload and the Gemini-powered CaterPro Assistant endpoint.

The Server is the source of truth for booking prices, ownership, role permissions, event progress, payment eligibility and payment settlement. The Client cannot submit trusted totals, roles, payment outcomes or Admin-only changes.

---

## Server Architecture

```mermaid
flowchart TB
    UI["Next.js Client<br/>Vercel"] -->|"HTTPS /api/* proxy"| API["Express 5 API"]
    STRIPE["Stripe Webhooks<br/>raw request body"] --> API
    API --> MW["CORS · Request Context · JWT Auth · RBAC · Rate Limits · Validation"]
    MW --> MODULES["Domain Modules<br/>Catalog · Packages · Bookings · Payments · Wishlist · Reviews · Notifications · Contact · Admin · AI"]
    MODULES --> REPOS["Services and Repositories"]
    REPOS --> MONGO[("MongoDB<br/>CaterPro")]
    MODULES --> BETTERAUTH["Better Auth<br/>email/password + optional Google OAuth"]
    MODULES --> STRIPESDK["Stripe Checkout<br/>Test Mode"]
    MODULES --> GEMINI["Gemini API<br/>optional"]
    MODULES --> SMTP["Gmail SMTP<br/>optional notifications"]
    MODULES --> IMGBB["ImgBB<br/>optional image uploads"]
```

### Startup Sequence

```text
Load environment
  -> Connect to MongoDB
  -> Initialize approved application indexes
  -> Initialize Better Auth with the shared MongoDB connection
  -> Create Express app
  -> Listen on PORT (default 5000)
```

The Stripe webhook route is mounted with `express.raw()` **before** `express.json()` so webhook signatures can be verified against the raw request body. Better Auth is mounted under `/api/auth/*`; application endpoints live under `/api/v1`; health is available at `/api/health`.

### Source Layout

| Path | Responsibility |
|---|---|
| `src/app` | Express composition, `/api/v1` router and root routes |
| `src/config` | Environment validation, MongoDB connection, collection names and approved indexes |
| `src/data` | Aggregations, pagination, transaction helpers, BSON/error helpers |
| `src/lib` | Better Auth and Stripe server clients |
| `src/middlewares` | JWT authentication, role authorization, rate limiting, request context and centralized error handling |
| `src/modules` | Domain modules: AI, analytics, bookings, booking issues, contact, health, notifications, packages, payments, reviews, shared, testimonials, users and wishlist |
| `tests` | Node test-runner suites via `tsx` |

---

## Authentication and Role Authorization

```mermaid
flowchart TD
    A["Authorization: Bearer JWT"] --> B["requireAuth<br/>verify JWT via Better Auth JWKS"]
    B --> C["Load trusted user profile and role<br/>from MongoDB users collection"]
    C --> D{"Route guard and ownership scope"}
    D -->|"Customer"| E["Own bookings, wishlist, payments, reviews, notifications, profile"]
    D -->|"Catering Manager"| F["Own packages, bookings, decisions, event progress, payment records, profile"]
    D -->|"Admin"| G["Platform-wide users, catalog, bookings, issues, testimonials, transactions"]
    D -->|"Insufficient role / ownership"| H["403 or scoped 404"]
```

- **Better Auth** handles email/password registration and login, optional Google OAuth, sessions and the JWT plugin. The MongoDB adapter stores Better Auth records in the same `CaterPro` database.
- **`requireAuth`** verifies the bearer token with `jose` against the configured issuer/audience and JWKS. Browser-supplied role claims are not trusted.
- **`requireRole(...)`** checks the role loaded from the MongoDB application profile. Repository filters enforce ownership using the trusted user ID.
- **Customer** users manage only their own bookings, payment attempts, notifications, reviews, wishlist and profile.
- **Catering Manager** access is requested by a Customer and approved by an Admin (or assigned through Admin-only role controls). Managers manage only their own packages and assigned bookings.
- **Admin** controls platform users, manager approval/activation, categories, catalog oversight, booking oversight, booking issues, testimonials and read-only transaction monitoring.
- An explicit `managerActive: false` denies Catering Manager access; legacy Manager records without the flag remain allowed.

---

## Booking Lifecycle

```mermaid
flowchart LR
    A["Booking request submitted"] --> B["Pending"]
    B -->|"Customer cancels"| C["Cancelled"]
    B -->|"Manager accepts"| D["Confirmed / Not Started"]
    B -->|"Manager rejects"| E["Rejected"]
    D --> F["Preparation"]
    F --> G["In Progress"]
    G --> H["Completed"]
    H --> I["Full payment eligible"]
    I --> J["Stripe Checkout Test Mode"]
    J --> K["Server-verified payment: Paid"]
```

- Booking totals are calculated Server-side from the package price per person and guest count and stored in an immutable `pricingSnapshot`.
- Only `Pending` requests can be accepted or rejected by their owning Manager or cancelled by their owning Customer.
- Confirmed event progress follows the normal sequence `Not Started -> Preparation -> In Progress -> Completed`; skips and reverse transitions are rejected.
- Full payment is eligible only for a `Confirmed` booking whose event progress is `Completed`, whose payment outcome is `Awaiting Payment` and which has no verified payment.
- Booking acceptance/rejection and event progress do not alter stored pricing snapshots. Managers cannot manually mark payments as paid.
- Booking issue reports are stored separately and never change booking or payment state.

---

## Stripe Payment Verification Flow

Stripe Checkout is the only active payment provider and is configured for **Test Mode** card payments in BDT. Full payment is taken after service completion; advance, partial and installment payments are not supported.

```mermaid
sequenceDiagram
    actor Customer
    participant Client
    participant Server
    participant MongoDB
    participant Stripe

    Customer->>Client: Open eligible booking
    Client->>Server: POST /api/v1/bookings/:bookingId/payment-attempts
    Server->>MongoDB: Verify eligibility and create/reuse Pending attempt
    Server->>Stripe: Create Checkout Session (full BDT amount)
    Stripe-->>Server: Session ID and hosted URL
    Server-->>Client: HTTPS Checkout URL
    Client-->>Customer: Redirect to Stripe Checkout
    Customer->>Stripe: Complete Test Mode card payment
    Stripe-->>Server: Signed webhook (raw body)
    Server->>Server: Verify signature, correlation, amount and currency
    Server->>MongoDB: Transaction: attempt Paid + booking Paid
    Server-->>Stripe: Acknowledge event
    Server->>MongoDB: Best-effort in-app and optional email notification
```

### Payment Guarantees

- `POST /api/v1/webhooks/stripe` verifies the `Stripe-Signature` header against the raw body using `STRIPE_WEBHOOK_SECRET`; missing or invalid signatures return `400` without state changes.
- Handled events: `checkout.session.completed`, `checkout.session.expired` and `checkout.session.async_payment_failed`.
- A completed session is settled only when Stripe reports `payment_status: "paid"`, `mode: "payment"`, card payment method, exact session/internal/booking/customer/manager metadata correlation, exact BDT currency and exact amount matching the booking snapshot.
- Settlement marks the attempt `Paid` and the booking `Paid` atomically inside a MongoDB transaction. A replica-set-capable MongoDB deployment is required.
- `stripeWebhookEvents.eventId` has a unique index; duplicate or concurrent deliveries return an idempotent response without a second payment or notification.
- Partial unique indexes prevent more than one active `Pending` Stripe attempt per booking and more than one `Paid` attempt per booking.
- Success/cancel return URLs are never treated as payment proof. Managers and Admins have no endpoint to manually mark payments as Paid.
- Stripe retrieve/expire failures fail closed without creating replacement sessions or falsely settling payments.
- Live Stripe mode is not claimed as ready; Test Mode credentials are validated using `sk_test_`/`rk_test_` prefixes and live keys are rejected by environment validation.
- Historical SSLCommerz attempts remain readable in Customer, Manager and Admin views; no active SSLCommerz initiation, callback, IPN or verification remains.
- Refunds, disputes, late/second captured-payment reconciliation and Admin manual-review workflows are not implemented.

---

## API Modules and Endpoints

All application endpoints are mounted under `/api/v1`. Better Auth is mounted under `/api/auth/*` and health at `/api/health`.

| Area | Endpoint / mount | Highlights |
|---|---|---|
| **Auth** | `/api/auth/*` | Better Auth email/password, optional Google OAuth, sessions and JWT token endpoint |
| **Identity** | `/api/v1/me` | Authenticated application profile and trusted role context |
| **Public catalog** | `/api/v1/categories`, `/api/v1/packages` | Categories, package search/filter/sort/pagination, featured packages and package detail |
| **Contact** | `POST /api/v1/contact-messages` | Public, rate-limited contact-message storage; no email dispatch or Admin inbox |
| **Wishlist** | `GET`, `POST /api/v1/customers/me/wishlist`, `DELETE /api/v1/customers/me/wishlist/:packageId` | Customer-only saved packages with `(customerId, packageId)` uniqueness; hidden/deleted packages return unavailable entries |
| **Bookings** | `/api/v1/bookings` and role-scoped `/customers/me/bookings`, `/managers/me/bookings`, `/admin/bookings` | Creation, ownership-scoped detail, cancellation, Manager decisions, event-progress transitions, booking issues and quotation PDF |
| **Quotation PDF** | `GET /api/v1/bookings/:bookingId/quotation.pdf` | Read-only `Catering Quotation` PDF for `Confirmed` bookings, generated from the stored booking snapshot and scoped to the authorized role |
| **Payments** | `/api/v1/bookings/:bookingId/payment-attempts`, `/api/v1/payment-attempts`, `/api/v1/webhooks/stripe` | Stripe Checkout Test Mode initiation/reconciliation, role-scoped attempt lists/details and signed webhook settlement |
| **Reviews** | `POST /api/v1/bookings/:bookingId/reviews` | Customer review for own completed booking; one review per booking, private by default |
| **Testimonials** | `/api/v1/testimonials`, `/api/v1/admin/reviews*` | Public read-only published testimonials; Admin-only moderation and publish/unpublish controls |
| **Booking issues** | `POST /api/v1/bookings/:bookingId/issues`, `/api/v1/admin/booking-issues*` | Customer report receipt, Admin list/filter, `Open` / `Resolved` status history and append-only internal notes |
| **Notifications** | `/api/v1/notifications` | Customer-scoped in-app notification list and mark-as-read; Server-created lifecycle/payment notifications |
| **Manager access** | `/api/v1/manager-access-requests`, `/api/v1/admin/manager-access-requests` | Customer requests Manager access; Admin-only approve/reject decisions |
| **Profiles and dashboards** | `/api/v1/customers/me/*`, `/api/v1/managers/me/*`, `/api/v1/admin/*` | Role-scoped profiles, package management, dashboards, analytics and administrative resources |
| **AI Assistant** | `POST /api/v1/ai/chat` | Rate-limited, Gemini-backed, catalog-grounded chat with validation and deterministic fallback |
| **Health** | `GET /api/health` | Service health response |

### Manager Booking Filters

`GET /api/v1/managers/me/bookings` supports filters such as `bookingStatus`, `eventProgress`, `paymentOutcome`, `eventDateFrom`, `eventDateTo`, `page` and `limit`. Date filters use timezone-aware ISO 8601 date-time values; the Manager event calendar uses UTC day boundaries.

### Quotation, Wishlist, Contact and Reviews

- **Quotation PDF:** available only for `Confirmed` bookings and generated from trusted Server data. It is read-only and does not add negotiation, advance payment, partial payment or quotation-approval workflows.
- **Wishlist:** adding a hidden or non-public package is rejected; the list preserves unavailable items without exposing package details. A unique compound index prevents duplicate saved entries per Customer.
- **Contact messages:** validated fields are `name`, `email`, `subject` and `message`; submissions are rate-limited and stored in `contactMessages`. This endpoint does not send email.
- **Reviews:** a Customer may submit one review for their own completed booking. Reviews remain private unless an Admin explicitly publishes one as a testimonial.
- **Testimonials:** public responses are allowlisted to rating, optional text, anonymous `CaterPro Customer` attribution and publication date; no customer, booking, package or contact identifiers are exposed.

### Booking Issues

- Customers can submit a free-text issue report only for their own booking.
- Admins can list/filter reports, inspect linked bookings and append internal handling notes.
- Reporting and notes never mutate booking status, event progress, payment records, pricing snapshots, users or packages.
- Categories, scoring, automated actions, account penalties and escalation rules are not implemented.

---

## Optional Gmail SMTP Notifications

Email notifications are **optional** and disabled unless the complete Gmail SMTP configuration is present. No live email delivery is claimed or verified by tests.

| Variable | Required for email | Purpose |
|---|---|---|
| `SMTP_HOST` | Yes when enabled | Must be `smtp.gmail.com` |
| `SMTP_PORT` | Yes when enabled | `587` for STARTTLS (or `465` for TLS) |
| `SMTP_USER` | Yes when enabled | Authenticated Gmail account |
| `SMTP_PASS` | Yes when enabled | Google App Password; never commit or log |
| `EMAIL_FROM` | Yes when enabled | Sender address; normally the authenticated Gmail address or a verified alias |
| `EMAIL_REPLY_TO` | Optional | Reply-To address when configured |

### Behavior

- Implemented email triggers:
  - **Booking Submitted** — sent to the customer after a booking request is stored.
  - **Payment Successful** — sent only after Server-verified payment settlement has committed.
- No quotation-approval email is sent because no quotation approval event exists.
- Email delivery is best-effort: SMTP or collection failures never roll back or fail booking/payment operations.
- `emailDeliveries` stores delivery claims with a unique `dedupeKey` index to prevent duplicate sends where practical.
- `nodemailer` uses STARTTLS/TLS with TLS 1.2+ minimum and safe timeouts; logs redact credentials and raw provider errors.
- Partial or invalid SMTP configuration disables email safely; it does not stop the website or booking/payment flows.
- Do not paste App Passwords into chat, issues, source files or committed `.env` files.

---

## CaterPro Assistant (AI)

- **Endpoint:** `POST /api/v1/ai/chat` with rate limiting.
- **Grounding:** loads only public catalog packages from MongoDB, evaluates guest-count and budget constraints against real package prices/minimum guests, and builds a prompt with verified FAQ facts plus untrusted catalog/conversation sections.
- **Generation:** uses `@google/genai` with the server-side `GEMINI_API_KEY`; the key is optional and the endpoint returns a safe configuration error when absent.
- **Safety/fallback:** deterministic policy/FAQ handling bypasses the model for policy topics; model output is validated against catalog, pricing, availability/policy and disclosure rules; invalid output is replaced by a sanitized deterministic fallback.
- **Conversation history:** bounded and excludes error messages as context.
- **Scope note:** the AI endpoint is public and rate-limited; exact Guest vs Customer access scope remains a policy detail to verify.

---

## Technology Stack and Dependencies

Actual dependencies from `package.json`:

### Runtime Dependencies

| Package | Version | Role |
|---|---|---|
| `express` | `^5.1.0` | HTTP server and routing |
| `mongodb` | `^7.10.1` | MongoDB driver, transactions and aggregation |
| `better-auth` | `^1.7.31` | Authentication, sessions, OAuth and JWT plugin |
| `@better-auth/mongo-adapter` | `^1.7.31` | Better Auth MongoDB persistence adapter |
| `jose` | `^6.3.1` | JWT verification and JWKS handling |
| `@google/genai` | `^3.12.0` | Gemini client for CaterPro Assistant |
| `stripe` | `^23.4.0` | Stripe Checkout Sessions and webhook signature verification |
| `nodemailer` | `^11.4.1` | Optional Gmail SMTP transport |
| `cors` | `^2.8.6` | CORS configuration for the configured Client origin |
| `dotenv` | `^18.0.10` | Local `.env` loading |

### Development Dependencies

`typescript` `^5.9.3`, `tsx` `^4.21.0`, `eslint` `^10.0.0`, `@eslint/js` `^10.0.1`, `typescript-eslint` `^8.57.0`, `globals` `^16.0.0`, `@types/node` `^24.0.0`, `@types/express` `^5.0.6`, `@types/cors` `^2.8.19` and `@types/nodemailer` `^8.0.2`.

**Node.js:** `package.json` does not declare an `engines` range. Use a current Node.js LTS release compatible with the dependencies; Stripe SDK 23 requires Node.js 20 or newer.

---

## MongoDB and Indexes

- **Database:** fixed application database name `CaterPro`.
- **Connection:** required `MONGODB_URI`.
- **Index initialization:** approved indexes from `src/config/indexes.ts` are created idempotently at startup. Startup fails with a safe error if index initialization fails.
- **Transaction support:** payment settlement requires MongoDB replica-set transaction support. On a standalone deployment, settlement fails closed rather than settling outside a transaction.
- **Key collections:** `users`, `managerAccessRequests`, `categories`, `packages`, `bookings`, `bookingIssues`, `contactMessages`, `wishlistItems`, `paymentAttempts`, `stripeWebhookEvents`, `reviews`, `testimonials`, `notifications` and `emailDeliveries`.
- **Unique safeguards:** include unique user email/auth-ID indexes, booking reference, payment attempt internal transaction ID, one active pending Stripe attempt per booking, one paid attempt per booking, one review per booking, one testimonial publication per review, and `emailDeliveries.dedupeKey`.
- Do not commit connection strings or credentials. Keep database access in Server environment variables or host secrets.

---

## Installation and Development

### Prerequisites

- Current Node.js LTS with npm.
- A reachable MongoDB deployment; use a replica-set-capable deployment for payment settlement transactions.
- Optional external accounts/keys for Google OAuth, Stripe Test Mode, Gemini, ImgBB and Gmail SMTP email notifications.

### Local Setup

```bash
git clone https://github.com/Avijit35cse/CaterPro-Server.git
cd CaterPro-Server
npm install
cp .env.example .env
```

Fill in local values in `.env`; never commit real credentials.

```bash
npm run dev
```

The Server listens on `PORT` (default `5000`). Verify startup logs for MongoDB connection, approved index initialization, Better Auth initialization and the listening port.

### Environment Variables

Safe example placeholders only:

```env
PORT=5000
MONGODB_URI=mongodb://localhost:27017/CaterPro
NODE_ENV=development
BETTER_AUTH_SECRET=replace_with_a_secret_of_at_least_32_characters
BETTER_AUTH_URL=http://localhost:5000
CLIENT_URL=http://localhost:3000
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
STRIPE_SECRET_KEY=sk_test_replace_with_test_mode_secret
STRIPE_WEBHOOK_SECRET=whsec_replace_with_webhook_signing_secret
GEMINI_API_KEY=
IMGBB_API_KEY=replace_with_imgbb_api_key
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
EMAIL_FROM=
EMAIL_REPLY_TO=
```

| Variable | Required | Description |
|---|---|---|
| `PORT` | Optional | HTTP port, default `5000`; must be an integer from `1` to `65535` |
| `MONGODB_URI` | Required | MongoDB connection string; database name is fixed to `CaterPro` |
| `NODE_ENV` | Optional | Defaults to `development`; production requires HTTPS Stripe return URLs |
| `BETTER_AUTH_SECRET` | Required | Better Auth secret of at least 32 characters |
| `BETTER_AUTH_URL` | Required | Public Server origin; JWT issuer/audience and JWKS origin |
| `CLIENT_URL` | Required | Public Client origin; Better Auth trusted origin, CORS and payment return URL base |
| `GOOGLE_CLIENT_ID` | Optional | Enables Google OAuth when paired with the secret |
| `GOOGLE_CLIENT_SECRET` | Optional | Google OAuth client secret |
| `STRIPE_SECRET_KEY` | Optional; required for payments | Stripe Test Mode server-side key (`sk_test_` or `rk_test_`); live keys are rejected |
| `STRIPE_WEBHOOK_SECRET` | Optional; required for webhooks | Signing secret for `POST /api/v1/webhooks/stripe` |
| `GEMINI_API_KEY` | Optional | Gemini key for CaterPro Assistant; Server-side only |
| `IMGBB_API_KEY` | Required for category image uploads | ImgBB key for `POST /api/v1/admin/categories/upload-image`; returns a safe configuration error when absent |
| `SMTP_HOST` | Optional; email disabled until complete | Must be `smtp.gmail.com` when email is enabled |
| `SMTP_PORT` | Optional | `587` for STARTTLS or `465` for TLS when email is enabled |
| `SMTP_USER` | Optional | Gmail account for SMTP authentication |
| `SMTP_PASS` | Optional | Google App Password; never commit, print or log |
| `EMAIL_FROM` | Optional | Sender address, normally the authenticated Gmail address or verified alias |
| `EMAIL_REPLY_TO` | Optional | Reply-To address |

### Available Scripts

| Command | Actual script | Purpose |
|---|---|---|
| `npm run dev` | `tsx watch src/index.ts` | Development server with watch mode |
| `npm run build` | `tsc --project tsconfig.json` | Compile TypeScript to `dist/` |
| `npm run start` | `node dist/index.js` | Run the compiled production build |
| `npm run lint` | `eslint .` | Lint repository TypeScript |
| `npm test` | `tsx --test tests/*.test.ts` | Run the Node test-runner suite |

Verification commands:

```bash
npm run lint
npx tsc --noEmit --project tsconfig.json
npm test
npm run build
```

Tests are unit/rule-level suites covering validation, booking/payment rules, Stripe signature/correlation/amount checks, webhook idempotency/reconciliation, historical record readability, AI grounding/security, email notification behavior and profile/catalog/user/wishlist/contact rules. They do not replace live Stripe API/webhook delivery, real MongoDB integration tests, live Gmail delivery checks or deployment verification.

---

## Deployment Information

| Service | Configured endpoint | Notes |
|---|---|---|
| Server / API | [https://caterpro-server-6nlg.onrender.com](https://caterpro-server-6nlg.onrender.com) | Express API, auth routes, webhook endpoint and health check |
| Client | [https://cater-pro-client-tau.vercel.app](https://cater-pro-client-tau.vercel.app) | Next.js browser application |

### Render / Vercel Environment Alignment

- Set Server variables in the Render environment/secrets dashboard; never place real values in Git.
- Set Client variables in Vercel: `NEXT_PUBLIC_API_URL` must equal the public **Client** origin and `API_PROXY_TARGET` must equal the public **Server** origin.
- Server `CLIENT_URL` must equal the public Client origin.
- Server `BETTER_AUTH_URL` must equal the public Server origin.
- Stripe webhook URL: `POST https://caterpro-server-6nlg.onrender.com/api/v1/webhooks/stripe`, configured in Stripe for the handled events. Do not route Stripe webhooks through the Client proxy.
- Use a MongoDB deployment with replica-set transaction support for payment settlement.
- Gmail SMTP requires an owner-configured Google App Password or appropriate SMTP credentials and verified sender setup; email stays disabled until all required SMTP values are set.
- Deployment dashboard settings and live provider behavior are not verified by this README and must be checked in Render, Vercel, Stripe, Google, Gemini and ImgBB dashboards before claiming a deployment is fully operational.

---

## Security and Operational Notes

- Keep all credentials in Server environment variables or hosting secrets: `MONGODB_URI`, `BETTER_AUTH_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `IMGBB_API_KEY` and `SMTP_PASS` must never be exposed to the browser or committed.
- `.env` files are ignored by Git; only `.env.example` with placeholders is tracked.
- Authentication middleware verifies tokens and loads roles from the database. Never rely on client-supplied roles or ownership IDs.
- Stripe webhook verification uses the raw body and fails closed on missing/invalid signatures. Browser success/cancel return URLs are not payment proof.
- Email sending is best-effort and sanitized; SMTP failure must not fail an already-committed booking or payment operation.
- Rate limiting is in-memory per process (auth, AI, payment initiation, contact and webhooks). Multi-instance deployments require a shared rate-limit store for consistent enforcement.
- JSON body limit is 10 MB to support category image data-URL uploads (up to 5 MB decoded).
- Do not run operational or migration scripts without explicit approval and a verified backup/plan. Scripts under `scripts/` are not part of normal startup.
- Centralized error handling maps provider/database failures to safe responses without exposing raw secrets or provider details.
- Auto-refunds, disputes, live Stripe mode, quotation negotiation, partial/advance payments, Admin manual paid overrides and automated booking-issue resolution are not implemented.

---

## Documentation and Related Repositories

### 📚 Official Project Documentation

| 📚 Official Documentation | |
| :---: | --- |
| **[📖 Explore Official CaterPro Documentation →](https://github.com/Avijit35cse/CaterPro)** | Project overview, system architecture, database design, API documentation, authorization matrix, test plan, deployment guide, ADRs and supporting resources. |

| Repository | Purpose |
|---|---|
| [CaterPro-Server](https://github.com/Avijit35cse/CaterPro-Server) | This Express + TypeScript + MongoDB backend API |
| [CaterPro-Client](https://github.com/Avijit35cse/CaterPro-Client) | Next.js App Router frontend and role-based dashboards |
| [CaterPro Documentation](https://github.com/Avijit35cse/CaterPro) | Central project documentation and supporting references |

<p align="center">
  <strong>CaterPro Server</strong> — secure, grounded and built for real catering workflows.
</p>
