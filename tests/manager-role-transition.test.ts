import assert from "node:assert/strict";
import test from "node:test";
import {
  managerAccessApprovalRole,
  resolveRoleActivationState,
} from "../src/modules/users/admin-user-rules.js";

test("deactivated Manager becomes active when promoted again after demotion to Customer", () => {
  const demoted = resolveRoleActivationState(
    { role: "Catering Manager", managerActive: false },
    "Customer",
  );
  assert.deepEqual(demoted, { role: "Customer" });
  assert.equal("managerActive" in demoted, false);

  const promoted = resolveRoleActivationState(demoted, "Catering Manager");
  assert.deepEqual(promoted, {
    role: "Catering Manager",
    managerActive: true,
  });
});

test("active Manager becomes active when promoted again after demotion to Customer", () => {
  const demoted = resolveRoleActivationState(
    { role: "Catering Manager", managerActive: true },
    "Customer",
  );
  assert.deepEqual(demoted, { role: "Customer" });
  assert.equal("managerActive" in demoted, false);

  const promoted = resolveRoleActivationState(demoted, "Catering Manager");
  assert.deepEqual(promoted, {
    role: "Catering Manager",
    managerActive: true,
  });
});

test("Customer approved for Manager access is explicitly activated", () => {
  const approvalRole = managerAccessApprovalRole("Approved");
  assert.equal(approvalRole, "Catering Manager");

  const promoted = resolveRoleActivationState(
    { role: "Customer" },
    approvalRole!,
  );
  assert.deepEqual(promoted, {
    role: "Catering Manager",
    managerActive: true,
  });
});

test("Manager role updates preserve existing activation state and legacy absence", () => {
  assert.deepEqual(
    resolveRoleActivationState(
      { role: "Catering Manager", managerActive: false },
      "Catering Manager",
    ),
    { role: "Catering Manager", managerActive: false },
  );
  assert.deepEqual(
    resolveRoleActivationState(
      { role: "Catering Manager", managerActive: true },
      "Catering Manager",
    ),
    { role: "Catering Manager", managerActive: true },
  );
  assert.deepEqual(
    resolveRoleActivationState({ role: "Catering Manager" }, "Catering Manager"),
    { role: "Catering Manager" },
  );
});

test("non-manager role changes clear stale manager activation state", () => {
  const demoted = resolveRoleActivationState(
    { role: "Catering Manager", managerActive: false },
    "Admin",
  );
  assert.deepEqual(demoted, { role: "Admin" });

  const sameNonManagerRole = resolveRoleActivationState(
    { role: "Customer", managerActive: false },
    "Admin",
  );
  assert.deepEqual(sameNonManagerRole, { role: "Admin" });
});
