import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";
import { APPROVED_INDEXES } from "../src/config/indexes.js";
import { COLLECTIONS } from "../src/config/collections.js";
import { ApiError } from "../src/utils/api-error.js";
import {
  buildWishlistItemFilter,
  buildWishlistItemInsert,
  parseWishlistItemInput,
} from "../src/modules/wishlist/wishlist-rules.js";

const CUSTOMER_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const PACKAGE_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");

function expectValidationError(action: () => unknown, field: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.ok(error.details?.some((detail) => detail.field === field));
    return true;
  });
}

test("wishlist input accepts one exact packageId", () => {
  assert.deepEqual(parseWishlistItemInput({ packageId: PACKAGE_ID.toHexString() }), {
    packageId: PACKAGE_ID,
  });
  expectValidationError(() => parseWishlistItemInput({}), "packageId");
  expectValidationError(() => parseWishlistItemInput({ packageId: "bad" }), "packageId");
  expectValidationError(
    () => parseWishlistItemInput({ packageId: PACKAGE_ID.toHexString(), customerId: CUSTOMER_ID.toHexString() }),
    "customerId",
  );
});

test("wishlist ownership filters always include trusted customerId", () => {
  assert.deepEqual(buildWishlistItemFilter(CUSTOMER_ID), { customerId: CUSTOMER_ID });
  assert.deepEqual(buildWishlistItemFilter(CUSTOMER_ID, PACKAGE_ID), {
    customerId: CUSTOMER_ID,
    packageId: PACKAGE_ID,
  });
  const insert = buildWishlistItemInsert(CUSTOMER_ID, PACKAGE_ID, new Date("2026-12-31T00:00:00.000Z"));
  assert.equal(insert.customerId, CUSTOMER_ID);
  assert.equal(insert.packageId, PACKAGE_ID);
  assert.equal("role" in insert, false);
  assert.equal("visibility" in insert, false);
});

test("wishlist duplicate-prevention indexes are approved", () => {
  const unique = APPROVED_INDEXES.find(
    (index) =>
      index.collection === COLLECTIONS.wishlistItems &&
      index.name === "wishlistItems_customerId_packageId_unique",
  );
  assert.ok(unique);
  assert.equal(unique.options.unique, true);
  assert.deepEqual(unique.key, { customerId: 1, packageId: 1 });
});
