import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/utils/api-error.js";
import {
  buildContactMessageInsert,
  parseContactMessageInput,
} from "../src/modules/contact/contact-rules.js";

function expectValidationError(action: () => unknown, field: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.ok(error.details?.some((detail) => detail.field === field));
    return true;
  });
}

test("contact input trims valid values and normalizes email", () => {
  const input = parseContactMessageInput({
    name: "  Customer Name ",
    email: "  Person@Example.COM ",
    subject: "  Booking question ",
    message: "  Please share package details. ",
  });

  assert.deepEqual(input, {
    name: "Customer Name",
    email: "person@example.com",
    subject: "Booking question",
    message: "Please share package details.",
  });
});

test("contact input rejects missing and invalid fields", () => {
  expectValidationError(
    () => parseContactMessageInput({ email: "a@b.com", subject: "Hi", message: "Hello" }),
    "name",
  );
  expectValidationError(
    () =>
      parseContactMessageInput({
        name: "Name",
        email: "not-an-email",
        subject: "Hi",
        message: "Hello",
      }),
    "email",
  );
  expectValidationError(
    () => parseContactMessageInput({ name: "Name", email: "a@b.com", message: "Hello" }),
    "subject",
  );
  expectValidationError(
    () => parseContactMessageInput({ name: "Name", email: "a@b.com", subject: "Hi" }),
    "message",
  );
  expectValidationError(
    () =>
      parseContactMessageInput({
        name: "Name",
        email: "a@b.com",
        subject: "Hi",
        message: "Hello",
        role: "Admin",
      }),
    "role",
  );
});

test("contact insert carries only validated fields and timestamps", () => {
  const now = new Date("2026-12-31T00:00:00.000Z");
  const insert = buildContactMessageInsert(
    { name: "Name", email: "person@example.com", subject: "Hi", message: "Hello" },
    now,
  );
  assert.deepEqual(insert, {
    name: "Name",
    email: "person@example.com",
    subject: "Hi",
    message: "Hello",
    createdAt: now,
    updatedAt: now,
  });
});
