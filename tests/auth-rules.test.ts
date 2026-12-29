import assert from "node:assert/strict";
import test from "node:test";
import {
  getBearerToken,
  getVerifiedSubject,
  isInactiveManagerAccount,
  readProfileRecoveryClaims,
} from "../src/middlewares/auth-rules.js";

test("getBearerToken accepts only a single bearer token", () => {
  assert.equal(getBearerToken("Bearer header.payload.signature"), "header.payload.signature");
  assert.equal(getBearerToken("bearer header.payload.signature"), "header.payload.signature");
  assert.equal(getBearerToken("  Bearer\theader.payload.signature  "), "header.payload.signature");

  for (const invalid of [
    undefined,
    "",
    "Bearer",
    "Bearer   ",
    "Basic abc",
    "Token abc",
    "Bearer two tokens",
  ]) {
    assert.equal(getBearerToken(invalid), null);
  }
});

test("getVerifiedSubject requires a non-empty string subject", () => {
  assert.equal(getVerifiedSubject({ sub: "auth-user-1" }), "auth-user-1");
  assert.equal(getVerifiedSubject({ sub: "  auth-user-1  " }), "auth-user-1");

  for (const payload of [
    {},
    { sub: undefined },
    { sub: null },
    { sub: "" },
    { sub: "   " },
    { sub: 123 },
    { sub: {} },
  ]) {
    assert.equal(getVerifiedSubject(payload), null);
  }
});

test("active Catering Manager remains eligible for Manager access", () => {
  assert.equal(
    isInactiveManagerAccount({ role: "Catering Manager", managerActive: true }),
    false,
  );
});

test("explicitly inactive Catering Manager is denied Manager access", () => {
  assert.equal(
    isInactiveManagerAccount({ role: "Catering Manager", managerActive: false }),
    true,
  );
});

test("legacy Catering Manager without managerActive remains eligible", () => {
  assert.equal(isInactiveManagerAccount({ role: "Catering Manager" }), false);
});

test("Admin and Customer accounts are unaffected by managerActive", () => {
  for (const role of ["Admin", "Customer"] as const) {
    assert.equal(isInactiveManagerAccount({ role, managerActive: false }), false);
    assert.equal(isInactiveManagerAccount({ role, managerActive: true }), false);
    assert.equal(isInactiveManagerAccount({ role }), false);
  }
});

test("unauthenticated requests are rejected before Manager status evaluation", () => {
  assert.equal(getBearerToken(undefined), null);
  assert.equal(getBearerToken(""), null);
  assert.equal(getVerifiedSubject({}), null);
});

test("readProfileRecoveryClaims requires non-empty string email and name", () => {
  assert.deepEqual(
    readProfileRecoveryClaims({ email: "  user@example.com ", name: "  Customer Name " }),
    { email: "user@example.com", name: "Customer Name" },
  );

  for (const payload of [
    {},
    { email: "user@example.com" },
    { name: "Customer Name" },
    { email: "", name: "Customer Name" },
    { email: "user@example.com", name: "   " },
    { email: 123, name: "Customer Name" },
    { email: "user@example.com", name: null },
  ]) {
    assert.equal(readProfileRecoveryClaims(payload), null);
  }
});
