import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";
import {
  assertManagerApprovalEligible,
  assertNotSelfManagerAccessDecision,
  assertNotSelfRoleChange,
  buildManagerActivationFilter,
  managerAccessApprovalRole,
  MANAGER_ACCESS_DECISION_VALUES,
  parseAdminRoleChangeInput,
  parseManagerAccessDecisionInput,
  parseManagerActivationInput,
  type ManagerAccessDecision,
} from "../src/modules/users/admin-user-rules.js";
import { USER_ROLES, type UserRole } from "../src/modules/users/user.types.js";
import { ApiError } from "../src/utils/api-error.js";

const ADMIN_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const OTHER_USER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");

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

test("manager activation input accepts boolean values only", () => {
  assert.deepEqual(parseManagerActivationInput({ managerActive: true }), {
    managerActive: true,
  });
  assert.deepEqual(parseManagerActivationInput({ managerActive: false }), {
    managerActive: false,
  });

  for (const invalid of ["true", "false", 1, 0, null, [], {}]) {
    expectValidationError(
      () => parseManagerActivationInput({ managerActive: invalid }),
      "managerActive",
      "Must be true or false.",
    );
  }
});

test("manager activation input requires the field and rejects extra properties", () => {
  expectValidationError(
    () => parseManagerActivationInput({}),
    "managerActive",
    "This field is required.",
  );
  expectValidationError(
    () => parseManagerActivationInput(null),
    "managerActive",
    "This field is required.",
  );
  expectValidationError(
    () => parseManagerActivationInput({ managerActive: true, role: "Admin" }),
    "role",
    "This field cannot be supplied by the client.",
  );
  expectValidationError(
    () => parseManagerActivationInput({ managerActive: false, note: "test" }),
    "note",
    "Unknown request field.",
  );
});

test("manager activation filter always targets a Catering Manager account", () => {
  const filter = buildManagerActivationFilter(ADMIN_ID);
  assert.equal(filter._id, ADMIN_ID);
  assert.equal(filter.role, "Catering Manager");
  assert.deepEqual(Object.keys(filter).sort(), ["_id", "role"]);
});

test("admin role-change input accepts every supported role", () => {
  for (const role of USER_ROLES) {
    assert.deepEqual(parseAdminRoleChangeInput({ role }), { role });
  }
});

test("admin role-change input rejects missing, invalid, and extra fields", () => {
  expectValidationError(
    () => parseAdminRoleChangeInput({}),
    "role",
    "This field is required.",
  );

  for (const invalid of ["Manager", "customer", "SuperAdmin", "", 1, true, null]) {
    expectValidationError(
      () => parseAdminRoleChangeInput({ role: invalid }),
      "role",
      `Must be one of: ${USER_ROLES.join(", ")}.`,
    );
  }

  expectValidationError(
    () => parseAdminRoleChangeInput({ role: "Admin", permissions: ["all"] }),
    "permissions",
    "Unknown request field.",
  );
});

test("self-role changes are rejected while changes to another user are allowed", () => {
  const expectedMessage =
    "Admins cannot change their own role. Another authorized Admin action is required.";

  expectConflict(
    () => assertNotSelfRoleChange(ADMIN_ID, ADMIN_ID.toHexString()),
    expectedMessage,
  );
  expectConflict(
    () => assertNotSelfRoleChange(ADMIN_ID.toHexString(), ADMIN_ID),
    expectedMessage,
  );
  expectConflict(
    () =>
      assertNotSelfRoleChange(
        ADMIN_ID.toHexString().toUpperCase(),
        ADMIN_ID.toHexString().toLowerCase(),
      ),
    expectedMessage,
  );

  assert.doesNotThrow(() =>
    assertNotSelfRoleChange(ADMIN_ID, OTHER_USER_ID),
  );
});

test("manager-access self decisions are rejected while other users are allowed", () => {
  const expectedMessage =
    "Admins cannot decide their own manager access request.";

  expectConflict(
    () => assertNotSelfManagerAccessDecision(ADMIN_ID, ADMIN_ID),
    expectedMessage,
  );
  assert.doesNotThrow(() =>
    assertNotSelfManagerAccessDecision(ADMIN_ID, OTHER_USER_ID),
  );
});

test("manager-access approval is eligible only for an existing Customer", () => {
  assert.doesNotThrow(() =>
    assertManagerApprovalEligible("Approved", { role: "Customer" }),
  );

  for (const role of ["Catering Manager", "Admin"] as const) {
    expectConflict(
      () => assertManagerApprovalEligible("Approved", { role }),
      "Only a Customer account is eligible for Catering Manager approval.",
    );
  }

  expectConflict(
    () => assertManagerApprovalEligible("Approved", null),
    "The request user no longer exists and cannot be approved.",
  );
});

test("manager-access rejection does not require an eligible Customer", () => {
  for (const candidate of [
    { role: "Customer" },
    { role: "Catering Manager" },
    { role: "Admin" },
    null,
  ] as readonly ({ readonly role: UserRole } | null)[]) {
    assert.doesNotThrow(() =>
      assertManagerApprovalEligible("Rejected", candidate),
    );
  }
});

test("manager-access decision input accepts only Approved and Rejected", () => {
  assert.deepEqual(MANAGER_ACCESS_DECISION_VALUES, ["Approved", "Rejected"]);
  for (const decision of MANAGER_ACCESS_DECISION_VALUES) {
    assert.deepEqual(parseManagerAccessDecisionInput({ decision }), { decision });
  }

  expectValidationError(
    () => parseManagerAccessDecisionInput({}),
    "decision",
    "This field is required.",
  );
  for (const invalid of ["Approved ", "approved", "Reject", "Pending", 1, null]) {
    expectValidationError(
      () => parseManagerAccessDecisionInput({ decision: invalid }),
      "decision",
      "Must be one of: Approved, Rejected.",
    );
  }
  expectValidationError(
    () =>
      parseManagerAccessDecisionInput({
        decision: "Approved",
        reviewedBy: "admin",
      }),
    "reviewedBy",
    "Unknown request field.",
  );
});

test("approval grants Catering Manager while rejection grants no role", () => {
  const approved: ManagerAccessDecision = "Approved";
  const rejected: ManagerAccessDecision = "Rejected";

  assert.equal(managerAccessApprovalRole(approved), "Catering Manager");
  assert.equal(managerAccessApprovalRole(rejected), undefined);
});
