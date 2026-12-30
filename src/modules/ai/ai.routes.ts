import { GoogleGenAI } from "@google/genai";
import { Router } from "express";
import { getEnvironment } from "../../config/env.js";
import { aiRateLimit } from "../../middlewares/rate-limit.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { sendSuccess } from "../../utils/http.js";
import { findCategoryById } from "../packages/category.repository.js";
import { listPackages } from "../packages/package.repository.js";
import {
  buildPublicBookablePackageFilter,
  isPackageBookable,
  resolvePackageAvailability,
  resolvePackageVisibility,
} from "../packages/package-policy.js";
import type { StoredPackageDocument } from "../packages/package.types.js";
import {
  assertAllowedBodyKeys,
  parsePositiveInteger,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import {
  AI_SYSTEM_INSTRUCTION,
  buildAiPrompt,
  buildDeterministicFallback,
  buildDeterministicPolicyAnswer,
  buildGroundedPackageReferences,
  createAiUpstreamError,
  evaluateCatalogPackages,
  parseBudgetAmount,
  parseChatMessages,
  serializePackagePrice,
  validateAiReply,
  type AiCatalogPackage,
} from "./ai-grounding.js";

export const aiRouter = Router();

const MAX_CATALOG_PACKAGES = 30;
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

interface GeminiProviderError {
  name?: string;
  message?: string;
  status?: number;
  code?: string | number;
}

export function toCatalogPackage(
  pkg: StoredPackageDocument,
  categoryName: string,
): AiCatalogPackage | null {
  if (!isPackageBookable(pkg)) {
    return null;
  }

  const pricePerPerson = serializePackagePrice(pkg.pricePerPerson);
  if (pricePerPerson === null) {
    return null;
  }

  return {
    id: pkg._id.toHexString(),
    name: pkg.name,
    categoryName,
    pricePerPerson,
    minimumGuestCount: Number(pkg.minimumGuestCount),
    shortDescription: pkg.shortDescription,
    description: pkg.description,
    ...(pkg.additionalInformation
      ? { additionalInformation: pkg.additionalInformation }
      : {}),
    isFeatured: pkg.isFeatured === true,
    availabilityStatus: resolvePackageAvailability(pkg),
    visibility: resolvePackageVisibility(pkg),
    menuItems: pkg.menuItems.map((item) => ({
      name: item.name,
      foodCategory: item.foodCategory,
      ...(item.description ? { description: item.description } : {}),
    })),
  };
}

export function toEligibleCatalogPackages(
  packages: readonly StoredPackageDocument[],
  categoryNames: readonly string[],
): AiCatalogPackage[] {
  return packages
    .map((pkg, index) =>
      toCatalogPackage(pkg, categoryNames[index] ?? "Uncategorized"),
    )
    .filter((pkg): pkg is AiCatalogPackage => pkg !== null);
}

async function loadCatalog(): Promise<AiCatalogPackage[]> {
  const packages = await listPackages({
    filter: buildPublicBookablePackageFilter(),
    pagination: { skip: 0, limit: MAX_CATALOG_PACKAGES },
  });

  const categoryNames = await Promise.all(
    packages.map(async (pkg) => {
      const category = await findCategoryById(pkg.categoryId);
      return category?.name ?? "Uncategorized";
    }),
  );

  return toEligibleCatalogPackages(packages, categoryNames);
}

/**
 * POST /api/v1/ai/chat (FR-AI-001..004, NFR-SEC-002).
 * Access scope (Guest vs Customer) remains PENDING, so the endpoint is public
 * but rate-limited and grounded strictly in server-side MongoDB catalog data.
 */
aiRouter.post("/chat", aiRateLimit, async (req, res, next) => {
  try {
    const details: ApiErrorDetail[] = [];

    const body = assertAllowedBodyKeys(
      req.body,
      ["messages", "guestCount", "budget", "eventType", "preferences"],
      details,
    );

    const messages = parseChatMessages(body.messages, details);

    const guestCount = parsePositiveInteger(
      body.guestCount,
      "guestCount",
      { max: 100_000 },
      details,
    );

    const budget = parseString(
      body.budget,
      "budget",
      { maxLength: 100 },
      details,
    );

    let budgetAmount: number | undefined;
    if (budget !== undefined) {
      const parsedBudget = parseBudgetAmount(budget);
      if (parsedBudget === null) {
        details.push({
          field: "budget",
          message:
            "Must be a positive BDT amount, for example 40000 or 40,000 BDT.",
        });
      } else {
        budgetAmount = parsedBudget;
      }
    }

    const eventType = parseString(
      body.eventType,
      "eventType",
      { maxLength: 160 },
      details,
    );

    const preferences = parseString(
      body.preferences,
      "preferences",
      { maxLength: 1000 },
      details,
    );

    throwIfInvalid(details);

    const lastUserMessage = messages[messages.length - 1]?.content ?? "";
    const policyReply = buildDeterministicPolicyAnswer(lastUserMessage);

    if (policyReply) {
      const catalog = await loadCatalog();
      sendSuccess(res, {
        reply: policyReply,
        groundedPackageReferences: [],
        catalogEmpty: catalog.length === 0,
      });
      return;
    }

    const { geminiApiKey } = getEnvironment();

    if (!geminiApiKey) {
      throw createAiUpstreamError("notConfigured");
    }

    const catalog = await loadCatalog();
    const evaluated = evaluateCatalogPackages(catalog, {
      ...(guestCount !== undefined ? { guestCount } : {}),
      ...(budgetAmount !== undefined ? { budgetAmount } : {}),
    });
    const eligiblePackages = evaluated.eligible;
    const catalogEmpty = catalog.length === 0;

    const constraints = {
      ...(guestCount !== undefined ? { guestCount } : {}),
      ...(budgetAmount !== undefined ? { budgetAmount } : {}),
    };

    if (eligiblePackages.length === 0) {
      const reply = buildDeterministicFallback({
        eligiblePackages,
        totalCatalogCount: catalog.length,
        lastUserMessage,
        ...constraints,
      });
      sendSuccess(res, {
        reply,
        groundedPackageReferences: [],
        catalogEmpty,
      });
      return;
    }

    const prompt = buildAiPrompt({
      packages: eligiblePackages,
      messages,
      ...constraints,
      ...(eventType ? { eventType } : {}),
      ...(preferences ? { preferences } : {}),
    });

    let reply: string;

    try {
      const ai = new GoogleGenAI({
        apiKey: geminiApiKey,
      });

      const response = await ai.models.generateContent({
        model: DEFAULT_MODEL,
        contents: prompt,
        config: {
          systemInstruction: AI_SYSTEM_INSTRUCTION,
          temperature: 0.3,
          maxOutputTokens: 600,
        },
      });

      reply = (response.text ?? "").trim();
    } catch (error) {
      const providerError = error as GeminiProviderError;

      console.error("[Gemini Provider Error]", {
        name: providerError.name,
        status: providerError.status,
        code: providerError.code,
        message: providerError.message?.slice(0, 300),
      });

      throw createAiUpstreamError("unavailable");
    }

    if (!reply) {
      throw createAiUpstreamError("emptyResponse");
    }

    const validation = validateAiReply(reply, {
      eligiblePackages,
      allPackages: catalog,
      ...constraints,
    });

    if (!validation.valid) {
      reply = buildDeterministicFallback({
        eligiblePackages,
        totalCatalogCount: catalog.length,
        lastUserMessage,
        ...constraints,
      });
    }

    const groundedPackageReferences = buildGroundedPackageReferences(
      reply,
      eligiblePackages,
    );

    sendSuccess(res, {
      reply,
      groundedPackageReferences,
      catalogEmpty,
    });
  } catch (error) {
    next(error);
  }
});
