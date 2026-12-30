import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import { Decimal128, Int32, ObjectId } from "mongodb";
import { requireRole } from "../src/middlewares/authorize.middleware.js";
import {
  toPublicPackageCardDto,
  toPublicPackageDetailDto,
} from "../src/modules/packages/catalog.dto.js";
import { parsePackageFields } from "../src/modules/packages/package-input.js";
import {
  assertPackageBookable,
  buildPublicBookablePackageFilter,
  buildPublicPackageCatalogFilter,
  isPackageBookable,
  isPackagePubliclyVisible,
  resolvePackageAvailability,
  resolvePackageVisibility,
} from "../src/modules/packages/package-policy.js";
import { managerPackageOwnershipFilter } from "../src/modules/packages/package.repository.js";
import type { StoredPackageDocument } from "../src/modules/packages/package.types.js";
import { toPackageDto } from "../src/modules/shared/dto.js";
import { ApiError } from "../src/utils/api-error.js";

const MANAGER_A = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const MANAGER_B = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const CATEGORY_ID = new ObjectId("cccccccccccccccccccccccc");
const PACKAGE_ID = new ObjectId("dddddddddddddddddddddddd");
const NOW = new Date("2026-12-30T00:00:00.000Z");

function packageDocument(
  overrides: Partial<StoredPackageDocument> = {},
): StoredPackageDocument {
  return {
    _id: PACKAGE_ID,
    managerId: MANAGER_A,
    categoryId: CATEGORY_ID,
    name: "Wedding Feast",
    shortDescription: "A wedding package",
    description: "Full package description",
    images: ["https://example.com/package.jpg"],
    pricePerPerson: Decimal128.fromString("850"),
    minimumGuestCount: new Int32(100),
    menuItems: [],
    isFeatured: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as StoredPackageDocument;
}

function expectApiError(
  action: () => unknown,
  status: number,
  code: string,
): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

function runRoleCheck(
  requiredRole: "Catering Manager" | "Admin",
  role?: "Customer" | "Catering Manager" | "Admin",
): { readonly nextCalls: number; readonly error: unknown } {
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

  requireRole(requiredRole)(req, res, next);
  return { nextCalls, error };
}

test("legacy packages without state fields default to Available and Visible", () => {
  const legacy = packageDocument();

  assert.equal(resolvePackageAvailability(legacy), "Available");
  assert.equal(resolvePackageVisibility(legacy), "Visible");
  assert.equal(isPackagePubliclyVisible(legacy), true);
  assert.equal(isPackageBookable(legacy), true);
  assert.doesNotThrow(() => assertPackageBookable(legacy));

  const managerDto = toPackageDto(legacy);
  assert.equal(managerDto.availabilityStatus, "Available");
  assert.equal(managerDto.visibility, "Visible");
  assert.equal(managerDto.pricePerPerson, "850");

  const publicCard = toPublicPackageCardDto(legacy, "Wedding");
  assert.equal(publicCard.availabilityStatus, "Available");
  const publicDetail = toPublicPackageDetailDto(legacy, "Wedding", null);
  assert.equal(publicDetail.availabilityStatus, "Available");
});

test("Manager can update own package availability but cannot suppress Admin visibility fields", () => {
  const availability = parsePackageFields(
    { availabilityStatus: "Unavailable" },
    { partial: true, allowFeatured: false, allowAvailability: true },
  );
  assert.deepEqual(availability, { availabilityStatus: "Unavailable" });

  expectApiError(
    () =>
      parsePackageFields(
        { availabilityStatus: "Paused" },
        { partial: true, allowFeatured: false, allowAvailability: true },
      ),
    422,
    "VALIDATION_ERROR",
  );

  expectApiError(
    () =>
      parsePackageFields(
        { visibility: "Hidden" },
        { partial: true, allowFeatured: false, allowAvailability: true },
      ),
    422,
    "VALIDATION_ERROR",
  );

  const ownFilter = managerPackageOwnershipFilter(PACKAGE_ID, MANAGER_A);
  assert.equal(ownFilter._id?.equals(PACKAGE_ID), true);
  assert.equal(ownFilter.managerId?.equals(MANAGER_A), true);
  assert.equal(ownFilter.managerId?.equals(MANAGER_B), false);
});

test("Customer cannot call Manager availability update guard", () => {
  for (const role of ["Customer", "Admin"] as const) {
    const result = runRoleCheck("Catering Manager", role);
    assert.equal(result.nextCalls, 1);
    assert.ok(result.error instanceof ApiError);
    assert.equal(result.error.status, 403);
  }

  const manager = runRoleCheck("Catering Manager", "Catering Manager");
  assert.equal(manager.nextCalls, 1);
  assert.equal(manager.error, undefined);
});

test("Only Admin can update package visibility", () => {
  const hidden = parsePackageFields(
    { visibility: "Hidden" },
    { partial: true, allowFeatured: true, allowVisibility: true },
  );
  assert.deepEqual(hidden, { visibility: "Hidden" });

  const visible = parsePackageFields(
    { visibility: "Visible" },
    { partial: true, allowFeatured: true, allowVisibility: true },
  );
  assert.deepEqual(visible, { visibility: "Visible" });

  expectApiError(
    () =>
      parsePackageFields(
        { availabilityStatus: "Unavailable" },
        { partial: true, allowFeatured: true, allowVisibility: true },
      ),
    422,
    "VALIDATION_ERROR",
  );

  for (const role of ["Customer", "Catering Manager"] as const) {
    const result = runRoleCheck("Admin", role);
    assert.equal(result.nextCalls, 1);
    assert.ok(result.error instanceof ApiError);
    assert.equal(result.error.status, 403);
  }

  const admin = runRoleCheck("Admin", "Admin");
  assert.equal(admin.nextCalls, 1);
  assert.equal(admin.error, undefined);
});

test("public catalog filters depend on visibility only and accept legacy missing or null fields", () => {
  const filter = buildPublicPackageCatalogFilter({ isFeatured: true });
  assert.deepEqual(filter, {
    $and: [
      { isFeatured: true },
      { $or: [{ visibility: "Visible" }, { visibility: null }] },
    ],
  });
  assert.equal(JSON.stringify(filter).includes("availabilityStatus"), false);

  const categoryFilter = buildPublicPackageCatalogFilter({
    categoryId: CATEGORY_ID,
  });
  assert.deepEqual(categoryFilter, {
    $and: [
      { categoryId: CATEGORY_ID },
      { $or: [{ visibility: "Visible" }, { visibility: null }] },
    ],
  });
  assert.equal(JSON.stringify(categoryFilter).includes("availabilityStatus"), false);

  const legacyNull = packageDocument({
    visibility: null as unknown as undefined,
    availabilityStatus: null as unknown as undefined,
  });
  assert.equal(resolvePackageVisibility(legacyNull), "Visible");
  assert.equal(resolvePackageAvailability(legacyNull), "Available");
  assert.equal(isPackageBookable(legacyNull), true);
});

test("public bookable filter requires Visible and Available with legacy defaults", () => {
  const filter = buildPublicBookablePackageFilter({ isFeatured: true });
  assert.deepEqual(filter, {
    $and: [
      {
        $and: [
          { isFeatured: true },
          { $or: [{ visibility: "Visible" }, { visibility: null }] },
        ],
      },
      {
        $or: [
          { availabilityStatus: "Available" },
          { availabilityStatus: null },
        ],
      },
    ],
  });

  const defaultFilter = buildPublicBookablePackageFilter();
  assert.deepEqual(defaultFilter, {
    $and: [
      { $or: [{ visibility: "Visible" }, { visibility: null }] },
      {
        $or: [
          { availabilityStatus: "Available" },
          { availabilityStatus: null },
        ],
      },
    ],
  });
  assert.equal(JSON.stringify(filter).includes("Unavailable"), false);
  assert.equal(JSON.stringify(filter).includes("Hidden"), false);
});

test("hidden and unavailable packages cannot be booked and states remain independent", () => {
  const hiddenAvailable = packageDocument({
    availabilityStatus: "Available",
    visibility: "Hidden",
  });
  assert.equal(isPackagePubliclyVisible(hiddenAvailable), false);
  assert.equal(isPackageBookable(hiddenAvailable), false);
  expectApiError(() => assertPackageBookable(hiddenAvailable), 404, "NOT_FOUND");

  const visibleUnavailable = packageDocument({
    availabilityStatus: "Unavailable",
    visibility: "Visible",
  });
  assert.equal(isPackagePubliclyVisible(visibleUnavailable), true);
  assert.equal(isPackageBookable(visibleUnavailable), false);
  expectApiError(() => assertPackageBookable(visibleUnavailable), 409, "CONFLICT");

  const hiddenUnavailable = packageDocument({
    availabilityStatus: "Unavailable",
    visibility: "Hidden",
  });
  expectApiError(() => assertPackageBookable(hiddenUnavailable), 404, "NOT_FOUND");

  const bookable = packageDocument({
    availabilityStatus: "Available",
    visibility: "Visible",
  });
  assert.equal(isPackageBookable(bookable), true);
  assert.doesNotThrow(() => assertPackageBookable(bookable));

  const dto = toPackageDto(visibleUnavailable);
  assert.equal(dto.pricePerPerson, "850");
  assert.equal(dto.availabilityStatus, "Unavailable");
  assert.equal(dto.visibility, "Visible");
});
