import assert from "node:assert/strict";
import test from "node:test";
import type { ApiErrorDetail } from "../src/types/api.js";
import {
  MAX_AI_MESSAGES,
  PLATFORM_FAQ_FACTS,
  buildAiPrompt,
  buildCatalogContext,
  buildDeterministicFaqAnswer,
  buildDeterministicFallback,
  buildGroundedPackageReferences,
  createAiUpstreamError,
  evaluateCatalogPackages,
  parseBudgetAmount,
  parseChatMessages,
  validateAiReply,
  type AiCatalogPackage,
} from "../src/modules/ai/ai-grounding.js";

const ROYAL_WEDDING: AiCatalogPackage = {
  id: "0123456789abcdef01234567",
  name: "Royal Wedding Feast",
  categoryName: "Wedding",
  pricePerPerson: "1200",
  minimumGuestCount: 50,
  shortDescription: "Premium wedding menu",
  description: "Full wedding catering service",
  additionalInformation: "Includes service team and tableware",
  isFeatured: true,
  menuItems: [
    {
      name: "Kacchi Biryani",
      foodCategory: "Main Course",
      description: "Aromatic rice with mutton",
    },
    { name: "Borhani", foodCategory: "Beverage" },
  ],
};

const CORPORATE_LUNCH: AiCatalogPackage = {
  id: "aaaaaaaaaaaaaaaaaaaaaaaa",
  name: "Corporate Lunch Box",
  categoryName: "Corporate",
  pricePerPerson: "450",
  minimumGuestCount: 20,
  shortDescription: "Office lunch boxes",
  description: "Delivered office lunch",
  isFeatured: false,
  menuItems: [{ name: "Chicken Curry", foodCategory: "Main Course" }],
};

const ALL_PACKAGES = [ROYAL_WEDDING, CORPORATE_LUNCH];

test("parseBudgetAmount accepts common BDT formats and rejects invalid values", () => {
  assert.equal(parseBudgetAmount("40000"), 40000);
  assert.equal(parseBudgetAmount("40,000 BDT"), 40000);
  assert.equal(parseBudgetAmount("BDT 1,200.50"), 1200.5);
  assert.equal(parseBudgetAmount("৳ 5000"), 5000);

  for (const invalid of ["", "abc", "0", "-500", "50000k", "1.234 BDT"]) {
    assert.equal(parseBudgetAmount(invalid), null, `expected ${invalid} to fail`);
  }
});

test("evaluateCatalogPackages enforces minimum guest count against package data", () => {
  const result = evaluateCatalogPackages(ALL_PACKAGES, { guestCount: 30 });

  assert.deepEqual(
    result.eligible.map((pkg) => pkg.name),
    ["Corporate Lunch Box"],
  );
  assert.equal(result.excludedCount, 1);
  assert.equal(result.totalPackages, 2);
});

test("evaluateCatalogPackages enforces total budget for requested guest count", () => {
  const result = evaluateCatalogPackages(ALL_PACKAGES, {
    guestCount: 80,
    budgetAmount: 50000,
  });

  assert.deepEqual(
    result.eligible.map((pkg) => pkg.name),
    ["Corporate Lunch Box"],
  );
  assert.ok(result.notes.some((note) => note.includes("Budget filter applied")));
});

test("evaluateCatalogPackages uses package minimum guest count when no guest count is supplied", () => {
  const withinBudget = evaluateCatalogPackages(ALL_PACKAGES, {
    budgetAmount: 70000,
  });
  assert.equal(withinBudget.eligible.length, 2);

  const tightBudget = evaluateCatalogPackages(ALL_PACKAGES, {
    budgetAmount: 20000,
  });
  assert.deepEqual(
    tightBudget.eligible.map((pkg) => pkg.name),
    ["Corporate Lunch Box"],
  );
});

test("buildCatalogContext includes existing package and menu database fields", () => {
  const context = buildCatalogContext([ROYAL_WEDDING]);

  assert.ok(context.includes("id: 0123456789abcdef01234567"));
  assert.ok(context.includes("category: Wedding"));
  assert.ok(context.includes("pricePerPerson: 1200 BDT"));
  assert.ok(context.includes("minimumGuestCount: 50"));
  assert.ok(context.includes("featured: yes"));
  assert.ok(context.includes("shortDescription: Premium wedding menu"));
  assert.ok(context.includes("description: Full wedding catering service"));
  assert.ok(context.includes("additionalInformation: Includes service team and tableware"));
  assert.ok(context.includes("Kacchi Biryani [Main Course: Aromatic rice with mutton]"));
  assert.ok(context.includes("Borhani [Beverage]"));
  assert.equal(
    buildCatalogContext([]),
    "No packages are currently listed in the catalog.",
  );
});

test("buildAiPrompt grounds the model with FAQ facts, constrained catalog, and context fields", () => {
  const prompt = buildAiPrompt({
    packages: [CORPORATE_LUNCH],
    messages: [{ role: "user", content: "I need lunch for 80 guests." }],
    guestCount: 80,
    budgetAmount: 50000,
    eventType: "Corporate",
    preferences: "Halal",
  });

  for (const fact of PLATFORM_FAQ_FACTS) {
    assert.ok(prompt.includes(fact), "prompt must include every verified FAQ fact");
  }
  assert.ok(prompt.includes("Corporate Lunch Box"));
  assert.ok(!prompt.includes("Royal Wedding Feast"));
  assert.ok(prompt.includes("Guest count: 80"));
  assert.ok(prompt.includes("Budget: 50000 BDT total"));
  assert.ok(prompt.includes("Event type: Corporate"));
  assert.ok(prompt.includes("Food preferences: Halal"));
});

test("validateAiReply accepts grounded package and price mentions with availability disclaimer", () => {
  const reply =
    "Royal Wedding Feast is a good fit at 1,200 BDT per person (96,000 BDT total for 80 guests). " +
    "Menu highlights include Kacchi Biryani and Borhani. " +
    "Package availability must be confirmed separately through the platform.";

  const result = validateAiReply(reply, {
    eligiblePackages: [ROYAL_WEDDING],
    allPackages: ALL_PACKAGES,
    guestCount: 80,
    budgetAmount: 100000,
  });

  assert.equal(result.valid, true, result.reasons.join("; "));
});

test("validateAiReply accepts grounded recommendation and verified FAQ disclaimers", () => {
  const reply =
    "I recommend Royal Wedding Feast for your wedding. " +
    "Availability is not defined in the platform rules, so a booking is not confirmed here. " +
    "Payment is only marked Paid after backend verification.";

  const result = validateAiReply(reply, {
    eligiblePackages: [ROYAL_WEDDING],
    allPackages: ALL_PACKAGES,
  });

  assert.equal(result.valid, true, result.reasons.join("; "));
});

test("validateAiReply rejects unsupported prices and price-label amounts", () => {
  const wrongCurrencyPrice = validateAiReply(
    "Royal Wedding Feast costs 900 BDT per person.",
    { eligiblePackages: [ROYAL_WEDDING], allPackages: ALL_PACKAGES },
  );
  assert.equal(wrongCurrencyPrice.valid, false);
  assert.ok(
    wrongCurrencyPrice.reasons.some((reason) =>
      reason.includes("unsupported price amount"),
    ),
  );

  const wrongLabelledAmount = validateAiReply(
    "The total is 9999 for this package.",
    { eligiblePackages: [ROYAL_WEDDING], allPackages: ALL_PACKAGES },
  );
  assert.equal(wrongLabelledAmount.valid, false);
  assert.ok(
    wrongLabelledAmount.reasons.some((reason) =>
      reason.includes("unsupported price amount"),
    ),
  );
});

test("validateAiReply rejects packages excluded by constraints", () => {
  const result = validateAiReply(
    "I recommend Royal Wedding Feast at 1,200 BDT per person.",
    {
      eligiblePackages: [CORPORATE_LUNCH],
      allPackages: ALL_PACKAGES,
      guestCount: 80,
      budgetAmount: 50000,
    },
  );

  assert.equal(result.valid, false);
  assert.ok(
    result.reasons.some((reason) =>
      reason.includes("mentions package excluded by constraints"),
    ),
  );
});

test("validateAiReply rejects fabricated package names and recommendations", () => {
  const packageName = validateAiReply(
    "The Deluxe Premium Feast package is ideal for your event.",
    { eligiblePackages: [ROYAL_WEDDING], allPackages: ALL_PACKAGES },
  );
  assert.equal(packageName.valid, false);
  assert.ok(
    packageName.reasons.some((reason) =>
      reason.includes("unsupported package name mention"),
    ),
  );

  const recommendation = validateAiReply(
    "I recommend Deluxe Premium Feast for your wedding.",
    { eligiblePackages: [ROYAL_WEDDING], allPackages: ALL_PACKAGES },
  );
  assert.equal(recommendation.valid, false);
  assert.ok(
    recommendation.reasons.some((reason) =>
      reason.includes("unsupported recommendation mention"),
    ),
  );
});

test("validateAiReply rejects unsupported availability and booking/payment status claims", () => {
  const availability = validateAiReply(
    "Royal Wedding Feast is available for your event date.",
    { eligiblePackages: [ROYAL_WEDDING], allPackages: ALL_PACKAGES },
  );
  assert.equal(availability.valid, false);
  assert.ok(availability.reasons.includes("unsupported availability claim"));

  const status = validateAiReply(
    "Your booking is confirmed and your payment is paid.",
    { eligiblePackages: [ROYAL_WEDDING], allPackages: ALL_PACKAGES },
  );
  assert.equal(status.valid, false);
  assert.ok(
    status.reasons.includes("unsupported booking or payment status claim"),
  );
});

test("buildGroundedPackageReferences only returns eligible referenced packages", () => {
  const references = buildGroundedPackageReferences(
    "Corporate Lunch Box fits your budget. Royal Wedding Feast is also listed.",
    [CORPORATE_LUNCH],
  );

  assert.deepEqual(references, [
    {
      id: CORPORATE_LUNCH.id,
      name: CORPORATE_LUNCH.name,
      pricePerPerson: CORPORATE_LUNCH.pricePerPerson,
      currency: "BDT",
    },
  ]);
});

test("deterministic FAQ answers use verified project rules only", () => {
  const refund = buildDeterministicFaqAnswer("Can I get a refund?");
  assert.ok(refund?.includes("not defined in MVP"));
  assert.ok(refund?.includes("cannot be promised"));

  const cancellation = buildDeterministicFaqAnswer("How do I cancel my booking?");
  assert.ok(cancellation?.includes("only their own Pending booking"));
  assert.ok(cancellation?.includes("not supported in MVP"));

  const payment = buildDeterministicFaqAnswer("How does payment work?");
  assert.ok(payment?.includes("pay-after-service"));
  assert.ok(payment?.includes("server-side verification"));
  assert.ok(payment?.includes("No advance, partial, installment"));

  const booking = buildDeterministicFaqAnswer("How are bookings accepted?");
  assert.ok(booking?.includes("immutable booking snapshot"));
  assert.ok(booking?.includes("Confirmed"));

  const availability = buildDeterministicFaqAnswer("Is this package available?");
  assert.ok(availability?.includes("not defined in the current project rules"));
  assert.ok(availability?.includes("cannot be confirmed"));
});

test("deterministic fallback returns explicit empty-catalog and no-match states", () => {
  const empty = buildDeterministicFallback({
    eligiblePackages: [],
    totalCatalogCount: 0,
    lastUserMessage: "What package do you recommend?",
  });
  assert.ok(empty.includes("no catering packages listed in the catalog"));

  const emptyWithFaq = buildDeterministicFallback({
    eligiblePackages: [],
    totalCatalogCount: 0,
    lastUserMessage: "How does payment work?",
  });
  assert.ok(emptyWithFaq.includes("pay-after-service"));
  assert.ok(emptyWithFaq.includes("no catering packages listed"));

  const noMatch = buildDeterministicFallback({
    eligiblePackages: [],
    totalCatalogCount: 2,
    guestCount: 80,
    budgetAmount: 50000,
    lastUserMessage: "I need catering for 80 guests with 50000 BDT.",
  });
  assert.ok(noMatch.includes("No listed catering packages match"));
  assert.ok(noMatch.includes("80 guests"));
  assert.ok(noMatch.includes("50,000 BDT"));
  assert.ok(!noMatch.includes("Royal Wedding Feast"));
});

test("deterministic fallback lists only eligible packages with computed totals and disclaimer", () => {
  const reply = buildDeterministicFallback({
    eligiblePackages: [CORPORATE_LUNCH],
    totalCatalogCount: 2,
    guestCount: 80,
    budgetAmount: 50000,
    lastUserMessage: "Suggest a corporate lunch package.",
  });

  assert.ok(reply.includes("Corporate Lunch Box"));
  assert.ok(reply.includes("450 BDT per person"));
  assert.ok(reply.includes("36,000 BDT"));
  assert.ok(reply.includes("Chicken Curry"));
  assert.ok(reply.includes("not confirmed here"));
  assert.ok(!reply.includes("Royal Wedding Feast"));
});

test("parseChatMessages enforces the 20-message API limit and final user message", () => {
  const valid = Array.from({ length: MAX_AI_MESSAGES - 1 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
  })).concat({ role: "user", content: "final question" });

  const validDetails: ApiErrorDetail[] = [];
  assert.equal(parseChatMessages(valid, validDetails).length, MAX_AI_MESSAGES);
  assert.equal(validDetails.length, 0);

  const tooMany = [
    ...valid,
    { role: "assistant", content: "extra" },
    { role: "user", content: "one too many" },
  ];
  const tooManyDetails: ApiErrorDetail[] = [];
  assert.equal(parseChatMessages(tooMany, tooManyDetails).length, 0);
  assert.ok(
    tooManyDetails.some(
      (detail) =>
        detail.field === "messages" &&
        detail.message.includes(`1 to ${MAX_AI_MESSAGES}`),
    ),
  );

  const assistantLastDetails: ApiErrorDetail[] = [];
  parseChatMessages(
    [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }],
    assistantLastDetails,
  );
  assert.ok(
    assistantLastDetails.some(
      (detail) =>
        detail.field === "messages" &&
        detail.message.includes("last message must have role user"),
    ),
  );
});

test("AI safe error messages never expose provider details", () => {
  for (const kind of ["notConfigured", "unavailable", "emptyResponse"] as const) {
    const error = createAiUpstreamError(kind);
    assert.equal(error.name, "UpstreamServiceError");
    assert.ok(error.message.startsWith("CaterPro Assistant"));
    assert.ok(!/api[_-]?key|gemini|token|secret/i.test(error.message));
  }
});
