import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, Int32, ObjectId } from "mongodb";
import { normalizeCaterManagerBusinessName, toPublicPackageCardDto, toPublicPackageDetailDto } from "../src/modules/packages/catalog.dto.js";
import type { StoredPackageDocument } from "../src/modules/packages/package.types.js";
import type { StoredUserDocument } from "../src/modules/users/user.types.js";

const NOW = new Date("2026-12-31T00:00:00.000Z");
const PACKAGE_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const MANAGER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const CATEGORY_ID = new ObjectId("cccccccccccccccccccccccc");

test("legacy CaterManger business name is corrected only on exact display matches", () => {
  assert.equal(normalizeCaterManagerBusinessName("CaterManger"), "CaterPro CaterManager");
  assert.equal(normalizeCaterManagerBusinessName("Catering Co"), "Catering Co");
  assert.equal(normalizeCaterManagerBusinessName("CaterManger Ltd"), "CaterManger Ltd");
});

test("public package detail normalizes legacy business and manager display names", () => {
  const pkg = {
    _id: PACKAGE_ID,
    managerId: MANAGER_ID,
    categoryId: CATEGORY_ID,
    name: "Wedding Feast",
    shortDescription: "Wedding package",
    description: "Full package",
    images: [],
    pricePerPerson: Decimal128.fromString("850"),
    minimumGuestCount: new Int32(10),
    menuItems: [],
    createdAt: NOW,
    updatedAt: NOW,
  } as StoredPackageDocument;
  const manager = {
    _id: MANAGER_ID,
    authUserId: "auth-manager",
    email: "manager@example.com",
    name: "CaterManger",
    role: "Catering Manager",
    businessProfile: { businessName: "CaterManger" },
    createdAt: NOW,
    updatedAt: NOW,
  } as StoredUserDocument;

  const detail = toPublicPackageDetailDto(pkg, "Wedding", manager);
  assert.equal(detail.managerBusinessInfo?.businessName, "CaterPro CaterManager");
  assert.equal(detail.managerBusinessInfo?.managerName, "CaterPro CaterManager");
  assert.equal(toPublicPackageCardDto(pkg, "Wedding").name, "Wedding Feast");
});
