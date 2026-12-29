import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import { Decimal128, Int32, ObjectId } from "mongodb";
import { COLLECTIONS } from "../src/config/collections.js";
import { APPROVED_INDEXES } from "../src/config/indexes.js";
import { requireRole } from "../src/middlewares/authorize.middleware.js";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";
import {
  isReviewEligibleForSubmission,
  parseReviewSubmissionInput,
} from "../src/modules/reviews/review-rules.js";
import type { StoredReviewDocument } from "../src/modules/reviews/review.types.js";
import {
  toAdminReviewDto,
  toPublicTestimonialDto,
  toTestimonialPublicationDto,
} from "../src/modules/shared/dto.js";
import {
  buildPublishedTestimonialFilter,
  buildRepublishTestimonialUpdate,
  buildTestimonialPublicationInsert,
  buildUnpublishTestimonialUpdate,
  parseTestimonialActionBody,
  resolvePublishTestimonialAction,
  resolveUnpublishTestimonialAction,
} from "../src/modules/testimonials/testimonial-rules.js";
import {
  TESTIMONIAL_ATTRIBUTION,
  type StoredTestimonialPublicationDocument,
} from "../src/modules/testimonials/testimonial.types.js";
import { ApiError } from "../src/utils/api-error.js";

const ADMIN_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const CUSTOMER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const BOOKING_ID = new ObjectId("cccccccccccccccccccccccc");
const REVIEW_ID = new ObjectId("dddddddddddddddddddddddd");
const PUBLICATION_ID = new ObjectId("eeeeeeeeeeeeeeeeeeeeeeee");
const NOW = new Date("2026-12-30T12:00:00.000Z");

function expectValidationError(action: () => unknown, field: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.equal(error.code, "VALIDATION_ERROR");
    assert.ok(error.details?.some((detail) => detail.field === field));
    return true;
  });
}

function runRoleCheck(
  requiredRole: "Customer" | "Admin",
  role?: "Customer" | "Catering Manager" | "Admin",
): { readonly nextCalls: number; readonly error: unknown } {
  let nextCalls = 0;
  let error: unknown;
  const req = {
    auth: role ? { trustedUserId: "a".repeat(24), trustedRole: role } : undefined,
  } as unknown as Request;
  const res = {} as Response;
  const next: NextFunction = (nextError?: unknown) => {
    nextCalls += 1;
    error = nextError;
  };

  requireRole(requiredRole)(req, res, next);
  return { nextCalls, error };
}

function reviewDocument(overrides: Partial<StoredReviewDocument> = {}): StoredReviewDocument {
  return {
    _id: REVIEW_ID,
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    packageId: new ObjectId("111111111111111111111111"),
    managerId: new ObjectId("222222222222222222222222"),
    rating: new Int32(5),
    text: "Excellent service and food.",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as StoredReviewDocument;
}

function publicationDocument(
  overrides: Partial<StoredTestimonialPublicationDocument> = {},
): StoredTestimonialPublicationDocument {
  return {
    _id: PUBLICATION_ID,
    reviewId: REVIEW_ID,
    isPublished: true,
    publishedBy: ADMIN_ID,
    publishedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as StoredTestimonialPublicationDocument;
}

function bookingDocument(): StoredBookingDocument {
  return {
    _id: BOOKING_ID,
    bookingReference: "CP-20261230-ABC123",
    customerId: CUSTOMER_ID,
    managerId: new ObjectId("222222222222222222222222"),
    packageId: new ObjectId("111111111111111111111111"),
    pricingSnapshot: {
      pricePerPerson: Decimal128.fromString("850"),
      guestCount: 100,
      totalAmount: Decimal128.fromString("85000.00"),
      currency: "BDT",
      calculatedAt: NOW,
    },
    event: {
      eventDate: new Date("2027-01-15T00:00:00.000Z"),
      eventType: "Wedding reception",
      location: "Dhaka",
    },
    bookingStatus: "Confirmed",
    eventProgress: "Completed",
    bookingPaymentOutcome: "Awaiting Payment",
    packageSnapshot: { packageName: "Wedding Feast", menuItems: [] },
    createdAt: NOW,
    updatedAt: NOW,
  } as StoredBookingDocument;
}

test("existing review submission validation preserves rating, optional text, and payload restrictions", () => {
  assert.deepEqual(parseReviewSubmissionInput({ rating: 5, text: "  Great event  " }), {
    rating: 5,
    text: "Great event",
  });
  assert.deepEqual(parseReviewSubmissionInput({ rating: "1" }), { rating: 1 });
  for (const rating of [1, 2, 3, 4, 5]) {
    assert.equal(parseReviewSubmissionInput({ rating }).rating, rating);
  }

  expectValidationError(() => parseReviewSubmissionInput({}), "rating");
  for (const rating of [0, 6, 1.5, "abc", null, {}]) {
    expectValidationError(() => parseReviewSubmissionInput({ rating }), "rating");
  }
  expectValidationError(
    () => parseReviewSubmissionInput({ rating: 5, text: "x".repeat(2001) }),
    "text",
  );
  for (const field of ["customerId", "bookingId", "role", "status", "review", "packageId"]) {
    expectValidationError(
      () => parseReviewSubmissionInput({ rating: 5, [field]: "tampered" }),
      field,
    );
  }
});

test("existing review eligibility and Customer-only submission rules remain unchanged", () => {
  assert.equal(isReviewEligibleForSubmission({ eventProgress: "Completed" }), true);
  for (const eventProgress of [
    "Not Applicable",
    "Not Started",
    "Preparation",
    "In Progress",
  ] as const) {
    assert.equal(isReviewEligibleForSubmission({ eventProgress }), false);
  }

  const customer = runRoleCheck("Customer", "Customer");
  assert.equal(customer.nextCalls, 1);
  assert.equal(customer.error, undefined);
  for (const role of ["Catering Manager", "Admin"] as const) {
    const blocked = runRoleCheck("Customer", role);
    assert.equal(blocked.nextCalls, 1);
    assert.ok(blocked.error instanceof ApiError);
    assert.equal(blocked.error.status, 403);
  }
});

test("existing one-review-per-booking unique index remains configured", () => {
  const index = APPROVED_INDEXES.find(
    (definition) =>
      definition.collection === COLLECTIONS.reviews &&
      definition.name === "reviews_bookingId_unique",
  );
  assert.ok(index);
  assert.deepEqual(index.key, { bookingId: 1 });
  assert.equal(index.options.unique, true);
});

test("only Admins can access review moderation and testimonial publication routes", () => {
  const admin = runRoleCheck("Admin", "Admin");
  assert.equal(admin.nextCalls, 1);
  assert.equal(admin.error, undefined);
  for (const role of ["Customer", "Catering Manager"] as const) {
    const blocked = runRoleCheck("Admin", role);
    assert.equal(blocked.nextCalls, 1);
    assert.ok(blocked.error instanceof ApiError);
    assert.equal(blocked.error.status, 403);
  }
  const unauthenticated = runRoleCheck("Admin");
  assert.equal(unauthenticated.nextCalls, 1);
  assert.ok(unauthenticated.error instanceof ApiError);
  assert.equal(unauthenticated.error.status, 401);
});

test("publication action bodies reject unexpected payload fields", () => {
  assert.doesNotThrow(() => parseTestimonialActionBody(undefined));
  assert.doesNotThrow(() => parseTestimonialActionBody({}));
  expectValidationError(
    () => parseTestimonialActionBody({ isPublished: false }),
    "isPublished",
  );
  expectValidationError(
    () => parseTestimonialActionBody({ customerId: "tampered" }),
    "customerId",
  );
});

test("publication action resolution prevents duplicate publishes and handles unpublish states", () => {
  assert.equal(resolvePublishTestimonialAction(undefined), "insert");
  assert.equal(resolvePublishTestimonialAction({ isPublished: false }), "republish");
  assert.equal(resolvePublishTestimonialAction({ isPublished: true }), "already-published");

  assert.equal(resolveUnpublishTestimonialAction(undefined), "not-found");
  assert.equal(resolveUnpublishTestimonialAction({ isPublished: false }), "not-published");
  assert.equal(resolveUnpublishTestimonialAction({ isPublished: true }), "unpublish");
});

test("publication indexes enforce unique reviewId and support published listing", () => {
  const uniqueIndex = APPROVED_INDEXES.find(
    (definition) =>
      definition.collection === COLLECTIONS.testimonials &&
      definition.name === "testimonials_reviewId_unique",
  );
  assert.ok(uniqueIndex);
  assert.deepEqual(uniqueIndex.key, { reviewId: 1 });
  assert.equal(uniqueIndex.options.unique, true);

  const publishedIndex = APPROVED_INDEXES.find(
    (definition) =>
      definition.collection === COLLECTIONS.testimonials &&
      definition.name === "testimonials_isPublished_publishedAt",
  );
  assert.ok(publishedIndex);
  assert.deepEqual(publishedIndex.key, { isPublished: 1, publishedAt: -1, _id: -1 });
});

test("public queries select only explicitly published artifacts; existing reviews stay private", () => {
  assert.deepEqual(buildPublishedTestimonialFilter(), { isPublished: true });
  assert.equal(buildPublishedTestimonialFilter().isPublished, true);
  assert.equal(JSON.stringify(buildPublishedTestimonialFilter()).includes("reviewId"), false);

  const adminDto = toAdminReviewDto(reviewDocument());
  assert.equal(adminDto.publication.isPublished, false);
  assert.equal("publicationStatus" in adminDto, false);
});

test("publication and unpublish updates never touch review, booking, payment, or account fields", () => {
  const insert = buildTestimonialPublicationInsert({
    reviewId: REVIEW_ID,
    adminId: ADMIN_ID,
    now: NOW,
  });
  assert.deepEqual(Object.keys(insert).sort(), [
    "createdAt",
    "isPublished",
    "publishedAt",
    "publishedBy",
    "reviewId",
    "updatedAt",
  ]);
  assert.equal(insert.isPublished, true);

  const republish = buildRepublishTestimonialUpdate(ADMIN_ID, NOW);
  assert.deepEqual(republish, {
    $set: {
      isPublished: true,
      publishedBy: ADMIN_ID,
      publishedAt: NOW,
      updatedAt: NOW,
    },
    $unset: { unpublishedBy: "", unpublishedAt: "" },
  });
  const unpublish = buildUnpublishTestimonialUpdate(ADMIN_ID, NOW);
  assert.deepEqual(unpublish, {
    $set: {
      isPublished: false,
      unpublishedBy: ADMIN_ID,
      unpublishedAt: NOW,
      updatedAt: NOW,
    },
  });

  for (const update of [insert, republish, unpublish]) {
    const serialized = JSON.stringify(update);
    for (const forbidden of [
      "bookingStatus",
      "eventProgress",
      "bookingPaymentOutcome",
      "verifiedPayment",
      "attemptStatus",
      "customerId",
      "managerId",
      "email",
      "role",
      "password",
    ]) {
      assert.equal(serialized.includes(forbidden), false);
    }
  }
});

test("public testimonial DTO is strictly allowlisted and uses anonymous attribution only", () => {
  const privateReview = {
    ...reviewDocument({
      text: "The team handled our wedding dinner beautifully.",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    }),
    email: "customer@example.test",
    phone: "+8801700000000",
    customerSnapshot: { name: "Private Customer" },
  } as unknown as StoredReviewDocument;
  const privatePublication = {
    ...publicationDocument(),
    bookingId: BOOKING_ID,
    customerId: CUSTOMER_ID,
    internalNote: "private",
  } as unknown as StoredTestimonialPublicationDocument;

  const dto = toPublicTestimonialDto(privateReview, privatePublication);
  assert.deepEqual(dto, {
    rating: 5,
    text: "The team handled our wedding dinner beautifully.",
    attribution: TESTIMONIAL_ATTRIBUTION,
    publishedAt: NOW.toISOString(),
  });
  assert.deepEqual(Object.keys(dto).sort(), ["attribution", "publishedAt", "rating", "text"]);
  const serialized = JSON.stringify(dto);
  for (const forbidden of [
    "customerId",
    "bookingId",
    "reviewId",
    "packageId",
    "managerId",
    "email",
    "phone",
    "customerSnapshot",
    "Private Customer",
    "internalNote",
    "_id",
    "id",
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.equal(dto.attribution, "CaterPro Customer");
});

test("public testimonial DTO supports rating-only reviews without private IDs", () => {
  const review = reviewDocument({ text: undefined });
  const dto = toPublicTestimonialDto(review, publicationDocument());
  assert.deepEqual(dto, {
    rating: 5,
    attribution: "CaterPro Customer",
    publishedAt: NOW.toISOString(),
  });
  assert.equal("text" in dto, false);
});

test("Admin review and publication DTOs expose only moderation fields and audit timestamps", () => {
  const dto = toAdminReviewDto(
    reviewDocument(),
    publicationDocument(),
    bookingDocument(),
  );
  assert.equal(dto.id, REVIEW_ID.toHexString());
  assert.equal(dto.rating, 5);
  assert.equal(dto.text, "Excellent service and food.");
  assert.equal(dto.bookingReference, "CP-20261230-ABC123");
  assert.equal(dto.packageName, "Wedding Feast");
  assert.equal(dto.publication.isPublished, true);
  assert.equal(dto.publication.publishedAt, NOW.toISOString());

  const serialized = JSON.stringify(dto);
  for (const forbidden of ["customerId", "bookingId", "managerId", "packageId", "email", "phone"]) {
    assert.equal(serialized.includes(forbidden), false);
  }

  const publicationDto = toTestimonialPublicationDto(
    publicationDocument({
      isPublished: false,
      unpublishedAt: new Date("2026-12-31T00:00:00.000Z"),
    }),
  );
  assert.deepEqual(publicationDto, {
    reviewId: REVIEW_ID.toHexString(),
    isPublished: false,
    publishedAt: NOW.toISOString(),
    unpublishedAt: "2026-12-31T00:00:00.000Z",
  });
});
