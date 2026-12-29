import type { ObjectId } from "mongodb";
import type { UserInsertDocument } from "./user.types.js";

export type ProfileEmailSyncPlan =
  | { readonly action: "unchanged" }
  | { readonly action: "conflict" }
  | { readonly action: "set"; readonly email: string };

/**
 * Normalizes an authentication email for application-profile synchronization.
 * Empty or malformed values fail closed by returning null.
 */
export function normalizeAccountEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Decides whether the linked application profile email should be updated from
 * the authoritative Better Auth email.
 *
 * An email already owned by another application profile is a conflict and must
 * never be overwritten. Matching the existing email requires no write.
 */
export function planProfileEmailSync(input: {
  readonly currentUserId: string;
  readonly currentEmail: unknown;
  readonly authoritativeEmail: unknown;
  readonly emailOwnerId: string | null;
}): ProfileEmailSyncPlan {
  const authoritativeEmail = normalizeAccountEmail(input.authoritativeEmail);
  if (!authoritativeEmail) return { action: "unchanged" };

  if (normalizeAccountEmail(input.currentEmail) === authoritativeEmail) {
    return { action: "unchanged" };
  }

  if (
    input.emailOwnerId !== null &&
    input.emailOwnerId !== input.currentUserId
  ) {
    return { action: "conflict" };
  }

  return { action: "set", email: authoritativeEmail };
}

/**
 * Builds the new application profile inserted for a Better Auth identity.
 * Returns null when the authoritative email is missing or blank.
 */
export function buildCustomerProfileInsertDocument(input: {
  readonly userId: ObjectId;
  readonly authUserId: string;
  readonly email: string;
  readonly name: string;
  readonly now: Date;
}): UserInsertDocument | null {
  const email = normalizeAccountEmail(input.email);
  if (!email) return null;

  return {
    _id: input.userId,
    authUserId: input.authUserId,
    email,
    name: input.name,
    role: "Customer",
    createdAt: input.now,
    updatedAt: input.now,
  };
}
