import { createHash } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { PROVIDER_TYPES } from "./config.js";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 2500;
export const MAX_SUGGESTIONS = 25;

export function filterModelIds(ids, query, limit = MAX_SUGGESTIONS) {
  const needle = String(query || "").toLowerCase();
  const matches = ids.filter((id) => id.toLowerCase().includes(needle));
  const free = matches.filter((id) => id.endsWith(":free"));
  const rest = matches.filter((id) => !id.endsWith(":free"));
  return [...free, ...rest].slice(0, limit);
}

const stripPrefix = (id) => String(id).replace(/^models\//, "");

// The smallest of the sizes a listing reports, or null when it reports none.
function smallestSize(...values) {
  const sizes = values.filter((value) => Number.isFinite(value) && value > 0);
  return sizes.length ? Math.min(...sizes) : null;
}

function getModelsUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("unsupported protocol");
  const normalized = url
    .toString()
    .replace(/\/$/, "")
    .replace(/\/chat\/completions$/, "");
  return `${normalized}/models`;
}

function cacheKeyFor({ type, baseUrl, apiKey }) {
  const keyHash = createHash("sha256")
    .update(String(apiKey || ""))
    .digest("hex")
    .slice(0, 16);
  return `${type}|${baseUrl || ""}|${keyHash}`;
}

export function createModelCatalog({
  fetchImpl = (...args) => fetch(...args),
  geminiClientFactory = (apiKey) => new GoogleGenAI({ apiKey }),
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const cache = new Map();

  async function fetchGemini(apiKey) {
    const pager = await geminiClientFactory(apiKey).models.list();
    const models = [];
    for await (const model of pager) {
      const actions = model.supportedActions || model.supportedGenerationMethods || [];
      if (actions.includes("generateContent") && model.name) {
        models.push({
          id: stripPrefix(model.name),
          contextTokens: smallestSize(model.inputTokenLimit),
        });
      }
    }
    return models;
  }

  async function fetchOpenAiCompatible({ baseUrl, apiKey }) {
    const response = await fetchImpl(getModelsUrl(baseUrl), {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error("model list request failed");
    const body = await response.json();
    return (body?.data || [])
      .filter((m) => typeof m?.id === "string" && m.id)
      .map((m) => ({
        id: m.id,
        contextTokens: smallestSize(
          m.context_length,
          m.top_provider?.context_length,
          m.max_model_len,
        ),
      }));
  }

  function cachedEntry(provider) {
    const entry = cache.get(cacheKeyFor(provider));
    if (!entry) return null;
    if (now() - entry.at >= ttlMs) {
      cache.delete(cacheKeyFor(provider));
      return null;
    }
    return entry;
  }

  function peek(provider) {
    return cachedEntry(provider)?.models.map((m) => m.id) ?? null;
  }

  async function loadModels(provider) {
    const cached = cachedEntry(provider);
    if (cached) return cached.models;
    try {
      const work =
        provider.type === PROVIDER_TYPES.GEMINI
          ? fetchGemini(provider.apiKey)
          : fetchOpenAiCompatible(provider);
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      });
      const models = await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
      work.catch(() => {});
      cache.set(cacheKeyFor(provider), { models, at: now() });
      return models;
    } catch {
      return null;
    }
  }

  async function listModels(provider) {
    return (await loadModels(provider))?.map((m) => m.id) ?? null;
  }

  // null means unknown: the listing failed, lacks the model, or reports no size for it.
  async function getContextTokens(provider, model) {
    const wanted = stripPrefix(model);
    const models = await loadModels(provider);
    return models?.find((m) => stripPrefix(m.id) === wanted)?.contextTokens ?? null;
  }

  return { listModels, peek, getContextTokens };
}

export const modelCatalog = createModelCatalog();
