import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";
import { buildPackageQueryFilter, parsePackageFields } from "../src/modules/packages/package-input.js";
import { ApiError } from "../src/utils/api-error.js";

const CATEGORY_ID = "0123456789abcdef01234567";
const EXISTING_MENU_ITEM_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const REMOVED_MENU_ITEM_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");

test("buildPackageQueryFilter validates price range ordering", () => {
  assert.throws(
    () =>
      buildPackageQueryFilter(
        { minPrice: "500", maxPrice: "100" },
        ["search", "categoryId", "minPrice", "maxPrice", "page", "limit"],
        { minPrice: "500", maxPrice: "100" },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.ok(error.details?.some((detail) => detail.field === "maxPrice"));
      return true;
    },
  );
});

test("buildPackageQueryFilter builds backend query filters and pagination", () => {
  const result = buildPackageQueryFilter(
    {
      search: "wedding feast",
      categoryId: CATEGORY_ID,
      minPrice: "100",
      maxPrice: "500",
      managerId: CATEGORY_ID,
    },
    ["search", "categoryId", "minPrice", "maxPrice", "managerId", "page", "limit"],
    {
      search: "wedding feast",
      categoryId: CATEGORY_ID,
      minPrice: "100",
      maxPrice: "500",
      managerId: CATEGORY_ID,
      page: "2",
      limit: "10",
    },
  );

  assert.equal(result.pagination.page, 2);
  assert.equal(result.pagination.limit, 10);
  assert.deepEqual(result.pagination.options, { skip: 10, limit: 10 });
  assert.deepEqual(Object.keys(result.filter), ["$and"]);
  assert.equal((result.filter as { $and?: unknown[] }).$and?.length, 4);
});

test("parsePackageFields requires embedded menu items on manager create", () => {
  assert.throws(
    () =>
      parsePackageFields(
        {
          categoryId: CATEGORY_ID,
          name: "Wedding Feast",
          shortDescription: "Short description",
          description: "Full description",
          images: ["https://example.com/package.jpg"],
          pricePerPerson: "1200",
          minimumGuestCount: 50,
        },
        { partial: false, allowFeatured: false },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.ok(error.details?.some((detail) => detail.field === "menuItems"));
      return true;
    },
  );
});

test("parsePackageFields rejects isFeatured on manager payloads", () => {
  assert.throws(
    () =>
      parsePackageFields(
        { isFeatured: true },
        { partial: true, allowFeatured: false },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.ok(error.details?.some((detail) => detail.field === "isFeatured"));
      return true;
    },
  );
});

test("parsePackageFields preserves existing menu item IDs, removes omitted items, and generates IDs for new items", () => {
  const fields = parsePackageFields(
    {
      menuItems: [
        {
          menuItemId: EXISTING_MENU_ITEM_ID.toHexString(),
          name: "Updated Main Course",
          foodCategory: "Main Course",
        },
        {
          name: "New Dessert",
          foodCategory: "Dessert",
        },
      ],
    },
    {
      partial: true,
      allowFeatured: false,
      existingMenuItems: [
        {
          menuItemId: EXISTING_MENU_ITEM_ID,
          name: "Original Main Course",
          foodCategory: "Main Course",
        },
        {
          menuItemId: REMOVED_MENU_ITEM_ID,
          name: "Removed Appetizer",
          foodCategory: "Appetizer",
        },
      ],
    },
  );

  assert.equal(fields.menuItems?.length, 2);
  const preserved = fields.menuItems![0]!;
  const added = fields.menuItems![1]!;
  assert.equal(preserved.menuItemId.toHexString(), EXISTING_MENU_ITEM_ID.toHexString());
  assert.equal(preserved.name, "Updated Main Course");
  assert.ok(added.menuItemId instanceof ObjectId);
  assert.notEqual(added.menuItemId.toHexString(), EXISTING_MENU_ITEM_ID.toHexString());
  assert.notEqual(added.menuItemId.toHexString(), REMOVED_MENU_ITEM_ID.toHexString());
  assert.match(added.menuItemId.toHexString(), /^[a-f0-9]{24}$/);
  assert.equal(
    new Set(fields.menuItems!.map((item) => item.menuItemId.toHexString())).size,
    2,
  );
});

test("parsePackageFields rejects invalid menuItemIds", () => {
  for (const invalidId of ["not-an-object-id", "", null, 123]) {
    assert.throws(
      () =>
        parsePackageFields(
          {
            menuItems: [
              {
                menuItemId: invalidId,
                name: "Dessert",
                foodCategory: "Dessert",
              },
            ],
          },
          { partial: true, allowFeatured: false },
        ),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 422);
        assert.equal(error.code, "VALIDATION_ERROR");
        assert.ok(
          error.details?.some((detail) => detail.field === "menuItems[0].menuItemId"),
        );
        return true;
      },
    );
  }
});

test("parsePackageFields rejects duplicate menuItemIds in the submitted menu array", () => {
  const repeatedId = EXISTING_MENU_ITEM_ID.toHexString();
  assert.throws(
    () =>
      parsePackageFields(
        {
          menuItems: [
            {
              menuItemId: repeatedId,
              name: "Main Course",
              foodCategory: "Main Course",
            },
            {
              menuItemId: repeatedId,
              name: "Duplicate Main Course",
              foodCategory: "Main Course",
            },
          ],
        },
        {
          partial: true,
          allowFeatured: false,
          existingMenuItems: [
            {
              menuItemId: EXISTING_MENU_ITEM_ID,
              name: "Main Course",
              foodCategory: "Main Course",
            },
          ],
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.ok(
        error.details?.some((detail) => detail.field === "menuItems[1].menuItemId"),
      );
      return true;
    },
  );
});

test("parsePackageFields rejects a supplied menuItemId that does not belong to the edited package", () => {
  const foreignId = new ObjectId("cccccccccccccccccccccccc");
  assert.throws(
    () =>
      parsePackageFields(
        {
          menuItems: [
            {
              menuItemId: foreignId.toHexString(),
              name: "Main Course",
              foodCategory: "Main Course",
            },
          ],
        },
        {
          partial: true,
          allowFeatured: false,
          existingMenuItems: [
            {
              menuItemId: EXISTING_MENU_ITEM_ID,
              name: "Original Main Course",
              foodCategory: "Main Course",
            },
          ],
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.ok(
        error.details?.some((detail) => detail.field === "menuItems[0].menuItemId"),
      );
      return true;
    },
  );
});
