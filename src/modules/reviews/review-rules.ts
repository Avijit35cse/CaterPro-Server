import type { ApiErrorDetail } from "../../types/api.js";
import type { BookingDocument } from "../bookings/booking.types.js";
import {
  assertAllowedBodyKeys,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import type { ReviewRating } from "./review.types.js";

export interface ParsedReviewSubmissionInput {
  readonly rating: ReviewRating;
  readonly text?: string;
}

/**
 * Validates the confirmed Customer review payload (BR-REV-002/004).
 * Only rating and optional text are accepted; privileged fields are rejected.
 */
export function parseReviewSubmissionInput(rawBody: unknown): ParsedReviewSubmissionInput {
  const details: ApiErrorDetail[] = [];
  const body = assertAllowedBodyKeys(rawBody, ["rating", "text"], details);

  const rawRating = body.rating;
  let rating: ReviewRating | undefined;
  if (rawRating === undefined) {
    details.push({ field: "rating", message: "This field is required." });
  } else if (typeof rawRating !== "number" && typeof rawRating !== "string") {
    details.push({ field: "rating", message: "Must be an integer between 1 and 5." });
  } else {
    const numeric = Number(rawRating);
    if (!Number.isInteger(numeric) || numeric < 1 || numeric > 5) {
      details.push({ field: "rating", message: "Must be an integer between 1 and 5." });
    } else {
      rating = numeric as ReviewRating;
    }
  }

  const text = parseString(body.text, "text", { maxLength: 2000 }, details);
  throwIfInvalid(details);

  return {
    rating: rating!,
    ...(text !== undefined ? { text } : {}),
  };
}

/** Confirmed eligibility rule: own booking with Event Progress = Completed. */
export function isReviewEligibleForSubmission(
  booking: Pick<BookingDocument, "eventProgress">,
): boolean {
  return booking.eventProgress === "Completed";
}
