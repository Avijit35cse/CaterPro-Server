import type {
  MongoCollection,
  MongoInsertDocument,
  MongoStoredDocument,
} from "../../data/mongo-types.js";
import type { AuditTimestampsDocument } from "../../types/domain.js";

/** Stored Contact page message. */
export interface ContactMessageDocument extends AuditTimestampsDocument {
  readonly name: string;
  readonly email: string;
  readonly subject: string;
  readonly message: string;
}

export type StoredContactMessageDocument =
  MongoStoredDocument<ContactMessageDocument>;

export type ContactMessageInsertDocument =
  MongoInsertDocument<ContactMessageDocument>;

export type ContactMessageCollection =
  MongoCollection<ContactMessageDocument>;
