import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, ObjectId } from "mongodb";
import { buildPackageQueryFilter, parsePackageFields } from "../src/modules/packages/package-input.js";
import { ApiError } from "../src/utils/api-error.js";

const CATEGORY_ID = "0123456789abcdef01234567";
const EXISTING_MENU_ITEM_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const REMOVED_MENU_ITEM_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");

function validPackageInput() {
  return {
    categoryId: CATEGORY_ID,
    name: "Wedding Feast",
    shortDescription: "Short description",
    description: "Full description",
    images: ["https://example.com/package.jpg"],
    pricePerPerson: "1200",
    minimumGuestCount: 50,
    menuItems: [
      {
        name: "Kacchi Biryani",
        description: "Slow-cooked mutton and fragrant basmati rice",
        foodCategory: "Main Course",
      },
      {
        name: "Firni",
        description: "Traditional rice pudding",
        foodCategory: "Dessert",
      },
    ],
    additionalInformation: "Served buffet style",
  };
}

function expectPackageValidationError(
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
      `expected validation error for ${field}`,
    );
    return true;
  });
}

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

test("parsePackageFields allows Admin featured updates and rejects pending visibility fields", () => {
  const fields = parsePackageFields(
    { name: "  Updated Feast  ", isFeatured: true },
    { partial: true, allowFeatured: true },
  );
  assert.equal(fields.name, "Updated Feast");
  assert.equal(fields.isFeatured, true);

  assert.throws(
    () =>
      parsePackageFields(
        { isFeatured: "yes" },
        { partial: true, allowFeatured: true },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.ok(error.details?.some((detail) => detail.field === "isFeatured"));
      return true;
    },
  );

  assert.throws(
    () =>
      parsePackageFields(
        { visibility: "Hidden" },
        { partial: true, allowFeatured: true },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.ok(error.details?.some((detail) => detail.field === "visibility"));
      return true;
    },
  );

  assert.throws(
    () =>
      parsePackageFields(
        { managerId: "0123456789abcdef01234567" },
        { partial: true, allowFeatured: true },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.ok(error.details?.some((detail) => detail.field === "managerId"));
      return true;
    },
  );
});

test("parsePackageFields supports clearing optional additional information on partial updates", () => {
  assert.deepEqual(
    parsePackageFields(
      { additionalInformation: "   " },
      { partial: true, allowFeatured: true },
    ),
    { additionalInformation: "" },
  );

  const retained = parsePackageFields(
    { additionalInformation: "  Updated note  " },
    { partial: true, allowFeatured: true },
  );
  assert.equal(retained.additionalInformation, "Updated note");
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
          description: "Grilled chicken with vegetables",
          foodCategory: "Main Course",
        },
        {
          name: "New Dessert",
          description: "Sweet mango pudding",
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

test("parsePackageFields stores informational menu item prices without changing the fixed package price", () => {
  const fields = parsePackageFields(
    {
      pricePerPerson: "1200",
      menuItems: [
        {
          name: "Kacchi Biryani",
          description: "Slow-cooked mutton and fragrant basmati rice",
          foodCategory: "Main Course",
          price: "350.50",
        },
        {
          name: "Borhani",
          description: "Spiced yogurt drink",
          foodCategory: "Beverage",
        },
      ],
    },
    { partial: true, allowFeatured: false },
  );

  assert.equal(fields.pricePerPerson?.toString(), "1200");
  assert.equal(fields.menuItems?.length, 2);
  assert.equal(fields.menuItems?.[0]?.price?.toString(), "350.50");
  assert.equal(fields.menuItems?.[1]?.price, undefined);
});

test("parsePackageFields rejects invalid or non-positive menu item prices", () => {
  for (const invalidPrice of ["0", "-10", "abc", "1.23456", "1e3"]) {
    assert.throws(
      () =>
        parsePackageFields(
          {
            menuItems: [
              {
                name: "Dessert",
                description: "Sweet dessert",
                foodCategory: "Dessert",
                price: invalidPrice,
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
          error.details?.some((detail) => detail.field === "menuItems[0].price"),
        );
        return true;
      },
    );
  }
});

test("parsePackageFields preserves omitted existing item prices and clears an explicit empty price", () => {
  const existingMenuItems = [
    {
      menuItemId: EXISTING_MENU_ITEM_ID,
      name: "Original Main Course",
      foodCategory: "Main Course",
      price: Decimal128.fromString("250"),
    },
  ];

  const preserved = parsePackageFields(
    {
      menuItems: [
        {
          menuItemId: EXISTING_MENU_ITEM_ID.toHexString(),
          name: "Updated Main Course",
          description: "Grilled chicken with vegetables",
          foodCategory: "Main Course",
        },
      ],
    },
    { partial: true, allowFeatured: false, existingMenuItems },
  );
  assert.equal(preserved.menuItems?.[0]?.price?.toString(), "250");

  const cleared = parsePackageFields(
    {
      menuItems: [
        {
          menuItemId: EXISTING_MENU_ITEM_ID.toHexString(),
          name: "Updated Main Course",
          description: "Grilled chicken with vegetables",
          foodCategory: "Main Course",
          price: "   ",
        },
      ],
    },
    { partial: true, allowFeatured: false, existingMenuItems },
  );
  assert.equal(cleared.menuItems?.[0]?.price, undefined);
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
                description: "Sweet dessert",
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
              description: "Grilled chicken with vegetables",
              foodCategory: "Main Course",
            },
            {
              menuItemId: repeatedId,
              name: "Duplicate Main Course",
              description: "Another main course",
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
              description: "Grilled chicken with vegetables",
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

test("parsePackageFields accepts a complete valid package input", () => {
  const fields = parsePackageFields(validPackageInput(), {
    partial: false,
    allowFeatured: false,
  });

  assert.equal(fields.categoryId?.toHexString(), CATEGORY_ID);
  assert.equal(fields.name, "Wedding Feast");
  assert.equal(fields.shortDescription, "Short description");
  assert.equal(fields.description, "Full description");
  assert.deepEqual(fields.images, ["https://example.com/package.jpg"]);
  assert.equal(fields.pricePerPerson?.toString(), "1200");
  assert.equal(fields.minimumGuestCount?.valueOf(), 50);
  assert.equal(fields.menuItems?.length, 2);
  assert.equal(
    fields.menuItems?.[0]?.description,
    "Slow-cooked mutton and fragrant basmati rice",
  );
  assert.equal(fields.menuItems?.[1]?.description, "Traditional rice pudding");
  assert.equal(fields.additionalInformation, "Served buffet style");
});

test("parsePackageFields rejects empty package images on create and replacement", () => {
  expectPackageValidationError(
    () =>
      parsePackageFields(
        { ...validPackageInput(), images: [] },
        { partial: false, allowFeatured: false },
      ),
    "images",
    "Must be an array of 1 to 12 image URLs.",
  );

  expectPackageValidationError(
    () => parsePackageFields({ images: [] }, { partial: true, allowFeatured: false }),
    "images",
    "Must be an array of 1 to 12 image URLs.",
  );
});

test("parsePackageFields rejects invalid package image URLs", () => {
  for (const invalidUrl of [
    "not-a-url",
    "/images/package.jpg",
    "ftp://example.com/package.jpg",
    "javascript:alert(1)",
    "http:example.com",
    "https://example.com/package\timage.jpg",
    "https://example.com/package\nimage.jpg",
  ]) {
    expectPackageValidationError(
      () =>
        parsePackageFields(
          { ...validPackageInput(), images: [invalidUrl] },
          { partial: false, allowFeatured: false },
        ),
      "images[0]",
      "Must be a valid HTTP or HTTPS URL.",
    );
  }
});

test("parsePackageFields rejects empty and whitespace-only package image entries consistently", () => {
  for (const invalidImage of ["", "   "]) {
    expectPackageValidationError(
      () =>
        parsePackageFields(
          { ...validPackageInput(), images: [invalidImage] },
          { partial: false, allowFeatured: false },
        ),
      "images[0]",
      "This field is required.",
    );
  }
});

test("parsePackageFields reports the correct field for a later invalid package image", () => {
  expectPackageValidationError(
    () =>
      parsePackageFields(
        {
          ...validPackageInput(),
          images: [
            "https://example.com/valid-package.jpg",
            "ftp://example.com/invalid-package.jpg",
            "https://example.com/another-valid-package.jpg",
          ],
        },
        { partial: false, allowFeatured: false },
      ),
    "images[1]",
    "Must be a valid HTTP or HTTPS URL.",
  );
});

test("parsePackageFields accepts HTTP and HTTPS package image URLs", () => {
  const images = [
    "http://example.com/package-a.jpg",
    "https://example.com/package-b.jpg",
  ];
  const fields = parsePackageFields(
    { images },
    { partial: true, allowFeatured: false },
  );

  assert.deepEqual(fields.images, images);
});

test("parsePackageFields normalizes accepted package image URLs", () => {
  const fields = parsePackageFields(
    { images: ["  HTTPS://EXAMPLE.COM/Package.JPG  "] },
    { partial: true, allowFeatured: false },
  );

  assert.deepEqual(fields.images, ["https://example.com/Package.JPG"]);
});

test("parsePackageFields rejects empty menu items on create and replacement", () => {
  expectPackageValidationError(
    () =>
      parsePackageFields(
        { ...validPackageInput(), menuItems: [] },
        { partial: false, allowFeatured: false },
      ),
    "menuItems",
    "Must be an array of 1 to 100 items.",
  );

  expectPackageValidationError(
    () => parsePackageFields({ menuItems: [] }, { partial: true, allowFeatured: false }),
    "menuItems",
    "Must be an array of 1 to 100 items.",
  );
});

test("parsePackageFields requires a non-empty description for every menu item", () => {
  for (const description of [undefined, "", "   "]) {
    expectPackageValidationError(
      () =>
        parsePackageFields(
          {
            menuItems: [
              {
                name: "Dessert",
                ...(description !== undefined ? { description } : {}),
                foodCategory: "Dessert",
              },
            ],
          },
          { partial: true, allowFeatured: false },
        ),
      "menuItems[0].description",
    );
  }
});

test("parsePackageFields rejects invalid optional menu item image URLs", () => {
  for (const invalidUrl of [
    "not-a-url",
    "ftp://example.com/item.jpg",
    "javascript:alert(1)",
    "http:example.com/item.jpg",
    "https://example.com/item\timage.jpg",
    "https://example.com/item\nimage.jpg",
  ]) {
    expectPackageValidationError(
      () =>
        parsePackageFields(
          {
            menuItems: [
              {
                name: "Dessert",
                description: "Sweet dessert",
                foodCategory: "Dessert",
                imageUrl: invalidUrl,
              },
            ],
          },
          { partial: true, allowFeatured: false },
        ),
      "menuItems[0].imageUrl",
      "Must be a valid HTTP or HTTPS URL.",
    );
  }
});

test("parsePackageFields treats a whitespace-only optional menu item image URL as omitted", () => {
  const fields = parsePackageFields(
    {
      menuItems: [
        {
          name: "Dessert",
          description: "Sweet dessert",
          foodCategory: "Dessert",
          imageUrl: "   ",
        },
      ],
    },
    { partial: true, allowFeatured: false },
  );

  assert.equal(fields.menuItems?.[0]?.imageUrl, undefined);
});

test("parsePackageFields accepts and normalizes valid optional menu item image URLs", () => {
  const fields = parsePackageFields(
    {
      menuItems: [
        {
          name: "Dessert",
          description: "Sweet dessert",
          foodCategory: "Dessert",
          imageUrl: "  https://example.com/dessert.jpg  ",
        },
      ],
    },
    { partial: true, allowFeatured: false },
  );

  assert.equal(fields.menuItems?.[0]?.imageUrl, "https://example.com/dessert.jpg");
});

test("parsePackageFields allows PATCH requests that omit optional or unmodified fields", () => {
  const fields = parsePackageFields(
    { name: "Updated Feast" },
    { partial: true, allowFeatured: false },
  );

  assert.deepEqual(fields, { name: "Updated Feast" });
});
