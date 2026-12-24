
import type { RequestHandler } from "express";
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
} from "jose";
import { getEnvironment } from "../config/env.js";
import { ensureCustomerProfileForAuthUser, findUserByAuthUserId } from "../modules/users/user.repository.js";
import { ApiError } from "../utils/api-error.js";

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
    const authorization = req.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      throw new ApiError(
        401,
        "UNAUTHORIZED",
        "Authentication is required.",
      );
    }

    const token = authorization.slice("Bearer ".length).trim();

    if (!token) {
      throw new ApiError(
        401,
        "UNAUTHORIZED",
        "Authentication token is missing.",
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

    const authUserId = payload.sub;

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
      const email = payload.email;
      const name = payload.name;

      if (
        typeof email !== "string" ||
        email.trim().length === 0 ||
        typeof name !== "string" ||
        name.trim().length === 0
      ) {
        throw new ApiError(
          401,
          "UNAUTHORIZED",
          "The authentication identity cannot be synchronized.",
        );
      }

      applicationUser = await ensureCustomerProfileForAuthUser(
        authUserId,
        email,
        name,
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
