/**
 * Customer-facing shop assistant (with retries and fallback models for
 * temporary failures), no tools. Usually one Gemini answer per message; a
 * second one only when the customer asks about a product whose full details
 * the model asked for (needDetails).
 *
 * The model sees the whole in-stock catalog and answers with JSON
 * ({ reply, productSlugs, quickReplies }). Slugs are checked against the catalog and the
 * product cards are built from database data, so the model can never return
 * a product that does not exist or a price that is not real.
 *
 * Conversations are not stored anywhere.
 */

import {
  ApiError,
  Content,
  FinishReason,
  GoogleGenAI,
  ThinkingLevel,
  Type,
} from "@google/genai";
import httpStatus from "http-status-codes";
import AppError from "../../errorHelpers/appError";
import { getCatalog, isInStock } from "./shopAssistant.catalog";
import {
  ICatalogProduct,
  IShopAssistantChatRequest,
  IShopAssistantChatResponse,
  IShopAssistantProduct,
  IShopAssistantTurn,
} from "./shopAssistant.interface";
import {
  buildShopAssistantInstruction,
  MAX_DETAIL_REQUESTS,
  MAX_QUICK_REPLIES,
  MAX_QUICK_REPLY_LENGTH,
  MAX_SUGGESTED_PRODUCTS,
} from "./shopAssistant.prompt";

const AI_MODEL =
  process.env.SHOP_ASSISTANT_MODEL ||
  process.env.AI_MODEL ||
  "gemini-3.5-flash-lite";
/**
 * Tried in order when the main model fails with a temporary error
 * (overloaded, timed out, rate limited): another Flash-Lite first (fast and
 * cheap), then a full Flash model, which runs on separate capacity.
 * Comma-separated; set to "none" to turn fallbacks off.
 */
const FALLBACK_MODELS = (
  process.env.SHOP_ASSISTANT_FALLBACK_MODELS ||
  process.env.SHOP_ASSISTANT_FALLBACK_MODEL ||
  "gemini-3.1-flash-lite,gemini-3.6-flash"
)
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m && m !== "none");

/** Tries per model, including the first one (only for quick temporary errors). */
const ATTEMPTS_PER_MODEL = 2;
/** Wait before retrying the same model after a short 429 or a 500, in ms. */
const RETRY_DELAY_MS = 1000;
/** One Gemini call may take this long before we give up on it. */
const REQUEST_TIMEOUT_MS = 12_000;
/** The customer never waits longer than about this for an answer or an error. */
const TOTAL_BUDGET_MS = 25_000;
/** Don't start a new call with less time than this left. */
const MIN_CALL_MS = 4_000;

/** HTTP statuses from Gemini that are worth retrying. */
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const FALLBACK_REPLY =
  "দুঃখিত, এই মুহূর্তে উত্তর দিতে পারছি না। একটু পরে আবার চেষ্টা করুন। / Sorry, I can't answer right now. Please try again in a moment.";

let client: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  if (!process.env.AI_API_KEY) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      "The shop assistant is not configured (AI_API_KEY is missing).",
    );
  }
  if (!client) {
    client = new GoogleGenAI({ apiKey: process.env.AI_API_KEY });
  }
  return client;
}

const responseSchema = {
  type: Type.OBJECT,
  properties: {
    reply: { type: Type.STRING },
    productSlugs: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    needDetails: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    quickReplies: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
  },
  required: ["reply", "productSlugs", "needDetails", "quickReplies"],
  propertyOrdering: ["needDetails", "reply", "productSlugs", "quickReplies"],
};

interface IModelOutput {
  reply: string;
  productSlugs: string[];
  needDetails: string[];
  quickReplies: string[];
}

const toStringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

/** Gemini expects the conversation to start with a user turn. */
function toContents(history: IShopAssistantTurn[], message: string): Content[] {
  const firstUser = history.findIndex((t) => t.role === "user");
  const turns = firstUser === -1 ? [] : history.slice(firstUser);
  return [
    ...turns.map(
      (t): Content => ({ role: t.role, parts: [{ text: t.text }] }),
    ),
    { role: "user", parts: [{ text: message }] },
  ];
}

/** A usable answer has a reply, or asks for product details first. */
function parseModelOutput(text: string | undefined): IModelOutput | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as {
      reply?: unknown;
      productSlugs?: unknown;
      needDetails?: unknown;
      quickReplies?: unknown;
    };
    const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
    const productSlugs = toStringList(parsed.productSlugs);
    const needDetails = toStringList(parsed.needDetails);
    const quickReplies = toStringList(parsed.quickReplies);
    return reply || needDetails.length > 0
      ? { reply, productSlugs, needDetails, quickReplies }
      : null;
  } catch {
    return null;
  }
}

/**
 * Products shown in the assistant's previous answer. Follow-up questions
 * ("how do I use the first one?") are usually about these, so their full
 * details are sent with the next message without an extra round trip.
 * The text comes from the client, but it is only matched against the catalog.
 */
function previouslyShownSlugs(history: IShopAssistantTurn[]): string[] {
  const lastModelTurn = [...history].reverse().find((t) => t.role === "model");
  const match = lastModelTurn?.text.match(/\(Suggested products: ([^)]+)\)/);
  return match ? match[1].split(",").map((s) => s.trim()) : [];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Gemini error bodies are JSON; pull out the parts worth logging. */
function readGeminiError(err: ApiError): {
  status?: string;
  quotaId?: string;
  retryDelaySec?: number;
} {
  const retry = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(err.message);
  const quota = /"quotaId"\s*:\s*"([^"]+)"/.exec(err.message);
  const status = /"status"\s*:\s*"([A-Z_]+)"/.exec(err.message);
  return {
    status: status?.[1],
    quotaId: quota?.[1],
    retryDelaySec: retry ? Number(retry[1]) : undefined,
  };
}

/** One short line per error, not the whole JSON body. */
const describeError = (err: unknown) => {
  if (err instanceof ApiError) {
    const { status, quotaId, retryDelaySec } = readGeminiError(err);
    if (status || quotaId) {
      return [
        `status ${err.status}`,
        status,
        quotaId ? `quota ${quotaId}` : null,
        retryDelaySec !== undefined ? `retry in ${retryDelaySec}s` : null,
      ]
        .filter(Boolean)
        .join(", ");
    }
    return `status ${err.status}: ${err.message.slice(0, 300)}`;
  }
  return err instanceof Error
    ? `${err.name}: ${err.message}`
    : String(err);
};

/**
 * Models whose quota is used up, with the time Gemini said to come back.
 * Until then we don't call them at all, so customers get an answer (or the
 * "taking a break" message) at once instead of after several failing calls.
 */
const quotaBlockedUntil = new Map<string, number>();

/** A 429 that asks us to wait longer than this is treated as "quota used up". */
const LONG_WAIT_SEC = 10;

const isQuotaExhausted = (err: unknown): number | null => {
  if (!(err instanceof ApiError) || err.status !== 429) return null;
  const { retryDelaySec, quotaId } = readGeminiError(err);
  if (retryDelaySec !== undefined && retryDelaySec > LONG_WAIT_SEC) {
    return retryDelaySec;
  }
  // Daily quotas without a retry hint: try again in an hour.
  if (quotaId && /PerDay/i.test(quotaId)) return 3600;
  return null;
};

const BUSY_MESSAGE =
  "আমাদের AI সহকারী এই মুহূর্তে বিশ্রামে আছে। একটু পরে আবার চেষ্টা করুন। / Our AI assistant is taking a short break. Please try again later.";

/** Shown when Google's servers are overloaded or down for every model. */
const OVERLOADED_MESSAGE =
  "এই মুহূর্তে অনেক বেশি চাপ, তাই উত্তর দিতে পারছি না। এক মিনিট পর আবার চেষ্টা করুন। / We're very busy right now. Please try again in a minute.";

/**
 * Errors worth one more try on the SAME model: a short rate limit (429) or a
 * random internal error (500). An overloaded (503) or timed-out (504) model
 * rarely recovers within a second, and network errors/timeouts tend to
 * repeat, so for those we move straight on to the next model.
 */
const isSameModelRetryable = (err: unknown) =>
  err instanceof ApiError &&
  RETRYABLE_STATUSES.has(err.status) &&
  err.status !== 503 &&
  err.status !== 504;

/** A 400 that mentions thinking: this model does not accept the thinking setting. */
const isThinkingConfigRejected = (err: unknown) =>
  err instanceof ApiError &&
  err.status === 400 &&
  /think/i.test(err.message);

/** A wrong or blocked API key will not fix itself by retrying or switching model. */
const isKeyProblem = (err: unknown) =>
  err instanceof ApiError && (err.status === 401 || err.status === 403);

/**
 * Calls Gemini, retrying temporary failures and then trying the fallback
 * model. Returns the parsed answer, or null when the model answered but the
 * answer was empty or cut off every time. Throws only when no call succeeded.
 */
async function generateReply(
  ai: GoogleGenAI,
  contents: Content[],
  systemInstruction: string,
): Promise<IModelOutput | null> {
  const models = [AI_MODEL, ...FALLBACK_MODELS].filter(
    (m, i, all) => all.indexOf(m) === i,
  );

  const startedAt = Date.now();
  let lastError: unknown = null;
  let gotUnusableAnswer = false;
  let quotaBlocked = 0;

  for (const model of models) {
    const blockedUntil = quotaBlockedUntil.get(model);
    if (blockedUntil && blockedUntil > Date.now()) {
      quotaBlocked += 1;
      continue;
    }
    quotaBlockedUntil.delete(model);

    // Minimal thinking keeps answers fast; dropped if a model rejects it.
    let useThinkingConfig = true;

    for (let attempt = 0; attempt < ATTEMPTS_PER_MODEL; attempt++) {
      const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < MIN_CALL_MS) break;

      const callStartedAt = Date.now();
      try {
        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction,
            responseMimeType: "application/json",
            responseSchema,
            temperature: 0.4,
            maxOutputTokens: 8192,
            ...(useThinkingConfig
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
              : {}),
            httpOptions: {
              timeout: Math.min(REQUEST_TIMEOUT_MS, remaining),
            },
          },
        });

        const output = parseModelOutput(response.text);
        if (output) {
          // eslint-disable-next-line no-console
          console.info(
            `[shop-assistant] ${model} answered in ${Date.now() - callStartedAt} ms (total ${Date.now() - startedAt} ms)`,
          );
          return output;
        }

        // Answered, but empty, blocked or cut off: try again.
        gotUnusableAnswer = true;
        const finishReason = response.candidates?.[0]?.finishReason;
        // eslint-disable-next-line no-console
        console.warn(
          `[shop-assistant] ${model} attempt ${attempt + 1}: unusable answer (finishReason ${finishReason ?? "none"}${
            finishReason === FinishReason.MAX_TOKENS ? ", output was cut off" : ""
          })`,
        );
      } catch (err) {
        lastError = err;
        // eslint-disable-next-line no-console
        console.error(
          `[shop-assistant] ${model} attempt ${attempt + 1} failed after ${Date.now() - callStartedAt} ms: ${describeError(err)}`,
        );

        if (isKeyProblem(err)) {
          throw new AppError(
            httpStatus.SERVICE_UNAVAILABLE,
            "The shop assistant is not configured correctly (AI API key rejected).",
          );
        }
        const waitSec = isQuotaExhausted(err);
        if (waitSec !== null) {
          quotaBlockedUntil.set(model, Date.now() + waitSec * 1000);
          quotaBlocked += 1;
          // eslint-disable-next-line no-console
          console.error(
            `[shop-assistant] ${model} quota used up; not calling it again for ${Math.round(waitSec / 60)} min. Enable billing on the Gemini API key to lift the free-tier limit.`,
          );
          break;
        }
        if (useThinkingConfig && isThinkingConfigRejected(err)) {
          useThinkingConfig = false;
          continue;
        }
        // Overloaded, timeout, network error, 400, 404 unknown model: next model.
        if (!isSameModelRetryable(err)) break;
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  if (gotUnusableAnswer) return null;

  if (quotaBlocked === models.length) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, BUSY_MESSAGE);
  }

  // eslint-disable-next-line no-console
  console.error(
    `[shop-assistant] all models failed; last error: ${describeError(lastError)}`,
  );
  throw new AppError(httpStatus.SERVICE_UNAVAILABLE, OVERLOADED_MESSAGE);
}

/** Short, distinct, plain-text buttons; anything too long is dropped, not cut. */
const cleanQuickReplies = (replies: string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of replies) {
    const text = raw.replace(/\s+/g, " ").trim();
    const key = text.toLowerCase();
    if (!text || text.length > MAX_QUICK_REPLY_LENGTH || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (result.length >= MAX_QUICK_REPLIES) break;
  }
  return result;
};

const toCard = (p: ICatalogProduct): IShopAssistantProduct => ({
  _id: p._id,
  slug: p.slug,
  title: p.title,
  brand: p.brand,
  size: p.size,
  price: p.price,
  discountPrice: p.discountPrice,
  images: p.images,
  availableStock: p.availableStock,
});

async function chat({
  message,
  history = [],
}: IShopAssistantChatRequest): Promise<IShopAssistantChatResponse> {
  const ai = getClient();
  const catalog = await getCatalog();
  const bySlug = new Map(catalog.map((p) => [p.slug, p]));
  const contents = toContents(history, message);

  /** Known, de-duplicated catalog products for a list of slugs. */
  const pick = (slugs: string[], max: number) => {
    const found: ICatalogProduct[] = [];
    for (const slug of slugs) {
      const product = bySlug.get(slug);
      if (product && !found.includes(product)) found.push(product);
      if (found.length >= max) break;
    }
    return found;
  };

  // First call: full details of the products shown last time come along,
  // so the usual follow-up question needs only one call.
  const preloaded = pick(previouslyShownSlugs(history), MAX_SUGGESTED_PRODUCTS);
  let output = await generateReply(
    ai,
    contents,
    buildShopAssistantInstruction(catalog, preloaded, true),
  );

  // The model asked about other products: send their full details and ask
  // again. The second call cannot ask for more, so this is at most two calls.
  const requested = output
    ? pick(output.needDetails, MAX_DETAIL_REQUESTS).filter(
        (p) => !preloaded.includes(p),
      )
    : [];
  // (Also when it asked only for details it already had, leaving no reply.)
  if (output && (requested.length > 0 || !output.reply)) {
    output = await generateReply(
      ai,
      contents,
      buildShopAssistantInstruction(
        catalog,
        [...preloaded, ...requested],
        false,
      ),
    );
  }

  if (!output || !output.reply) {
    return { reply: FALLBACK_REPLY, products: [], quickReplies: [] };
  }

  const products = pick(output.productSlugs, MAX_SUGGESTED_PRODUCTS * 2)
    .filter(isInStock)
    .slice(0, MAX_SUGGESTED_PRODUCTS)
    .map(toCard);

  return {
    reply: output.reply,
    products,
    quickReplies: cleanQuickReplies(output.quickReplies),
  };
}

export const ShopAssistantService = {
  chat,
};
