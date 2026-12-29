
import type { RequestHandler } from "express";
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
} from "jose";
import { getEnvironment } from "../config/env.js";
import {
  ensureCustomerProfileForAuthUser,
  findUserByAuthUserId,
  recoverMissingApplicationProfileEmailForAuthUser,
} from "../modules/users/user.repository.js";
import { ApiError } from "../utils/api-error.js";
import {
  getBearerToken,
  getVerifiedSubject,
  isInactiveManagerAccount,
  readProfileRecoveryClaims,
  readVerifiedEmailClaim,
} from "./auth-rules.js";

const environment = getEnvironment();

/**
 * Better Auth exposes its public signing keys through this endpoint.
 * Express uses these keys to verify JWT signatures.
 */
const jwksUrl = new URL(
  "/api/auth/jwks",
  environment.betterAuthUrl,
);

const remoteJwks = createRemoteJWKSet(jwksUrl);

export const requireAuth: RequestHandler = async (
  req,
  res,
  next,
) => {
  try {
    const token = getBearerToken(req.get("authorization"));

    if (!token) {
      throw new ApiError(
        401,
        "UNAUTHORIZED",
        "Authentication is required.",
      );
    }

    let payload;

    try {
      const verified = await jwtVerify(token, remoteJwks, {
        algorithms: ["EdDSA"],
        issuer: environment.betterAuthUrl,
        audience: environment.betterAuthUrl,
        requiredClaims: ["sub", "exp"],
        clockTolerance: 5,
      });

      payload = verified.payload;
    } catch (error) {
      if (error instanceof errors.JOSEError) {
        throw new ApiError(
          401,
          "UNAUTHORIZED",
          "Authentication token is invalid or expired.",
        );
      }

      // Network/JWKS infrastructure errors must not be disguised
      // as invalid user credentials.
      throw error;
    }

    const authUserId = getVerifiedSubject(payload);

    if (!authUserId) {
      throw new ApiError(
        401,
        "UNAUTHORIZED",
        "Authentication identity is missing.",
      );
    }

    let applicationUser =
      await findUserByAuthUserId(authUserId);

    // Recover a missing application profile using only verified
    // Better Auth JWT claims. Existing profiles are never overwritten.
    if (!applicationUser) {
      const recovery = readProfileRecoveryClaims(payload);
      if (!recovery) {
        throw new ApiError(
          401,
          "UNAUTHORIZED",
          "The authentication identity cannot be synchronized.",
        );
      }

      applicationUser = await ensureCustomerProfileForAuthUser(
        authUserId,
        recovery.email,
        recovery.name,
      );
    } else if (!applicationUser.email?.trim()) {
      // Safely repair a legacy profile with missing email from a verified JWT
      // claim. Conflicts with another profile leave the record unchanged.
      const verifiedEmail = readVerifiedEmailClaim(payload);
      if (verifiedEmail) {
        const status = await recoverMissingApplicationProfileEmailForAuthUser(
          authUserId,
          verifiedEmail,
        );
        if (status === "updated") {
          applicationUser =
            (await findUserByAuthUserId(authUserId)) ?? applicationUser;
        }
      }
    }

    if (isInactiveManagerAccount(applicationUser)) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "This Catering Manager account is inactive. Contact an Admin to reactivate it.",
      );
    }

    req.auth = {
      trustedUserId: applicationUser._id.toHexString(),
      trustedRole: applicationUser.role,
    };

    next();
  } catch (error) {
    next(error);
  }
};
