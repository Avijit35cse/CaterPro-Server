import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProfileUpdates,
  parseProfileUpdateInput,
} from "../src/modules/users/profile-rules.js";
import { ApiError } from "../src/utils/api-error.js";

test("customer profile update accepts personal fields and explicit clearing", () => {
  const fields = parseProfileUpdateInput(
    {
      name: "  Updated Customer  ",
      contactNumber: "",
      address: "  Dhaka  ",
      imageUrl: "",
    },
    false,
  );

  assert.deepEqual(fields, {
    name: "Updated Customer",
    contactNumber: "",
    address: "Dhaka",
    imageUrl: "",
  });
});

test("customer profile update rejects empty, privileged, and invalid payloads", () => {
  for (const action of [
    () => parseProfileUpdateInput({}, false),
    () => parseProfileUpdateInput({ businessName: "Not allowed" }, false),
    () => parseProfileUpdateInput({ name: 123 }, false),
    () => parseProfileUpdateInput({ contactNumber: "x".repeat(41) }, false),
    () => parseProfileUpdateInput({ address: "x".repeat(301) }, false),
    () => parseProfileUpdateInput({ imageUrl: "x".repeat(1001) }, false),
  ]) {
    assert.throws(action, (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "VALIDATION_ERROR");
      return true;
    });
  }
});

test("manager profile update accepts business fields and explicit clearing", () => {
  const fields = parseProfileUpdateInput(
    {
      businessName: "  Catering Co  ",
      businessDescription: "",
      businessContactNumber: "01700000000",
      businessAddress: "",
      businessImageUrl: "https://example.com/logo.png",
    },
    true,
  );

  assert.deepEqual(fields, {
    businessName: "Catering Co",
    businessDescription: "",
    businessContactNumber: "01700000000",
    businessAddress: "",
    businessImageUrl: "https://example.com/logo.png",
  });
});

test("applyProfileUpdates preserves untouched fields and removes cleared optional fields", () => {
  const customer = applyProfileUpdates(
    { contactNumber: "01711111111", address: "Old address", imageUrl: "old.png" },
    undefined,
    {
      name: "Customer",
      address: "",
      imageUrl: "new.png",
    },
    false,
  );

  assert.deepEqual(customer, {
    profile: {
      contactNumber: "01711111111",
      imageUrl: "new.png",
    },
  });
  assert.equal("businessProfile" in customer, false);

  const manager = applyProfileUpdates(
    { address: "Old" },
    {
      businessName: "Old Business",
      description: "Old description",
      contactNumber: "01722222222",
      address: "Old business address",
      imageUrl: "old-logo.png",
    },
    {
      businessDescription: "",
      businessAddress: "",
      businessImageUrl: "new-logo.png",
    },
    true,
  );

  assert.deepEqual(manager, {
    profile: { address: "Old" },
    businessProfile: {
      businessName: "Old Business",
      contactNumber: "01722222222",
      imageUrl: "new-logo.png",
    },
  });
});
