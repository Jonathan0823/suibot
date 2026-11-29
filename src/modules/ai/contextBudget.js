import { DEFAULT_TOKEN_BUDGET } from "../conversation/shared.js";
import { getProviderApiKey, loadAiConfig } from "./config.js";
import { modelCatalog } from "./modelCatalog.js";

const SAFETY_FRACTION = 0.6;
const DEFAULT_CEILING = 32_000;
const DEFAULT_BACKOFF_MS = 60_000;

const positive = (value, otherwise) => (Number(value) > 0 ? Number(value) : otherwise);

/**
 * The Conversation token budget, derived from the smallest enabled model (ADR-0003).
 * Returns an async resolver that never throws and never yields 0.
 */
export function createContextBudget({
  loadConfig = loadAiConfig,
  getApiKey = getProviderApiKey,
  catalog = modelCatalog,
  env = process.env,
  now = Date.now,
  backoffMs = DEFAULT_BACKOFF_MS,
} = {}) {
  // Per provider type, endpoint and model: last known size, last failure, lookup in flight.
  const known = new Map();
  let lastBudget = null;

  function refresh(entry, provider) {
    const lookup = async () => {
      let size = null;
      try {
        const apiKey = getApiKey(provider, env.AI_ENCRYPTION_KEY);
        const listing = { type: provider.type, baseUrl: provider.baseUrl, apiKey };
        size = await catalog.getContextTokens(listing, provider.model);
      } catch {
        // Treated like an unknown size.
      }
      if (size > 0) {
        entry.size = size;
        entry.failedAt = null;
      } else {
        entry.failedAt = now();
      }
    };
    // Cleared in finally(), which runs after the assignment even when lookup() never suspends.
    entry.pending ??= lookup().finally(() => {
      entry.pending = null;
    });
    return entry.pending;
  }

  // Waits for the lookup only until it has failed once; after that it retries in the background.
  async function sizeOf(provider) {
    const key = JSON.stringify([provider.type, provider.baseUrl || "", provider.model]);
    let entry = known.get(key);
    if (!entry) {
      entry = { size: null, failedAt: null, pending: null };
      known.set(key, entry);
    }
    if (entry.failedAt === null) await refresh(entry, provider);
    else if (now() - entry.failedAt >= backoffMs) refresh(entry, provider);
    return entry.size;
  }

  return async function resolveBudget() {
    const fallback = positive(env.CONVERSATION_TOKEN_BUDGET, DEFAULT_TOKEN_BUDGET);
    try {
      const { providers } = await loadConfig();
      const sizes = await Promise.all(providers.map(sizeOf));
      const found = sizes.filter((size) => size !== null);
      const ceiling = positive(env.CONVERSATION_TOKEN_CEILING, DEFAULT_CEILING);
      let budget = found.length
        ? Math.min(Math.min(...found) * SAFETY_FRACTION, ceiling)
        : fallback;
      if (found.length < sizes.length) budget = Math.min(budget, fallback);
      lastBudget = Math.max(1, Math.floor(budget));
      return lastBudget;
    } catch {
      return lastBudget ?? fallback;
    }
  };
}
