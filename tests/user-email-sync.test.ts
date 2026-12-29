import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";
import {
  buildCustomerProfileInsertDocument,
  normalizeAccountEmail,
  planProfileEmailSync,
} from "../src/modules/users/user-email-sync.js";

const USER_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const OTHER_USER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const NOW = new Date("2026-12-29T00:00:00.000Z");

test("profile creation synchronizes trimmed Better Auth email and preserves authUserId linkage", () => {
  const document = buildCustomerProfileInsertDocument({
    userId: USER_ID,
    authUserId: "auth-user-123",
    email: "  customer@example.com  ",
    name: "Customer Name",
    now: NOW,
  });

  assert.ok(document);
  assert.equal(document._id.equals(USER_ID), true);
  assert.equal(document.authUserId, "auth-user-123");
  assert.equal(document.email, "customer@example.com");
  assert.equal(document.name, "Customer Name");
  assert.equal(document.role, "Customer");
  assert.equal(document.createdAt, NOW);
  assert.equal(document.updatedAt, NOW);
});

test("profile creation is rejected when the authoritative email is blank", () => {
  assert.equal(
    buildCustomerProfileInsertDocument({
      userId: USER_ID,
      authUserId: "auth-user-123",
      email: "   ",
      name: "Customer Name",
      now: NOW,
    }),
    null,
  );
  assert.equal(normalizeAccountEmail("   "), null);
  assert.equal(normalizeAccountEmail(undefined), null);
});

test("existing profile with missing or blank email is repaired from Better Auth", () => {
  for (const currentEmail of [undefined, "", "   "]) {
    assert.deepEqual(
      planProfileEmailSync({
        currentUserId: USER_ID.toHexString(),
        currentEmail,
        authoritativeEmail: "  customer@example.com ",
        emailOwnerId: null,
      }),
      { action: "set", email: "customer@example.com" },
    );
  }
});

test("Better Auth email update replaces a stale linked profile email", () => {
  assert.deepEqual(
    planProfileEmailSync({
      currentUserId: USER_ID.toHexString(),
      currentEmail: "old@example.com",
      authoritativeEmail: "new@example.com",
      emailOwnerId: USER_ID.toHexString(),
    }),
    { action: "set", email: "new@example.com" },
  );
});

test("email conflict never overwrites another application user", () => {
  assert.deepEqual(
    planProfileEmailSync({
      currentUserId: USER_ID.toHexString(),
      currentEmail: "old@example.com",
      authoritativeEmail: "taken@example.com",
      emailOwnerId: OTHER_USER_ID.toHexString(),
    }),
    { action: "conflict" },
  );
});

test("unchanged email and blank authoritative email require no write", () => {
  assert.deepEqual(
    planProfileEmailSync({
      currentUserId: USER_ID.toHexString(),
      currentEmail: "customer@example.com",
      authoritativeEmail: " customer@example.com ",
      emailOwnerId: OTHER_USER_ID.toHexString(),
    }),
    { action: "unchanged" },
  );

  assert.deepEqual(
    planProfileEmailSync({
      currentUserId: USER_ID.toHexString(),
      currentEmail: "customer@example.com",
      authoritativeEmail: "   ",
      emailOwnerId: null,
    }),
    { action: "unchanged" },
  );
});
