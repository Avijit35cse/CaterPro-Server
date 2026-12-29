
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import type { Db, MongoClient } from "mongodb";
import { getDatabase, getMongoClient } from "../config/database.js";
import { getEnvironment } from "../config/env.js";
import {
  ensureCustomerProfileForAuthUser,
  syncApplicationProfileEmailForAuthUser,
} from "../modules/users/user.repository.js";

/**
 * Creates Better Auth using the application's shared MongoDB connection.
 *
 * Better Auth manages authentication identities separately from CaterPro
 * application profiles. The database hook synchronizes a newly created
 * authentication identity with the application users collection.
 */
function createAuth(database: Db, mongoClient: MongoClient) {
  const environment = getEnvironment();

  return betterAuth({
    appName: "CaterPro",
    // Browser auth requests reach the Server through the Client origin's
    // same-origin /api proxy, so generated callbacks must use that origin.
    baseURL: environment.clientUrl,
    secret: environment.betterAuthSecret,
    trustedOrigins: [environment.clientUrl],

    database: mongodbAdapter(database, {
      client: mongoClient,
    }),

    user: {
      modelName: "authUsers",
    },

    session: {
      modelName: "authSessions",
    },

    account: {
      modelName: "authAccounts",
    },

    verification: {
      modelName: "authVerifications",
    },

    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset: true,
    },

    ...(environment.googleClientId && environment.googleClientSecret
      ? {
          socialProviders: {
            google: {
              clientId: environment.googleClientId,
              clientSecret: environment.googleClientSecret,
            },
          },
        }
      : {}),

    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensureCustomerProfileForAuthUser(
              user.id,
              user.email,
              user.name,
            );
          },
        },
        update: {
          after: async (user) => {
            await syncApplicationProfileEmailForAuthUser(
              user.id,
              user.email,
            );
          },
        },
      },
    },

    plugins: [
      jwt({
        jwt: {
          // Keep JWT verification and direct JWKS access on the Server origin.
          issuer: environment.betterAuthUrl,
          audience: environment.betterAuthUrl,
        },
      }),
    ],
  });
}

// Infer the exact Auth type from our configured Better Auth instance.
type AuthInstance = ReturnType<typeof createAuth>;

let authInstance: AuthInstance | null = null;

export async function initializeAuth(): Promise<void> {
  if (authInstance) {
    return;
  }

  const database = await getDatabase();
  const mongoClient = getMongoClient();

  if (!mongoClient) {
    throw new Error(
      "MongoDB client must be connected before Better Auth initialization.",
    );
  }

  authInstance = createAuth(database, mongoClient);
}

export function getAuth(): AuthInstance {
  if (!authInstance) {
    throw new Error("Better Auth has not been initialized.");
  }

  return authInstance;
}
