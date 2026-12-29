import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import {
  CATEGORY_IMAGE_MAX_BYTES,
  assertCategoryDeletable,
  assertPackageDeletable,
  parseCategoryCreateInput,
  parseCategoryImageUploadInput,
  parseCategoryUpdateInput,
} from "../src/modules/packages/admin-catalog-rules.js";
import { requireRole } from "../src/middlewares/authorize.middleware.js";
import type { UserRole } from "../src/modules/users/user.types.js";
import { ApiError } from "../src/utils/api-error.js";

function expectValidationError(
  action: () => unknown,
  field: string,
  message?: string,
): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.equal(error.code, "VALIDATION_ERROR");
    assert.ok(
      error.details?.some(
        (detail) =>
          detail.field === field &&
          (message === undefined || detail.message === message),
      ),
      `expected validation detail for ${field}`,
    );
    return true;
  });
}

function expectConflict(action: () => unknown, message: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "CONFLICT");
    assert.equal(error.message, message);
    return true;
  });
}

test("category create input accepts trimmed supported fields and optional omissions", () => {
  assert.deepEqual(
    parseCategoryCreateInput({
      name: "  Wedding  ",
      description: "  Full-service wedding catering  ",
      imageOrIcon: "  /icons/wedding.svg  ",
    }),
    {
      name: "Wedding",
      description: "Full-service wedding catering",
      imageOrIcon: "/icons/wedding.svg",
    },
  );

  assert.deepEqual(parseCategoryCreateInput({ name: "Corporate" }), {
    name: "Corporate",
  });
});

test("category create input rejects missing, invalid, and unknown fields", () => {
  expectValidationError(
    () => parseCategoryCreateInput({}),
    "name",
    "This field is required.",
  );
  expectValidationError(
    () => parseCategoryCreateInput({ name: "" }),
    "name",
    "This field is required.",
  );
  expectValidationError(
    () => parseCategoryCreateInput({ name: "   " }),
    "name",
    "Must be between 1 and 160 characters.",
  );
  expectValidationError(
    () => parseCategoryCreateInput({ name: 123 }),
    "name",
    "Must be a string.",
  );
  expectValidationError(
    () => parseCategoryCreateInput({ name: "x".repeat(161) }),
    "name",
    "Must be between 1 and 160 characters.",
  );
  expectValidationError(
    () =>
      parseCategoryCreateInput({
        name: "Birthday",
        description: 42,
      }),
    "description",
    "Must be a string.",
  );
  expectValidationError(
    () =>
      parseCategoryCreateInput({
        name: "Birthday",
        imageOrIcon: "x".repeat(1001),
      }),
    "imageOrIcon",
    "Must be between 1 and 1000 characters.",
  );
  expectValidationError(
    () =>
      parseCategoryCreateInput({
        name: "Birthday",
        role: "Admin",
      }),
    "role",
    "This field cannot be supplied by the client.",
  );
  expectValidationError(
    () =>
      parseCategoryCreateInput({
        name: "Birthday",
        slug: "birthday",
      }),
    "slug",
    "Unknown request field.",
  );
});

test("category update input supports partial updates and explicit optional-field clearing", () => {
  assert.deepEqual(parseCategoryUpdateInput({ name: "  Outdoor  " }), {
    name: "Outdoor",
  });
  assert.deepEqual(parseCategoryUpdateInput({ description: "  New text  " }), {
    description: "New text",
  });
  assert.deepEqual(
    parseCategoryUpdateInput({ description: "", imageOrIcon: "   " }),
    { description: "", imageOrIcon: "" },
  );
  assert.deepEqual(
    parseCategoryUpdateInput({
      name: "Family Event",
      description: "",
      imageOrIcon: "/icons/family.svg",
    }),
    {
      name: "Family Event",
      description: "",
      imageOrIcon: "/icons/family.svg",
    },
  );
});

test("category update input rejects empty updates and invalid fields", () => {
  assert.throws(
    () => parseCategoryUpdateInput({}),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.equal(error.message, "At least one permitted field is required.");
      return true;
    },
  );

  expectValidationError(
    () => parseCategoryUpdateInput({ name: "" }),
    "name",
    "This field is required.",
  );
  expectValidationError(
    () => parseCategoryUpdateInput({ name: "   " }),
    "name",
    "Must be between 1 and 160 characters.",
  );
  expectValidationError(
    () => parseCategoryUpdateInput({ description: 42 }),
    "description",
    "Must be a string.",
  );
  expectValidationError(
    () => parseCategoryUpdateInput({ imageOrIcon: "x".repeat(1001) }),
    "imageOrIcon",
    "Must be between 1 and 1000 characters.",
  );
  expectValidationError(
    () =>
      parseCategoryUpdateInput({
        name: "Outdoor",
        role: "Admin",
      }),
    "role",
    "This field cannot be supplied by the client.",
  );
  expectValidationError(
    () => parseCategoryUpdateInput({ unknown: "value" }),
    "unknown",
    "Unknown request field.",
  );
});

test("category image upload accepts a valid base64 PNG data URL", () => {
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
  ]);
  const base64 = pngBytes.toString("base64");
  assert.deepEqual(
    parseCategoryImageUploadInput({ image: `data:image/png;base64,${base64}` }),
    {
      mimeType: "image/png",
      base64,
      byteLength: pngBytes.length,
    },
  );
});

test("category image upload rejects missing, unsupported, malformed, mismatched, and oversized images", () => {
  expectValidationError(
    () => parseCategoryImageUploadInput({}),
    "image",
    "This field is required.",
  );
  expectValidationError(
    () => parseCategoryImageUploadInput({ image: "https://example.com/image.png" }),
    "image",
    "Must be a base64 image data URL.",
  );
  expectValidationError(
    () =>
      parseCategoryImageUploadInput({
        image: "data:image/svg+xml;base64,PHN2Zy8+",
      }),
    "image",
    "Unsupported image type. Use JPEG, PNG, WebP, or GIF.",
  );
  expectValidationError(
    () =>
      parseCategoryImageUploadInput({
        image: "data:image/png;base64,not-valid-base64!",
      }),
    "image",
    "Invalid base64 image data.",
  );
  expectValidationError(
    () =>
      parseCategoryImageUploadInput({
        image: `data:image/png;base64,${Buffer.from("not a png").toString("base64")}`,
      }),
    "image",
    "File content does not match the declared image type.",
  );

  const oversizedBytes = Buffer.alloc(CATEGORY_IMAGE_MAX_BYTES + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversizedBytes);
  expectValidationError(
    () =>
      parseCategoryImageUploadInput({
        image: `data:image/png;base64,${oversizedBytes.toString("base64")}`,
      }),
    "image",
    "Image must be 5 MB or smaller.",
  );
  expectValidationError(
    () =>
      parseCategoryImageUploadInput({
        image: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64")}`,
        role: "Admin",
      }),
    "role",
    "This field cannot be supplied by the client.",
  );
});

test("category deletion is blocked when packages reference the category", () => {
  assert.doesNotThrow(() => assertCategoryDeletable(0));
  expectConflict(
    () => assertCategoryDeletable(1),
    "This category is referenced by packages and cannot be deleted.",
  );
  expectConflict(
    () => assertCategoryDeletable(5),
    "This category is referenced by packages and cannot be deleted.",
  );
});

test("package deletion is blocked when historical bookings reference the package", () => {
  assert.doesNotThrow(() => assertPackageDeletable(0));
  expectConflict(
    () => assertPackageDeletable(1),
    "This package has historical bookings and cannot be removed without preserving history.",
  );
  expectConflict(
    () => assertPackageDeletable(3),
    "This package has historical bookings and cannot be removed without preserving history.",
  );
});

function runAdminRoleCheck(role?: UserRole): {
  readonly nextCalls: number;
  readonly error: unknown;
} {
  let nextCalls = 0;
  let error: unknown;
  const req = {
    auth: role
      ? { trustedUserId: "a".repeat(24), trustedRole: role }
      : undefined,
  } as unknown as Request;
  const res = {} as Response;
  const next: NextFunction = (nextError?: unknown) => {
    nextCalls += 1;
    error = nextError;
  };

  requireRole("Admin")(req, res, next);
  return { nextCalls, error };
}

test("Admin category authorization middleware rejects unauthenticated and non-Admin roles", () => {
  const unauthenticated = runAdminRoleCheck();
  assert.equal(unauthenticated.nextCalls, 1);
  assert.ok(unauthenticated.error instanceof ApiError);
  assert.equal(unauthenticated.error.status, 401);
  assert.equal(unauthenticated.error.code, "UNAUTHORIZED");
  assert.equal(unauthenticated.error.message, "Authentication is required.");

  for (const role of ["Customer", "Catering Manager"] as const) {
    const result = runAdminRoleCheck(role);
    assert.equal(result.nextCalls, 1);
    assert.ok(result.error instanceof ApiError);
    assert.equal(result.error.status, 403);
    assert.equal(result.error.code, "FORBIDDEN");
    assert.equal(
      result.error.message,
      "You do not have permission to access this resource.",
    );
  }

  const admin = runAdminRoleCheck("Admin");
  assert.equal(admin.nextCalls, 1);
  assert.equal(admin.error, undefined);
});
