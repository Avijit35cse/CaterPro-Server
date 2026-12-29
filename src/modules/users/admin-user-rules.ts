import type { ObjectId } from "mongodb";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import {
  assertAllowedBodyKeys,
  parseEnumValue,
  throwIfInvalid,
} from "../shared/validation.js";
import { USER_ROLES, type UserRole } from "./user.types.js";

const MANAGER_ACTIVATION_BODY_KEYS = ["managerActive"] as const;
const ROLE_CHANGE_BODY_KEYS = ["role"] as const;
const MANAGER_ACCESS_DECISION_BODY_KEYS = ["decision"] as const;

export const MANAGER_ACCESS_DECISION_VALUES = ["Approved", "Rejected"] as const;
export type ManagerAccessDecision = (typeof MANAGER_ACCESS_DECISION_VALUES)[number];

export interface RoleActivationState {
  readonly role: UserRole;
  readonly managerActive?: boolean;
}

export interface ResolvedRoleActivationState {
  readonly role: UserRole;
  readonly managerActive?: boolean;
}

/**
 * Resolves how role changes affect the Manager activation flag.
 *
 * - Non-manager target roles always clear any previous `managerActive` state.
 * - Promoting a non-manager into Catering Manager explicitly activates the account.
 * - Re-applying Catering Manager to an already-Manager account preserves the
 *   existing activation state, including legacy absence for undeactivated managers.
 */
export function resolveRoleActivationState(
  current: RoleActivationState,
  nextRole: UserRole,
): ResolvedRoleActivationState {
  if (nextRole !== "Catering Manager") {
    return { role: nextRole };
  }

  if (current.role === "Catering Manager") {
    return {
      role: nextRole,
      ...(current.managerActive !== undefined
        ? { managerActive: current.managerActive }
        : {}),
    };
  }

  return { role: nextRole, managerActive: true };
}

/**
 * Manager activation/deactivation must only target Catering Manager accounts;
 * Customer/Admin targets are rejected with 404 rather than silently updated.
 */
export function buildManagerActivationFilter(userId: ObjectId): {
  readonly _id: ObjectId;
  readonly role: "Catering Manager";
} {
  return { _id: userId, role: "Catering Manager" };
}

/** Validates the Admin-only manager activation/deactivation body. */
export function parseManagerActivationInput(
  body: unknown,
): { readonly managerActive: boolean } {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, MANAGER_ACTIVATION_BODY_KEYS, details);

  if (raw.managerActive === undefined) {
    details.push({ field: "managerActive", message: "This field is required." });
  } else if (typeof raw.managerActive !== "boolean") {
    details.push({ field: "managerActive", message: "Must be true or false." });
  }

  throwIfInvalid(details);
  return { managerActive: raw.managerActive as boolean };
}

/** Validates the Admin-only user role-change body (role values are fixed). */
export function parseAdminRoleChangeInput(
  body: unknown,
): { readonly role: UserRole } {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, ROLE_CHANGE_BODY_KEYS, details);
  const role = parseEnumValue(raw.role, "role", USER_ROLES, details);

  if (raw.role === undefined) {
    details.push({ field: "role", message: "This field is required." });
  }

  throwIfInvalid(details);
  return { role: role! };
}

function idsMatch(
  first: ObjectId | string,
  second: ObjectId | string,
): boolean {
  const firstHex = typeof first === "string" ? first : first.toHexString();
  const secondHex = typeof second === "string" ? second : second.toHexString();
  return firstHex.toLowerCase() === secondHex.toLowerCase();
}

/**
 * Backend rejection of self-role changes (FR-AUTH-004).
 * Target identity comes from the Admin-only path parameter; actor identity
 * comes from the trusted authentication context only.
 */
export function assertNotSelfRoleChange(
  adminId: ObjectId | string,
  targetUserId: ObjectId | string,
): void {
  if (idsMatch(adminId, targetUserId)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "Admins cannot change their own role. Another authorized Admin action is required.",
    );
  }
}

/** Backend rejection of self-approval/self-rejection on Manager-access requests. */
export function assertNotSelfManagerAccessDecision(
  adminId: ObjectId | string,
  requesterUserId: ObjectId | string,
): void {
  if (idsMatch(adminId, requesterUserId)) {
    throw new ApiError(
      409,
      "CONFLICT",
      "Admins cannot decide their own manager access request.",
    );
  }
}

/**
 * Approval is only valid when the requester still exists and currently has the
 * Customer role. Rejection never grants a role and leaves the user unchanged.
 */
export function assertManagerApprovalEligible(
  decision: ManagerAccessDecision,
  candidate: { readonly role: UserRole } | null,
): void {
  if (decision !== "Approved") return;

  if (!candidate) {
    throw new ApiError(
      409,
      "CONFLICT",
      "The request user no longer exists and cannot be approved.",
    );
  }
  if (candidate.role !== "Customer") {
    throw new ApiError(
      409,
      "CONFLICT",
      "Only a Customer account is eligible for Catering Manager approval.",
    );
  }
}

/** Validates the Admin decision payload for a Manager-access request. */
export function parseManagerAccessDecisionInput(
  body: unknown,
): { readonly decision: ManagerAccessDecision } {
  const details: ApiErrorDetail[] = [];
  const raw = assertAllowedBodyKeys(body, MANAGER_ACCESS_DECISION_BODY_KEYS, details);
  const decision = parseEnumValue(
    raw.decision,
    "decision",
    MANAGER_ACCESS_DECISION_VALUES,
    details,
  );

  if (raw.decision === undefined) {
    details.push({ field: "decision", message: "This field is required." });
  }

  throwIfInvalid(details);
  return { decision: decision! };
}

/**
 * Approval grants the Catering Manager role; rejection grants no role
 * and leaves the user's current role unchanged (BR-AUTH-004/005).
 */
export function managerAccessApprovalRole(
  decision: ManagerAccessDecision,
): Extract<UserRole, "Catering Manager"> | undefined {
  return decision === "Approved" ? "Catering Manager" : undefined;
}
