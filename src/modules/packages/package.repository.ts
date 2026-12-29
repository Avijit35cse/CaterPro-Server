import { ObjectId, type ClientSession } from "mongodb";
import { COLLECTIONS } from "../../config/collections.js";
import { getApplicationCollection } from "../../data/collection.js";
import type {
  MongoFilter,
  MongoProjection,
  MongoSort,
  MongoUpdate,
} from "../../data/mongo-types.js";
import type { MongoPaginationOptions } from "../../data/pagination.js";
import type {
  PackageDocument,
  PackageInsertDocument,
  StoredPackageDocument,
} from "./package.types.js";

export interface PackageRepoDeps {
  readonly session?: ClientSession;
}

export interface ListPackagesQuery {
  readonly filter?: MongoFilter<PackageDocument>;
  readonly projection?: MongoProjection<PackageDocument>;
  readonly sort?: MongoSort;
  readonly pagination: MongoPaginationOptions;
}

export type PackageUpdate = Partial<
  Pick<
    PackageDocument,
    | "categoryId"
    | "name"
    | "shortDescription"
    | "description"
    | "images"
    | "pricePerPerson"
    | "minimumGuestCount"
    | "menuItems"
    | "additionalInformation"
    | "isFeatured"
    | "availabilityStatus"
    | "visibility"
  >
>;

/** Manager-editable fields exclude Admin-controlled visibility and featured state. */
export type ManagerPackageUpdate = Omit<
  PackageUpdate,
  "isFeatured" | "visibility"
>;

const DEFAULT_PACKAGE_SORT: MongoSort = { updatedAt: -1, _id: -1 };

/** Every Manager package mutation/read is scoped by both package and owner id. */
export function managerPackageOwnershipFilter(
  packageId: ObjectId,
  managerId: ObjectId,
): MongoFilter<PackageDocument> {
  return { _id: packageId, managerId };
}

async function getPackagesCollection() {
  return getApplicationCollection<PackageDocument>(COLLECTIONS.packages);
}

function withSession(
  deps?: PackageRepoDeps,
): { session: ClientSession } | Record<never, never> {
  return deps?.session ? { session: deps.session } : {};
}

export async function createPackage(
  input: PackageInsertDocument,
  deps?: PackageRepoDeps,
): Promise<StoredPackageDocument> {
  const collection = await getPackagesCollection();
  const document: PackageInsertDocument & { _id?: ObjectId } = { ...input };

  await collection.insertOne(document, withSession(deps));
  return document as StoredPackageDocument;
}

export async function findPackageById(
  packageId: ObjectId,
  deps?: PackageRepoDeps,
): Promise<StoredPackageDocument | null> {
  const collection = await getPackagesCollection();

  return collection.findOne({ _id: packageId }, withSession(deps));
}

export async function findPackageByIdForManager(
  packageId: ObjectId,
  managerId: ObjectId,
  deps?: PackageRepoDeps,
): Promise<StoredPackageDocument | null> {
  const collection = await getPackagesCollection();

  return collection.findOne(
    managerPackageOwnershipFilter(packageId, managerId),
    withSession(deps),
  );
}

export async function listPackages(
  query: ListPackagesQuery,
  deps?: PackageRepoDeps,
): Promise<StoredPackageDocument[]> {
  const collection = await getPackagesCollection();

  return collection
    .find(query.filter ?? {}, {
      ...withSession(deps),
      ...(query.projection ? { projection: query.projection } : {}),
      sort: query.sort ?? DEFAULT_PACKAGE_SORT,
      skip: query.pagination.skip,
      limit: query.pagination.limit,
    })
    .toArray();
}

export async function countPackages(
  filter: MongoFilter<PackageDocument> = {},
  deps?: PackageRepoDeps,
): Promise<number> {
  const collection = await getPackagesCollection();

  return collection.countDocuments(filter, withSession(deps));
}

export async function updatePackageById(
  packageId: ObjectId,
  update: PackageUpdate,
  updatedAt: Date,
  deps?: PackageRepoDeps,
): Promise<StoredPackageDocument | null> {
  const collection = await getPackagesCollection();
  const setFields: Partial<PackageDocument> & { updatedAt: Date } = {
    updatedAt,
    ...(update.categoryId !== undefined ? { categoryId: update.categoryId } : {}),
    ...(update.name !== undefined ? { name: update.name } : {}),
    ...(update.shortDescription !== undefined
      ? { shortDescription: update.shortDescription }
      : {}),
    ...(update.description !== undefined ? { description: update.description } : {}),
    ...(update.images !== undefined ? { images: update.images } : {}),
    ...(update.pricePerPerson !== undefined
      ? { pricePerPerson: update.pricePerPerson }
      : {}),
    ...(update.minimumGuestCount !== undefined
      ? { minimumGuestCount: update.minimumGuestCount }
      : {}),
    ...(update.menuItems !== undefined ? { menuItems: update.menuItems } : {}),
    ...(update.additionalInformation !== undefined &&
    update.additionalInformation !== ""
      ? { additionalInformation: update.additionalInformation }
      : {}),
    ...(update.isFeatured !== undefined ? { isFeatured: update.isFeatured } : {}),
    ...(update.availabilityStatus !== undefined
      ? { availabilityStatus: update.availabilityStatus }
      : {}),
    ...(update.visibility !== undefined ? { visibility: update.visibility } : {}),
  };
  const unsetFields: Record<string, ""> = {};
  if (update.additionalInformation === "") {
    unsetFields.additionalInformation = "";
  }
  const updateDocument: MongoUpdate<PackageDocument> = {
    $set: setFields,
    ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
  };

  return collection.findOneAndUpdate({ _id: packageId }, updateDocument, {
    ...withSession(deps),
    returnDocument: "after",
  });
}

export async function updatePackageByIdForManager(
  packageId: ObjectId,
  managerId: ObjectId,
  update: ManagerPackageUpdate,
  updatedAt: Date,
  deps?: PackageRepoDeps,
): Promise<StoredPackageDocument | null> {
  const collection = await getPackagesCollection();
  const setFields: Partial<PackageDocument> & { updatedAt: Date } = {
    updatedAt,
    ...(update.categoryId !== undefined ? { categoryId: update.categoryId } : {}),
    ...(update.name !== undefined ? { name: update.name } : {}),
    ...(update.shortDescription !== undefined
      ? { shortDescription: update.shortDescription }
      : {}),
    ...(update.description !== undefined ? { description: update.description } : {}),
    ...(update.images !== undefined ? { images: update.images } : {}),
    ...(update.pricePerPerson !== undefined
      ? { pricePerPerson: update.pricePerPerson }
      : {}),
    ...(update.minimumGuestCount !== undefined
      ? { minimumGuestCount: update.minimumGuestCount }
      : {}),
    ...(update.menuItems !== undefined ? { menuItems: update.menuItems } : {}),
    ...(update.additionalInformation !== undefined &&
    update.additionalInformation !== ""
      ? { additionalInformation: update.additionalInformation }
      : {}),
    ...(update.availabilityStatus !== undefined
      ? { availabilityStatus: update.availabilityStatus }
      : {}),
  };
  const unsetFields: Record<string, ""> = {};
  if (update.additionalInformation === "") {
    unsetFields.additionalInformation = "";
  }
  const updateDocument: MongoUpdate<PackageDocument> = {
    $set: setFields,
    ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
  };

  return collection.findOneAndUpdate(
    managerPackageOwnershipFilter(packageId, managerId),
    updateDocument,
    {
      ...withSession(deps),
      returnDocument: "after",
    },
  );
}

export async function deletePackageById(
  packageId: ObjectId,
  deps?: PackageRepoDeps,
): Promise<boolean> {
  const collection = await getPackagesCollection();
  const result = await collection.deleteOne({ _id: packageId }, withSession(deps));

  return result.deletedCount === 1;
}

export async function countPackagesByCategoryId(
  categoryId: ObjectId,
  deps?: PackageRepoDeps,
): Promise<number> {
  const collection = await getPackagesCollection();

  return collection.countDocuments({ categoryId }, withSession(deps));
}

export async function deletePackageByIdForManager(
  packageId: ObjectId,
  managerId: ObjectId,
  deps?: PackageRepoDeps,
): Promise<boolean> {
  const collection = await getPackagesCollection();
  const result = await collection.deleteOne(
    managerPackageOwnershipFilter(packageId, managerId),
    withSession(deps),
  );

  return result.deletedCount === 1;
}