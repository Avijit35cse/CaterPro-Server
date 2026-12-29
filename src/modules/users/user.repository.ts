
import { ObjectId, type ClientSession } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type {
  MongoFilter,
  MongoSort,
  MongoUpdate,
} from "../../data/mongo-types.js";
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

const DEFAULT_USER_SORT: MongoSort = { createdAt: -1, _id: -1 };

async function getUsersCollection() {
  return getApplicationCollection<UserDocument>(COLLECTIONS.users);
}

function withSession(
  deps?: UserRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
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
 * - A missing profile is created with the default Customer role.
 * - An existing profile is left unchanged.
 * - Existing roles and user-editable profile data are never overwritten.
 *
 * The unique authUserId index protects against duplicate profiles during
 * concurrent registration or recovery attempts.
 *
 * A duplicate email belonging to another application profile is not
 * automatically linked to this identity. The unique email index rejects it.
 */
export async function ensureCustomerProfileForAuthUser(
  authUserId: string,
  email: string,
  name: string,
  deps?: UserRepoDeps,
): Promise<StoredUserDocument> {
  const collection = await getUsersCollection();
  const now = new Date();

  const document: UserInsertDocument = {
    _id: new ObjectId(),
    authUserId,
    email,
    name,
    role: "Customer",
    createdAt: now,
    updatedAt: now,
  };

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

  return user;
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
