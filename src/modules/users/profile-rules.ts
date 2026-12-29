import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import type {
  ManagerBusinessProfileDocument,
  UserProfileDocument,
} from "./user.types.js";

const PERSONAL_FIELDS = ["name", "contactNumber", "address", "imageUrl"] as const;
const BUSINESS_FIELDS = [
  "businessName",
  "businessDescription",
  "businessContactNumber",
  "businessAddress",
  "businessImageUrl",
] as const;

export interface ProfileUpdateFields {
  readonly name?: string;
  readonly contactNumber?: string;
  readonly address?: string;
  readonly imageUrl?: string;
  readonly businessName?: string;
  readonly businessDescription?: string;
  readonly businessContactNumber?: string;
  readonly businessAddress?: string;
  readonly businessImageUrl?: string;
}

function parseOptionalProfileField(
  raw: unknown,
  field: string,
  maxLength: number,
  details: ApiErrorDetail[],
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    details.push({ field, message: "Must be a string." });
    return undefined;
  }

  const value = raw.trim();
  if (value.length > maxLength) {
    details.push({
      field,
      message: `Must be between 1 and ${maxLength} characters.`,
    });
    return undefined;
  }
  return value;
}

export function parseProfileUpdateInput(
  body: unknown,
  includeBusiness: boolean,
): ProfileUpdateFields {
  const details: ApiErrorDetail[] = [];
  const allowed = includeBusiness
    ? [...PERSONAL_FIELDS, ...BUSINESS_FIELDS]
    : [...PERSONAL_FIELDS];
  const raw = assertAllowedBodyKeys(body, allowed, details);

  const name = parseString(raw.name, "name", { maxLength: 160 }, details);
  const contactNumber = parseOptionalProfileField(
    raw.contactNumber,
    "contactNumber",
    40,
    details,
  );
  const address = parseOptionalProfileField(raw.address, "address", 300, details);
  const imageUrl = parseOptionalProfileField(raw.imageUrl, "imageUrl", 1000, details);

  const businessName = includeBusiness
    ? parseOptionalProfileField(raw.businessName, "businessName", 160, details)
    : undefined;
  const businessDescription = includeBusiness
    ? parseOptionalProfileField(
        raw.businessDescription,
        "businessDescription",
        2000,
        details,
      )
    : undefined;
  const businessContactNumber = includeBusiness
    ? parseOptionalProfileField(
        raw.businessContactNumber,
        "businessContactNumber",
        40,
        details,
      )
    : undefined;
  const businessAddress = includeBusiness
    ? parseOptionalProfileField(
        raw.businessAddress,
        "businessAddress",
        300,
        details,
      )
    : undefined;
  const businessImageUrl = includeBusiness
    ? parseOptionalProfileField(
        raw.businessImageUrl,
        "businessImageUrl",
        1000,
        details,
      )
    : undefined;

  throwIfInvalid(details);

  const fields: ProfileUpdateFields = {
    ...(name !== undefined ? { name } : {}),
    ...(contactNumber !== undefined ? { contactNumber } : {}),
    ...(address !== undefined ? { address } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    ...(businessName !== undefined ? { businessName } : {}),
    ...(businessDescription !== undefined ? { businessDescription } : {}),
    ...(businessContactNumber !== undefined ? { businessContactNumber } : {}),
    ...(businessAddress !== undefined ? { businessAddress } : {}),
    ...(businessImageUrl !== undefined ? { businessImageUrl } : {}),
  };
  if (Object.keys(fields).length === 0) {
    throw new ApiError(422, "VALIDATION_ERROR", "At least one permitted field is required.");
  }
  return fields;
}

function resolveOptional(
  existing: string | undefined,
  update: string | undefined,
): string | undefined {
  if (update === undefined) return existing;
  return update === "" ? undefined : update;
}

export function applyProfileUpdates(
  existingProfile: UserProfileDocument | undefined,
  existingBusinessProfile: ManagerBusinessProfileDocument | undefined,
  fields: ProfileUpdateFields,
  includeBusiness: boolean,
): {
  readonly profile: UserProfileDocument;
  readonly businessProfile?: ManagerBusinessProfileDocument;
} {
  const contactNumber = resolveOptional(
    existingProfile?.contactNumber,
    fields.contactNumber,
  );
  const address = resolveOptional(existingProfile?.address, fields.address);
  const imageUrl = resolveOptional(existingProfile?.imageUrl, fields.imageUrl);

  const profile: UserProfileDocument = {
    ...(contactNumber !== undefined ? { contactNumber } : {}),
    ...(address !== undefined ? { address } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
  };

  if (!includeBusiness) {
    return { profile };
  }

  const businessName = resolveOptional(
    existingBusinessProfile?.businessName,
    fields.businessName,
  );
  const description = resolveOptional(
    existingBusinessProfile?.description,
    fields.businessDescription,
  );
  const businessContactNumber = resolveOptional(
    existingBusinessProfile?.contactNumber,
    fields.businessContactNumber,
  );
  const businessAddress = resolveOptional(
    existingBusinessProfile?.address,
    fields.businessAddress,
  );
  const businessImageUrl = resolveOptional(
    existingBusinessProfile?.imageUrl,
    fields.businessImageUrl,
  );

  const businessProfile: ManagerBusinessProfileDocument = {
    ...(businessName !== undefined ? { businessName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(businessContactNumber !== undefined ? { contactNumber: businessContactNumber } : {}),
    ...(businessAddress !== undefined ? { address: businessAddress } : {}),
    ...(businessImageUrl !== undefined ? { imageUrl: businessImageUrl } : {}),
  };

  return { profile, businessProfile };
}
