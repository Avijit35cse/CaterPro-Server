
import { ObjectId, type ClientSession } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import { isDuplicateKeyError } from "../../data/mongo-errors.js";
import type {
  MongoFilter,
  MongoSort,
  MongoUpdate,
} from "../../data/mongo-types.js";
import {
  buildCustomerProfileInsertDocument,
  normalizeAccountEmail,
  planProfileEmailSync,
} from "./user-email-sync.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import type {
  ManagerBusinessProfileDocument,
  StoredUserDocument,
  UserDocument,
  UserInsertDocument,
  UserProfileDocument,
  UserRole,
} from "./user.types.js";
import {
  buildManagerActivationFilter,
  resolveRoleActivationState,
} from "./admin-user-rules.js";

export interface UserRepoDeps {
  readonly session?: ClientSession;
}

export interface ListUsersQuery {
  readonly filter?: MongoFilter<UserDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

export interface UserProfileUpdate {
  readonly name?: string;
  readonly profile?: UserProfileDocument;
  readonly businessProfile?: ManagerBusinessProfileDocument;
}

export type ProfileEmailSyncStatus =
  | "updated"
  | "unchanged"
  | "not_found"
  | "conflict"
  | "invalid";

const DEFAULT_USER_SORT: MongoSort = { createdAt: -1, _id: -1 };

async function getUsersCollection() {
  return getApplicationCollection<UserDocument>(COLLECTIONS.users);
}

type UsersCollection = Awaited<ReturnType<typeof getUsersCollection>>;

function withSession(
  deps?: UserRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

async function syncExistingUserProfileEmail(
  collection: UsersCollection,
  user: StoredUserDocument,
  authoritativeEmail: unknown,
  deps: UserRepoDeps | undefined,
  onlyWhenMissing: boolean,
): Promise<{
  readonly status: ProfileEmailSyncStatus;
  readonly user: StoredUserDocument;
}> {
  const normalizedEmail = normalizeAccountEmail(authoritativeEmail);
  if (!normalizedEmail) return { status: "invalid", user };

  const currentEmail = normalizeAccountEmail(user.email);
  if (onlyWhenMissing && currentEmail !== null) {
    return { status: "unchanged", user };
  }

  let emailOwnerId: string | null = null;
  if (currentEmail !== normalizedEmail) {
    const emailOwner = await collection.findOne(
      { email: normalizedEmail },
      withSession(deps),
    );
    emailOwnerId = emailOwner?._id.toHexString() ?? null;
  }

  const plan = planProfileEmailSync({
    currentUserId: user._id.toHexString(),
    currentEmail: user.email,
    authoritativeEmail: normalizedEmail,
    emailOwnerId,
  });

  if (plan.action === "unchanged") return { status: "unchanged", user };
  if (plan.action === "conflict") return { status: "conflict", user };

  try {
    const updated = await collection.findOneAndUpdate(
      { _id: user._id, authUserId: user.authUserId },
      { $set: { email: plan.email, updatedAt: new Date() } },
      {
        ...withSession(deps),
        returnDocument: "after",
      },
    );

    if (!updated) return { status: "not_found", user };
    return { status: "updated", user: updated };
  } catch (error) {
    // A concurrent write may claim the email after the pre-check. Never
    // overwrite or surface a raw duplicate-key failure; leave the profile as-is.
    if (isDuplicateKeyError(error)) return { status: "conflict", user };
    throw error;
  }
}

export async function createUser(
  input: UserInsertDocument,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument> {
  const collection = await getUsersCollection();
  const document: StoredUserDocument = {
    ...input,
    _id: input._id ?? new ObjectId(),
  };

  await collection.insertOne(document, withSession(deps));
  return document;
}

/**
 * Ensures that a Better Auth identity has a corresponding CaterPro
 * application profile.
 *
 * This operation is idempotent:
 * - A missing profile is created with the default Customer role and the
 *   authoritative Better Auth email.
 * - An existing profile's email is synchronized from Better Auth unless that
 *   email belongs to another application profile.
 * - Existing roles, authUserId linkage, and user-editable profile data are
 *   never overwritten.
 *
 * The unique authUserId index protects against duplicate profiles during
 * concurrent registration or recovery attempts. The unique email index rejects
 * a new profile whose authoritative email belongs to another profile.
 */
export async function ensureCustomerProfileForAuthUser(
  authUserId: string,
  email: string,
  name: string,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument> {
  const collection = await getUsersCollection();
  const now = new Date();
  const document = buildCustomerProfileInsertDocument({
    userId: new ObjectId(),
    authUserId,
    email,
    name,
    now,
  });

  if (!document) {
    throw new Error(
      "A valid authentication email is required to create a CaterPro application profile.",
    );
  }

  await collection.updateOne(
    { authUserId },
    {
      $setOnInsert: document,
    },
    {
      ...withSession(deps),
      upsert: true,
    },
  );

  const user = await collection.findOne(
    { authUserId },
    withSession(deps),
  );

  if (!user) {
    throw new Error(
      "CaterPro application profile could not be found after synchronization.",
    );
  }

  const synchronized = await syncExistingUserProfileEmail(
    collection,
    user,
    document.email,
    deps,
    false,
  );

  return synchronized.user;
}

/**
 * Synchronizes the application profile linked by authUserId with the current
 * Better Auth email after an authentication identity email update.
 */
export async function syncApplicationProfileEmailForAuthUser(
  authUserId: string,
  email: string,
  deps?: UserRepoDeps,
): Promise<ProfileEmailSyncStatus> {
  const collection = await getUsersCollection();
  const user = await collection.findOne(
    { authUserId },
    withSession(deps),
  );

  if (!user) return "not_found";

  const synchronized = await syncExistingUserProfileEmail(
    collection,
    user,
    email,
    deps,
    false,
  );

  return synchronized.status;
}

/**
 * Safely repairs an existing profile whose email is missing or blank using a
 * verified Better Auth email. Profiles with an existing email are untouched.
 */
export async function recoverMissingApplicationProfileEmailForAuthUser(
  authUserId: string,
  email: string,
  deps?: UserRepoDeps,
): Promise<ProfileEmailSyncStatus> {
  const collection = await getUsersCollection();
  const user = await collection.findOne(
    { authUserId },
    withSession(deps),
  );

  if (!user) return "not_found";

  const synchronized = await syncExistingUserProfileEmail(
    collection,
    user,
    email,
    deps,
    true,
  );

  return synchronized.status;
}

export async function findUserById(
  userId: ObjectId,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument | null> {
  const collection = await getUsersCollection();

  return collection.findOne({ _id: userId }, withSession(deps));
}

export async function findUserByAuthUserId(
  authUserId: string,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument | null> {
  const collection = await getUsersCollection();

  return collection.findOne({ authUserId }, withSession(deps));
}

export async function findUserByEmail(
  email: string,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument | null> {
  const collection = await getUsersCollection();

  return collection.findOne({ email }, withSession(deps));
}

export async function listUsers(
  query: ListUsersQuery,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument[]> {
  const collection = await getUsersCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      sort: query.sort ?? DEFAULT_USER_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countUsers(
  filter: MongoFilter<UserDocument> = {},
  deps?: UserRepoDeps,
): Promise<number> {
  const collection = await getUsersCollection();

  return collection.countDocuments(filter, withSession(deps));
}

export async function updateProfileById(
  userId: ObjectId,
  update: UserProfileUpdate,
  updatedAt: Date,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument | null> {
  const collection = await getUsersCollection();
  const updateDocument: MongoUpdate<UserDocument> = {
    $set: {
      updatedAt,
      ...(update.name !== undefined ? { name: update.name } : {}),
      ...(update.profile !== undefined ? { profile: update.profile } : {}),
      ...(update.businessProfile !== undefined
        ? { businessProfile: update.businessProfile }
        : {}),
    },
  };

  return collection.findOneAndUpdate(
    { _id: userId },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function setRoleById(
  userId: ObjectId,
  role: UserRole,
  updatedAt: Date,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument | null> {
  const collection = await getUsersCollection();
  const existing = await collection.findOne({ _id: userId }, withSession(deps));
  if (!existing) {
    return null;
  }

  const nextActivation = resolveRoleActivationState(existing, role);
  const setFields: Partial<UserDocument> & { updatedAt: Date } = {
    role: nextActivation.role,
    updatedAt,
    ...(nextActivation.managerActive !== undefined
      ? { managerActive: nextActivation.managerActive }
      : {}),
  };
  const unsetFields: Record<string, ""> = {};
  if (nextActivation.managerActive === undefined) {
    unsetFields.managerActive = "";
  }

  const updateDocument: MongoUpdate<UserDocument> = {
    $set: setFields,
    ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
  };

  return collection.findOneAndUpdate(
    { _id: userId },
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

/**
 * Admin-controlled manager activation/deactivation. Only Catering Manager
 * accounts may be toggled. requireAuth denies authenticated access while the
 * stored flag is explicitly false; reactivation takes effect on the next request.
 */
export async function setManagerActiveById(
  userId: ObjectId,
  managerActive: boolean,
  updatedAt: Date,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument | null> {
  const collection = await getUsersCollection();

  return collection.findOneAndUpdate(
    buildManagerActivationFilter(userId),
    { $set: { managerActive, updatedAt } },
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}
