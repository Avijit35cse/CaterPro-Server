import type { UserRole } from "../modules/users/user.types.js";

/**
 * Pure helpers for parsing authentication inputs before JWT verification and
 * for normalizing verified Better Auth JWT claims. Signature, issuer,
 * audience, and expiration checks remain in requireAuth via jose.
 */

/**
 * Returns true only for a Catering Manager explicitly marked inactive by an Admin.
 *
 * Legacy Manager records without `managerActive` remain allowed so existing
 * accounts are not silently locked out or modified. Only an explicit `false`
 * denies access.
 */
export function isInactiveManagerAccount(account: {
  readonly role: UserRole;
  readonly managerActive?: boolean;
}): boolean {
  return account.role === "Catering Manager" && account.managerActive === false;
}

/** Extracts a single compact bearer token from an Authorization header. */
export function getBearerToken(authorization: string | undefined): string | null {
  if (typeof authorization !== "string") return null;

  const match = /^Bearer[ \t]+(\S+)$/i.exec(authorization.trim());
  return match?.[1] ?? null;
}

/** Returns the verified JWT subject only when it is a non-empty string. */
export function getVerifiedSubject(payload: { readonly sub?: unknown }): string | null {
  if (typeof payload.sub !== "string") return null;

  const subject = payload.sub.trim();
  return subject.length > 0 ? subject : null;
}

/** Extracts a non-empty email claim from an already verified JWT. */
export function readVerifiedEmailClaim(payload: object): string | null {
  const claims = payload as { readonly email?: unknown };
  if (typeof claims.email !== "string") return null;

  const email = claims.email.trim();
  return email.length > 0 ? email : null;
}

/**
 * Extracts optional profile-recovery claims from an already verified JWT.
 * Both values must be non-empty strings before a missing application profile
 * may be created from them.
 */
export function readProfileRecoveryClaims(payload: object): {
  readonly email: string;
  readonly name: string;
} | null {
  const email = readVerifiedEmailClaim(payload);
  const claims = payload as { readonly name?: unknown };
  if (!email || typeof claims.name !== "string") {
    return null;
  }

  const name = claims.name.trim();
  if (name.length === 0) return null;

  return { email, name };
}
