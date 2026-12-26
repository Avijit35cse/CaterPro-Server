import type { ApiErrorDetail } from "../../types/api.js";
import { UpstreamServiceError } from "../../utils/api-error.js";
import { parseString } from "../shared/validation.js";

export const MAX_AI_MESSAGES = 20;

export interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface AiCatalogMenuItem {
  readonly name: string;
  readonly foodCategory: string;
  readonly description?: string;
}

export interface AiCatalogPackage {
  readonly id: string;
  readonly name: string;
  readonly categoryName: string;
  readonly pricePerPerson: string;
  readonly minimumGuestCount: number;
  readonly shortDescription: string;
  readonly description: string;
  readonly additionalInformation?: string;
  readonly isFeatured: boolean;
  readonly menuItems: readonly AiCatalogMenuItem[];
}

export interface PackageConstraints {
  readonly guestCount?: number;
  readonly budgetAmount?: number;
}

export interface EvaluatedCatalog {
  readonly eligible: readonly AiCatalogPackage[];
  readonly excludedCount: number;
  readonly totalPackages: number;
  readonly notes: readonly string[];
}

export interface ReplyValidationContext extends PackageConstraints {
  readonly eligiblePackages: readonly AiCatalogPackage[];
  readonly allPackages: readonly AiCatalogPackage[];
}

export interface ReplyValidationResult {
  readonly valid: boolean;
  readonly reasons: readonly string[];
}

export interface DeterministicFallbackInput extends PackageConstraints {
  readonly eligiblePackages: readonly AiCatalogPackage[];
  readonly totalCatalogCount: number;
  readonly lastUserMessage: string;
}

export const PLATFORM_FAQ_FACTS = Object.freeze([
  "Customers submit a booking request with package, event type, event date, event location, guest count, and optional special requirements.",
  "The backend calculates the booking total as the package price per person at booking time multiplied by guest count and stores that pricing snapshot permanently. Later package price changes do not change an existing booking total.",
  "The Catering Manager accepts or rejects a Pending booking request. An accepted booking becomes Confirmed with Event Progress Not Started, then advances Preparation, In Progress, Completed in that order.",
  "A Customer may cancel only their own Pending booking. Confirmed-booking cancellation is not supported in MVP, and no confirmed-booking cancellation, refund, penalty, or rescheduling policy is defined.",
  "Payment follows a pay-after-service model: full payment only, in BDT through SSLCommerz, and only after Booking Status is Confirmed and Event Progress is Completed. No advance, partial, installment, or negotiated payment is supported.",
  "Every payment attempt is a separate record with a unique backend-issued internal transaction ID (CPTX-...), and Payment Attempt Status is one of Pending, Paid, Failed, Refunded.",
  "Only backend server-side verification marks a payment attempt Paid. A redirect, callback, or client response alone does not mark a payment or booking as Paid, and duplicate successful payments for one booking are prevented.",
  "Failed payment attempts do not permanently fail a booking if the booking remains eligible for another attempt. Booking Status, Event Progress, and Booking Payment Outcome are separate concepts.",
  "Refunded is a tracking/display status for payment attempts only. Refund eligibility, initiation, approval, and processing workflow are not defined in MVP, so do not promise refunds.",
  "Package availability and visibility values/effects are not defined in the current project rules. Do not claim a package or date is available or guarantee a booking; direct users to review /packages and submit a booking request for manager review.",
]);

export const AI_SYSTEM_INSTRUCTION = [
  "You are CaterPro Assistant, a helpful catering platform guide.",
  "Answer using only the provided catalog context and verified platform FAQ facts.",
  "Never invent package names, prices, guest minimums, availability, or policies.",
  "Never say a package is available, unavailable, or booked; availability and bookings must be confirmed separately through the platform.",
  "Display currency is BDT. Menu items are embedded in catalogs packages with their food category.",
  "For booking, payment, cancellation, or refund questions, use only the verified platform FAQ facts provided and never promise a refund or unsupported policy.",
  "If a request cannot be answered from the provided context, say so clearly and suggest browsing /packages.",
  "Keep replies concise, friendly, and in plain text.",
].join(" ");

export const AI_SAFE_ERROR_MESSAGES = {
  notConfigured: "CaterPro Assistant is not configured on this deployment.",
  unavailable: "CaterPro Assistant is temporarily unavailable.",
  emptyResponse: "CaterPro Assistant returned no response.",
} as const;

export type AiErrorKind = keyof typeof AI_SAFE_ERROR_MESSAGES;

export function createAiUpstreamError(kind: AiErrorKind): UpstreamServiceError {
  return new UpstreamServiceError(AI_SAFE_ERROR_MESSAGES[kind]);
}

export function parseChatMessages(
  raw: unknown,
  details: ApiErrorDetail[],
): ChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_AI_MESSAGES) {
    details.push({
      field: "messages",
      message: `Must be an array of 1 to ${MAX_AI_MESSAGES} messages.`,
    });
    return [];
  }

  const messages: ChatMessage[] = [];

  for (const [index, entry] of raw.entries()) {
    const prefix = `messages[${index}]`;

    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      details.push({ field: prefix, message: "Must be an object." });
      continue;
    }

    const item = entry as Record<string, unknown>;

    for (const key of Object.keys(item)) {
      if (key !== "role" && key !== "content") {
        details.push({
          field: `${prefix}.${key}`,
          message: "Unknown message field.",
        });
      }
    }

    const role =
      item.role === "user" || item.role === "assistant"
        ? item.role
        : undefined;

    if (!role) {
      details.push({
        field: `${prefix}.role`,
        message: "Must be user or assistant.",
      });
    }

    const content = parseString(
      item.content,
      `${prefix}.content`,
      {
        required: true,
        maxLength: 2000,
      },
      details,
    );

    if (role && content) {
      messages.push({ role, content });
    }
  }

  if (
    messages.length > 0 &&
    messages[messages.length - 1]?.role !== "user"
  ) {
    details.push({
      field: "messages",
      message: "The last message must have role user.",
    });
  }

  return messages;
}

export function parseBudgetAmount(raw: string): number | null {
  let normalized = raw.trim().replace(/^(?:bdt|tk|taka|৳)\s*/i, "");
  normalized = normalized.replace(/\s*(?:bdt|tk|taka|৳)$/i, "").replace(/,/g, "").trim();

  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;

  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function packagePrice(pkg: AiCatalogPackage): number {
  const price = Number(pkg.pricePerPerson);
  return Number.isFinite(price) ? price : 0;
}

export function evaluateCatalogPackages(
  packages: readonly AiCatalogPackage[],
  constraints: PackageConstraints,
): EvaluatedCatalog {
  const eligible: AiCatalogPackage[] = [];
  const notes: string[] = [];

  for (const pkg of packages) {
    const price = packagePrice(pkg);

    if (
      constraints.guestCount !== undefined &&
      constraints.guestCount < pkg.minimumGuestCount
    ) {
      continue;
    }

    if (constraints.budgetAmount !== undefined) {
      const guestBasis = constraints.guestCount ?? pkg.minimumGuestCount;
      const estimatedTotal = price * guestBasis;
      if (estimatedTotal > constraints.budgetAmount) {
        continue;
      }
    }

    eligible.push(pkg);
  }

  if (constraints.guestCount !== undefined) {
    notes.push(`Guest count filter applied: ${constraints.guestCount}`);
  }
  if (constraints.budgetAmount !== undefined) {
    notes.push(`Budget filter applied: ${constraints.budgetAmount} BDT total`);
  }
  if (eligible.length === 0 && packages.length > 0) {
    notes.push("No catalog packages satisfy the supplied constraints.");
  }

  return {
    eligible,
    excludedCount: packages.length - eligible.length,
    totalPackages: packages.length,
    notes,
  };
}

export function buildCatalogContext(packages: readonly AiCatalogPackage[]): string {
  if (packages.length === 0) return "No packages are currently listed in the catalog.";

  return packages
    .map((pkg) => {
      const menu = pkg.menuItems
        .map((item) => {
          const description = item.description ? `: ${item.description}` : "";
          return `${item.name} [${item.foodCategory}${description}]`;
        })
        .join("; ");

      return [
        `- id: ${pkg.id}`,
        `  name: ${pkg.name}`,
        `  category: ${pkg.categoryName}`,
        `  pricePerPerson: ${pkg.pricePerPerson} BDT`,
        `  minimumGuestCount: ${pkg.minimumGuestCount}`,
        `  featured: ${pkg.isFeatured ? "yes" : "no"}`,
        `  shortDescription: ${pkg.shortDescription}`,
        `  description: ${pkg.description}`,
        ...(pkg.additionalInformation
          ? [`  additionalInformation: ${pkg.additionalInformation}`]
          : []),
        `  menuItems: ${menu || "Not specified"}`,
      ].join("\n");
    })
    .join("\n");
}

export interface AiPromptInput extends PackageConstraints {
  readonly packages: readonly AiCatalogPackage[];
  readonly messages: readonly ChatMessage[];
  readonly eventType?: string;
  readonly preferences?: string;
}

export function buildAiPrompt(input: AiPromptInput): string {
  const constraints = [
    input.guestCount !== undefined ? `Guest count: ${input.guestCount}` : "",
    input.budgetAmount !== undefined
      ? `Budget: ${input.budgetAmount} BDT total`
      : "",
    input.eventType ? `Event type: ${input.eventType}` : "",
    input.preferences ? `Food preferences: ${input.preferences}` : "",
  ]
    .filter(Boolean)
    .join("; ");

  return [
    "Verified platform FAQ facts (do not contradict):",
    ...PLATFORM_FAQ_FACTS.map((fact) => `- ${fact}`),
    "",
    `Catalog packages matching the user constraints (${input.packages.length}):`,
    buildCatalogContext(input.packages),
    "",
    constraints ? `User constraints: ${constraints}` : "",
    "Conversation:",
    ...input.messages.map((message) => `${message.role}: ${message.content}`),
    "Assistant:",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

const MONEY_PATTERN =
  /(?:BDT|Tk|Taka|৳)\s*([0-9][0-9,]*(?:\.[0-9]+)?)|([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:BDT|Tk|Taka|৳)/gi;

const AVAILABILITY_PATTERN =
  /\b(?:available|availability|unavailable|booked|reserved|sold\s+out|in\s+stock|openings|slots)\b/i;

const DISCLAIMER_PATTERN =
  /\b(?:cannot|can't|can not|couldn't|could not|unable|not|never|no|none|must|should|needed|required|pending|separate|separately|subject\s+to|check|only\s+after|after|once|when|if|to\s+be\s+confirmed|confirmed\s+separately|confirm(?:ed)?\s+with)\b/i;

const POSITIVE_STATUS_PATTERN =
  /\b(?:i\s+(?:have\s+)?(?:confirmed|booked|reserved)|your\s+(?:booking|payment|order)\s+(?:is|has\s+been|was)\s+(?:confirmed|paid|approved|completed|successful)|payment\s+(?:is|has\s+been)\s+(?:confirmed|paid|successful))\b/i;

const PACKAGE_NAME_PHRASE_PATTERN =
  /\b([A-Z][A-Za-z0-9&'’-]*(?:\s+[A-Z][A-Za-z0-9&'’-]*){0,5})\s+(?:package|packages|catering package|plan)\b/g;

const RECOMMENDATION_PHRASE_PATTERN =
  /\b(?:recommend|suggest|consider|choose|select|try)\s+(?:the\s+)?([A-Z][A-Za-z0-9&'’-]*(?:\s+[A-Z][A-Za-z0-9&'’-]*){0,4})/g;

const PRICE_LABEL_PATTERN =
  /\b(?:price|cost|total|budget)\s*(?:of|is|:|=)?\s*(?:BDT|Tk|Taka|৳)?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/gi;

const GENERIC_PACKAGE_PHRASE_WORDS = new Set([
  "a",
  "an",
  "the",
  "this",
  "that",
  "these",
  "those",
  "our",
  "your",
  "their",
  "any",
  "each",
  "every",
  "suitable",
  "matching",
  "listed",
  "recommended",
  "catering",
  "event",
  "wedding",
  "birthday",
  "corporate",
  "family",
  "outdoor",
  "best",
  "good",
  "ideal",
  "perfect",
  "great",
  "budget",
  "friendly",
  "custom",
  "customized",
  "standard",
]);

function clauseContaining(clause: string, pattern: RegExp): boolean {
  return pattern.test(clause);
}

function allowedReplyAmounts(context: ReplyValidationContext): number[] {
  const amounts = new Set<number>();

  for (const pkg of context.eligiblePackages) {
    const price = packagePrice(pkg);
    if (price > 0) amounts.add(price);

    if (context.guestCount !== undefined) {
      amounts.add(price * context.guestCount);
    } else {
      amounts.add(price * pkg.minimumGuestCount);
    }
  }
  if (context.budgetAmount !== undefined) amounts.add(context.budgetAmount);

  return [...amounts];
}

function amountMatchesAllowed(amount: number, allowed: readonly number[]): boolean {
  return allowed.some((candidate) => Math.abs(candidate - amount) < 0.01);
}

function phraseMatchesEligiblePackage(
  phrase: string,
  eligibleNames: readonly string[],
): boolean {
  const normalized = phrase.toLowerCase();
  return eligibleNames.some(
    (name) =>
      normalized === name ||
      normalized.includes(name) ||
      name.includes(normalized),
  );
}

function checkMoneyAmount(
  rawAmount: string,
  allowedAmounts: readonly number[],
  reasons: string[],
): void {
  const normalized = rawAmount.replace(/,/g, "");
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || !amountMatchesAllowed(amount, allowedAmounts)) {
    reasons.push(`unsupported price amount: ${normalized}`);
  }
}

export function validateAiReply(
  reply: string,
  context: ReplyValidationContext,
): ReplyValidationResult {
  const reasons: string[] = [];
  const normalizedReply = reply.toLowerCase();

  const eligibleNames = context.eligiblePackages.map((pkg) => pkg.name.toLowerCase());
  const eligibleNameSet = new Set(eligibleNames);
  const eligibleIds = new Set(
    context.eligiblePackages.map((pkg) => pkg.id.toLowerCase()),
  );

  for (const pkg of context.allPackages) {
    if (
      !eligibleNameSet.has(pkg.name.toLowerCase()) &&
      normalizedReply.includes(pkg.name.toLowerCase())
    ) {
      reasons.push(`mentions package excluded by constraints: ${pkg.name}`);
    }
  }

  const allowedAmounts = allowedReplyAmounts(context);
  for (const match of reply.matchAll(MONEY_PATTERN)) {
    checkMoneyAmount(match[1] ?? match[2] ?? "", allowedAmounts, reasons);
  }
  for (const match of reply.matchAll(PRICE_LABEL_PATTERN)) {
    checkMoneyAmount(match[1] ?? "", allowedAmounts, reasons);
  }

  const clauses = reply
    .split(/[.!?;\n]+/)
    .map((clause) => clause.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (
      clauseContaining(clause, AVAILABILITY_PATTERN) &&
      !clauseContaining(clause, DISCLAIMER_PATTERN)
    ) {
      reasons.push("unsupported availability claim");
    }
    if (clauseContaining(clause, POSITIVE_STATUS_PATTERN)) {
      reasons.push("unsupported booking or payment status claim");
    }
  }

  for (const match of reply.matchAll(PACKAGE_NAME_PHRASE_PATTERN)) {
    const phrase = match[1]?.trim() ?? "";
    const normalizedPhrase = phrase.toLowerCase();
    const words = normalizedPhrase.split(/\s+/);
    const allGeneric = words.every((word) => GENERIC_PACKAGE_PHRASE_WORDS.has(word));

    if (
      !phraseMatchesEligiblePackage(phrase, eligibleNames) &&
      !allGeneric
    ) {
      reasons.push(`unsupported package name mention: ${phrase}`);
    }
  }

  for (const match of reply.matchAll(RECOMMENDATION_PHRASE_PATTERN)) {
    const phrase = match[1]?.trim() ?? "";
    const normalizedPhrase = phrase.toLowerCase();
    const words = normalizedPhrase.split(/\s+/);
    const allGeneric = words.every((word) => GENERIC_PACKAGE_PHRASE_WORDS.has(word));
    if (
      !phraseMatchesEligiblePackage(phrase, eligibleNames) &&
      !allGeneric
    ) {
      reasons.push(`unsupported recommendation mention: ${phrase}`);
    }
  }

  for (const match of reply.matchAll(/\b[a-f0-9]{24}\b/gi)) {
    const id = match[0].toLowerCase();
    if (!eligibleIds.has(id)) {
      reasons.push(`unsupported package id mention: ${id}`);
    }
  }

  return { valid: reasons.length === 0, reasons };
}

export function buildGroundedPackageReferences(
  reply: string,
  eligiblePackages: readonly AiCatalogPackage[],
): readonly {
  readonly id: string;
  readonly name: string;
  readonly pricePerPerson: string;
  readonly currency: "BDT";
}[] {
  const normalizedReply = reply.toLowerCase();
  return eligiblePackages
    .filter(
      (pkg) =>
        reply.includes(pkg.id) ||
        normalizedReply.includes(pkg.name.toLowerCase()),
    )
    .map((pkg) => ({
      id: pkg.id,
      name: pkg.name,
      pricePerPerson: pkg.pricePerPerson,
      currency: "BDT" as const,
    }));
}

function formatAmount(value: number): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function buildDeterministicFaqAnswer(query: string): string | null {
  const normalized = query.toLowerCase();

  if (/\brefund|refunded|money back\b/.test(normalized)) {
    return "Refunded is a payment-attempt tracking/display status only. A refund eligibility, initiation, approval, or processing workflow is not defined in MVP, so a refund cannot be promised. Payment attempts and their statuses are visible in the payment history.";
  }
  if (/\bcancel|cancellation|reschedul/.test(normalized)) {
    return "A Customer may cancel only their own Pending booking. After a booking is Confirmed, customer-initiated cancellation is not supported in MVP, and no confirmed-booking cancellation, penalty, or rescheduling policy is defined.";
  }
  if (/\bpay|payment|paid|sslcommerz|advance|installment|partial|checkout\b/.test(normalized)) {
    return "CaterPro uses a pay-after-service model: full payment in BDT through SSLCommerz only after Booking Status is Confirmed and Event Progress is Completed. No advance, partial, installment, or negotiated payment is supported. A payment attempt is marked Paid only after backend server-side verification; redirects, callbacks, or client responses alone never mark it Paid. Refunds have no defined workflow in MVP.";
  }
  if (/\bbook|booking|accept|reject|confirm|event progress|completed\b/.test(normalized)) {
    return "Customers submit a booking request with package, event type, date, location, guest count, and optional special requirements. The backend calculates total = package price per person x guest count as an immutable booking snapshot. The Catering Manager accepts or rejects a Pending request; an accepted booking becomes Confirmed with Event Progress Not Started, then advances Preparation, In Progress, Completed. Booking status, event progress, and payment status are separate.";
  }
  if (/\bavailab|visibility|open\b/.test(normalized)) {
    return "Package availability and visibility values/effects are not defined in the current project rules, so availability for a date cannot be confirmed and a booking cannot be guaranteed. Please review the listed packages on /packages and submit a booking request for manager review.";
  }
  return null;
}

export function buildDeterministicFallback(
  input: DeterministicFallbackInput,
): string {
  const faqAnswer = buildDeterministicFaqAnswer(input.lastUserMessage);

  if (input.totalCatalogCount === 0) {
    const emptyMessage =
      "There are currently no catering packages listed in the catalog. Please check /packages again later.";
    return faqAnswer ? `${faqAnswer}\n\n${emptyMessage}` : emptyMessage;
  }

  if (input.eligiblePackages.length === 0) {
    const constraintParts = [
      input.guestCount !== undefined
        ? `${input.guestCount} guests`
        : "",
      input.budgetAmount !== undefined
        ? `a total budget of ${formatAmount(input.budgetAmount)} BDT`
        : "",
    ]
      .filter(Boolean)
      .join(" and ");
    const noMatch = constraintParts
      ? `No listed catering packages match ${constraintParts} based on the current catalog prices and minimum guest counts. Please adjust the guest count or budget and browse /packages.`
      : "No listed catering packages match the current constraints. Please browse /packages.";
    return faqAnswer ? `${faqAnswer}\n\n${noMatch}` : noMatch;
  }

  const lines: string[] = [];
  if (faqAnswer) {
    lines.push(faqAnswer, "");
  }

  lines.push(
    `Catalog packages matching the supplied constraints (${input.eligiblePackages.length}):`,
  );
  for (const pkg of input.eligiblePackages.slice(0, 3)) {
    const price = packagePrice(pkg);
    const menu = pkg.menuItems.map((item) => item.name).join(", ");
    const totalPart =
      input.guestCount !== undefined
        ? `; estimated total for ${input.guestCount} guests: ${formatAmount(price * input.guestCount)} BDT`
        : "";
    lines.push(
      `- ${pkg.name} (${pkg.categoryName}): ${formatAmount(price)} BDT per person, minimum ${pkg.minimumGuestCount} guests${totalPart}. Menu: ${menu || "not specified"}.`,
    );
  }
  if (input.eligiblePackages.length > 3) {
    lines.push(
      `- ...and ${input.eligiblePackages.length - 3} more listed package(s) on /packages.`,
    );
  }
  lines.push(
    "Package availability and bookings are not confirmed here; review /packages and submit a booking request for manager review.",
  );

  return lines.join("\n");
}
