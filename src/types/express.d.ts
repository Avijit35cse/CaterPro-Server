
import "express";
import type { UserRole } from "../modules/users/user.types.js";

declare global {
  namespace Express {
    interface Locals {
      requestId: string;
    }

    interface Request {
      auth?: {
        /** CaterPro users collection ObjectId as a string. */
        trustedUserId: string;

        /** Current authoritative role loaded from MongoDB. */
        trustedRole: UserRole;
      };
    }
  }
}

export {};
