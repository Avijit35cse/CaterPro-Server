
import { GoogleGenAI } from "@google/genai";
import { Router } from "express";
import { getEnvironment } from "../../config/env.js";
import { aiRateLimit } from "../../middlewares/rate-limit.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { UpstreamServiceError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { listPackages } from "../packages/package.repository.js";
import { findCategoryById } from "../packages/category.repository.js";
import {
  assertAllowedBodyKeys,
  parsePositiveInteger,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";

export const aiRouter = Router();

const MAX_MESSAGES = 20;
const MAX_CATALOG_PACKAGES = 30;
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

interface GeminiProviderError {
  name?: string;
  message?: string;
  status?: number;
  code?: string | number;
}

const SYSTEM_INSTRUCTION = [
  "You are CaterPro Assistant, a helpful catering platform guide.",
  "Answer using only the CaterPro catalog context and platform facts provided below.",
  "Never invent package names, prices, guest minimums, availability, or policies.",
  "Display currency is BDT. Menu items are embedded in packages.",
  "If a request cannot be answered from the provided context, say so clearly and suggest browsing /packages.",
  "Do not claim that a booking is confirmed, paid, or available.",
  "Keep replies concise, friendly, and in plain text.",
].join(" ");

function parseMessages(
  raw: unknown,
  details: ApiErrorDetail[],
): ChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) {
    details.push({
      field: "messages",
      message: `Must be an array of 1 to ${MAX_MESSAGES} messages.`,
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

async function buildCatalogContext(): Promise<string> {
  const packages = await listPackages({
    pagination: { skip: 0, limit: MAX_CATALOG_PACKAGES },
  });

  const lines = await Promise.all(
    packages.map(async (pkg) => {
      const category = await findCategoryById(pkg.categoryId);
      const menu = pkg.menuItems.map((item) => item.name).join(", ");

      return [
        `- id: ${pkg._id.toHexString()}`,
        `  name: ${pkg.name}`,
        `  category: ${category?.name ?? "Uncategorized"}`,
        `  pricePerPerson: ${pkg.pricePerPerson.toString()} BDT`,
        `  minimumGuestCount: ${Number(pkg.minimumGuestCount)}`,
        `  shortDescription: ${pkg.shortDescription}`,
        `  menuItems: ${menu || "Not specified"}`,
      ].join("\n");
    }),
  );

  return lines.length > 0
    ? lines.join("\n")
    : "No packages are currently published.";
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

    const messages = parseMessages(body.messages, details);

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

    const { geminiApiKey } = getEnvironment();

    if (!geminiApiKey) {
      throw new UpstreamServiceError(
        "CaterPro Assistant is not configured on this deployment.",
      );
    }

    const [catalogContext, packages] = await Promise.all([
      buildCatalogContext(),
      listPackages({
        pagination: { skip: 0, limit: MAX_CATALOG_PACKAGES },
      }),
    ]);

    const constraints = [
      guestCount ? `Guest count: ${guestCount}` : "",
      budget ? `Budget hint: ${budget}` : "",
      eventType ? `Event type: ${eventType}` : "",
      preferences ? `Preferences: ${preferences}` : "",
    ]
      .filter(Boolean)
      .join("; ");

    const prompt = [
      "CaterPro catalog context:",
      catalogContext,
      constraints ? `User constraints: ${constraints}` : "",
      "Conversation:",
      ...messages.map(
        (message) => `${message.role}: ${message.content}`,
      ),
      "Assistant:",
    ]
      .filter(Boolean)
      .join("\n");

    let reply: string;

    try {
      const ai = new GoogleGenAI({
        apiKey: geminiApiKey,
      });

      const response = await ai.models.generateContent({
        model: DEFAULT_MODEL,
        contents: prompt,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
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

      throw new UpstreamServiceError(
        "CaterPro Assistant is temporarily unavailable.",
      );
    }

    if (!reply) {
      throw new UpstreamServiceError(
        "CaterPro Assistant returned no response.",
      );
    }

    const groundedPackageReferences = packages
      .filter(
        (pkg) =>
          reply.includes(pkg._id.toHexString()) ||
          reply.toLowerCase().includes(pkg.name.toLowerCase()),
      )
      .map((pkg) => ({
        id: pkg._id.toHexString(),
        name: pkg.name,
        pricePerPerson: pkg.pricePerPerson.toString(),
        currency: "BDT",
      }));

    sendSuccess(res, {
      reply,
      groundedPackageReferences,
    });
  } catch (error) {
    next(error);
  }
});
