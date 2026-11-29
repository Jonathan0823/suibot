import { titleCase } from "../../utils/titleCase.js";
import { TOOL_GUIDE } from "../ai/tools.js";
import { DEFAULT_TOKEN_BUDGET, IDLE_EXPIRY_MS, buildKey, normalizeTurn } from "./shared.js";
import { estimateTokens } from "./tokens.js";

const DEFAULTS = {
  tokenBudget: DEFAULT_TOKEN_BUDGET,
  compactAt: 0.8,
  compactTo: 0.4,
  keepTurns: 6,
  summaryTokens: 1000, // the Summary cap the summarizer is told to stay under
  idleExpiryMs: IDLE_EXPIRY_MS,
  sweepIntervalMs: 60 * 60 * 1000,
};

const RULES = [
  "The timezone is Asia/Jakarta or UTC +7.",
  "Don't reveal conversation context or internal notes in your response.",
].join(" ");

// error.name or errorType only, never message text.
const errorTypeOf = (error) => error?.errorType || error?.name || "unknown";

const keyFor = ({ guildId, channelId, userId, commandName }) =>
  buildKey({ guildId, channelId, userId, persona: commandName });

const SUMMARIZER_INSTRUCTION = [
  "You keep notes on a chat between a member and a character. Update the existing Summary with the new Turns and reply with the full updated Summary only.",
  "Use exactly these sections: 'About the member', 'Scene and running jokes', 'Open threads'.",
  "Write in the language the Conversation uses.",
  "Update the existing Summary instead of rewriting it from scratch. Do not invent facts. Keep names and numbers exactly as written.",
  "Keep the whole Summary under about 1000 tokens.",
].join(" ");

function summarizerPrompt(summary, turns) {
  const folded = turns.map((turn) => `${turn.role}: ${turn.text}`).join("\n");
  return `Existing Summary:\n${summary || "(none yet)"}\n\nNew Turns to fold in:\n${folded}`;
}

/**
 * Conversation module: owns one conversation turn from load to persist.
 * @param {object} deps
 * @param {{get, put, delete, keys}} deps.store conversation store
 * @param {Function} deps.generate provider routing generate()
 * @param {() => number} [deps.now] clock
 * @param {(event: string, details: object) => void} [deps.logEvent] structured event logger
 * @param {number|(() => number|Promise<number>)} [deps.tokenBudget] resolved once per reply
 */
export function createConversation({
  store,
  generate,
  now = Date.now,
  logEvent = () => {},
  ...tunables
}) {
  const cfg = { ...DEFAULTS, ...tunables };
  let lastSweepAt = null;
  let sweeping = false;
  const queues = new Map();
  // Per Conversation: provider-reported tokens divided by our estimate, from the last reply.
  const calibration = new Map();

  async function resolveBudget() {
    try {
      const value =
        typeof cfg.tokenBudget === "function" ? await cfg.tokenBudget() : cfg.tokenBudget;
      if (value > 0) return value;
    } catch (error) {
      logEvent("ai_token_budget_failed", { errorType: errorTypeOf(error) });
    }
    return DEFAULTS.tokenBudget;
  }

  // One operation at a time per Conversation key; different keys run concurrently.
  function enqueue(key, operation) {
    const run = (queues.get(key) ?? Promise.resolve()).then(operation);
    const tail = run.catch(() => {});
    queues.set(key, tail);
    tail.then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
  }

  function isExpired(record, at) {
    return typeof record?.lastActive === "number" && at - record.lastActive > cfg.idleExpiryMs;
  }

  // Runs in the background, outside any Conversation's queue slot. Each expired Conversation is
  // deleted through its own queue, and lastSweepAt only advances once the whole sweep succeeded.
  async function sweep(at) {
    for (const key of await store.keys()) {
      await enqueue(key, async () => {
        if (isExpired(await store.get(key), at)) await store.delete(key);
      });
    }
  }

  function sweepIfDue(at) {
    if (sweeping || (lastSweepAt !== null && at - lastSweepAt < cfg.sweepIntervalMs)) return;
    sweeping = true;
    sweep(at)
      .then(() => {
        lastSweepAt = at;
      })
      .catch((error) => logEvent("ai_sweep_failed", { errorType: errorTypeOf(error) }))
      .finally(() => {
        sweeping = false;
      });
  }

  async function load(key, at, commandName) {
    let record = await store.get(key);
    if (isExpired(record, at)) {
      await store.delete(key);
      record = null;
    }
    return {
      recent: (record?.recent ?? []).map((turn) => normalizeTurn(turn, commandName)),
      summary: typeof record?.summary === "string" ? record.summary : "",
    };
  }

  function buildSystemInstruction(persona, summary) {
    // Layers: who you are, fixed rules, how to use Tools, then what happened so far.
    const layers = [persona.trim(), `[Rules]\n${RULES}`, `[Tools]\n${TOOL_GUIDE}`];
    if (summary) layers.push(`[Summary] ${summary}`);
    return layers.join("\n\n");
  }

  const measure = (key, summaryTokens, turns) =>
    Math.ceil(
      (calibration.get(key) ?? 1) *
        (summaryTokens + turns.reduce((sum, turn) => sum + estimateTokens(turn.text), 0)),
    );
  const tokensOf = (key, summary, turns) => measure(key, estimateTokens(summary), turns);

  // Picks where to cut the oldest Turns: the Turns that stay must start with a member Turn.
  // Prefers the first such boundary at or after `wanted` (up to `maxCut`), then the last one before
  // it. With `pastMax`, a boundary beyond `maxCut` is the last resort so Compaction never stalls.
  function chooseCut(recent, wanted, maxCut, { pastMax = false } = {}) {
    const isBoundary = (i) => recent[i]?.role === "user";
    for (let i = Math.max(1, wanted); i <= maxCut; i++) if (isBoundary(i)) return i;
    for (let i = Math.min(wanted, maxCut) - 1; i >= 1; i--) if (isBoundary(i)) return i;
    if (pastMax) for (let i = maxCut + 1; i < recent.length; i++) if (isBoundary(i)) return i;
    return 0;
  }

  // How many of the oldest Turns to fold: enough that the new Summary (reserved at its cap) plus
  // the remaining Turns fit in compactTo, never the last keepTurns where a boundary allows.
  // With `mustFit`, Turns that stay must also fit the budget, even if that folds some of keepTurns.
  function foldCount(key, recent, budget, { mustFit = false } = {}) {
    const maxFold = Math.max(0, recent.length - cfg.keepTurns);
    const target = budget * cfg.compactTo;
    let wanted = 1;
    while (wanted < maxFold && measure(key, cfg.summaryTokens, recent.slice(wanted)) > target) {
      wanted++;
    }
    const cut = chooseCut(recent, wanted, maxFold, { pastMax: true });
    const kept = measure(key, cfg.summaryTokens, recent.slice(cut));
    return mustFit && kept > budget ? fittingCut(key, cfg.summaryTokens, recent, budget) : cut;
  }

  // The first member Turn from which the rest fits the budget; recent.length when none does.
  function fittingCut(key, summaryTokens, recent, budget) {
    const cut = recent.findIndex(
      (turn, i) => turn.role === "user" && measure(key, summaryTokens, recent.slice(i)) <= budget,
    );
    return cut === -1 ? recent.length : cut;
  }

  // Drops the oldest Turns (never the last keepTurns) until Summary plus Turns fit the budget.
  function trimmedRecent(key, summary, recent, budget) {
    if (tokensOf(key, summary, recent) <= budget) return recent;
    const maxCut = Math.max(0, recent.length - cfg.keepTurns);
    let wanted = 1;
    while (wanted < maxCut && tokensOf(key, summary, recent.slice(wanted)) > budget) {
      wanted++;
    }
    return recent.slice(chooseCut(recent, wanted, maxCut));
  }

  async function compactOnce(key, { requestId, commandName }, budget, options) {
    const stored = await store.get(key);
    if (!stored) return;
    const record = {
      ...stored,
      recent: stored.recent.map((turn) => normalizeTurn(turn, commandName)),
    };
    const before = tokensOf(key, record.summary ?? "", record.recent);
    if (before <= budget * cfg.compactAt) return;
    const folded = foldCount(key, record.recent, budget, options);
    if (folded === 0) return;

    let next = null;
    let outcome = "failed";
    let errorType;
    try {
      const { text } = await generate({
        requestId,
        commandName,
        googleSearch: false,
        systemInstruction: SUMMARIZER_INSTRUCTION,
        turns: [
          { role: "user", text: summarizerPrompt(record.summary, record.recent.slice(0, folded)) },
        ],
      });
      if (!text?.trim())
        throw Object.assign(new Error("empty summary"), { errorType: "empty_summary" });
      next = { ...record, summary: text.trim(), recent: record.recent.slice(folded) };
      outcome = "summarized";
    } catch (error) {
      errorType = errorTypeOf(error);
      if (before > budget) {
        next = { ...record, recent: record.recent.slice(folded) };
        outcome = "trimmed";
      }
    }

    let turnsFolded = next ? folded : 0;
    if (next) {
      const kept = trimmedRecent(key, next.summary ?? "", next.recent, budget);
      if (kept.length < next.recent.length) {
        turnsFolded += next.recent.length - kept.length;
        next = { ...next, recent: kept };
        outcome = "trimmed";
      }
    }

    // Watermark: a changed version means the Conversation moved on while we were summarizing.
    if (next && (await store.get(key))?.version !== record.version) {
      next = null;
      turnsFolded = 0;
      outcome = "failed";
      errorType = "conflict";
    }
    if (next) await store.put(key, next);

    const after = next ? tokensOf(key, next.summary ?? "", next.recent) : before;
    logEvent("ai_compaction", {
      requestId,
      commandName,
      turnsFolded,
      tokensBefore: before,
      tokensAfter: after,
      outcome,
      ...(errorType ? { errorType } : {}),
    });
  }

  const logCompactionError = (context) => (error) =>
    logEvent("ai_compaction", {
      requestId: context.requestId,
      commandName: context.commandName,
      outcome: "failed",
      errorType: errorTypeOf(error),
    });

  function compact(key, context, budget) {
    return enqueue(key, () => compactOnce(key, context, budget)).catch(logCompactionError(context));
  }

  function reset(scope) {
    const key = keyFor(scope);
    return enqueue(key, async () => {
      await store.delete(key);
      calibration.delete(key);
      return { kind: "reset" };
    });
  }

  async function respond({ scope, speaker, text, persona, context }) {
    if (text.toLowerCase() === "reset") return reset(scope);
    const userText = text === "" ? `Halo, ${titleCase(scope.commandName)}!` : text;
    const key = keyFor(scope);
    return enqueue(key, async () => {
      const at = now();
      sweepIfDue(at);
      let conversation = await load(key, at, scope.commandName);
      const budget = await resolveBudget();
      const compaction = { requestId: context?.requestId, commandName: scope.commandName };

      // An oversized request (say, after falling back to a smaller model) would fail, and
      // Compaction otherwise only runs after a reply. Called directly: we hold this key's queue.
      if (tokensOf(key, conversation.summary, conversation.recent) > budget) {
        await compactOnce(key, compaction, budget, { mustFit: true }).catch(
          logCompactionError(compaction),
        );
        conversation = await load(key, at, scope.commandName);
        // Final check: drop whatever still does not fit. The Summary is always kept, so a Summary
        // larger than the whole budget is sent with no stored Turns.
        const { summary, recent } = conversation;
        if (tokensOf(key, summary, recent) > budget) {
          const cut = fittingCut(key, estimateTokens(summary), recent, budget);
          conversation = { summary, recent: recent.slice(cut) };
        }
      }

      const memberTurn = { role: "user", text: `from ${speaker}: ${userText}` };
      const sentTurns = [...conversation.recent, memberTurn];
      const systemInstruction = buildSystemInstruction(persona, conversation.summary);
      const { text: reply, usage } = await generate({
        ...context,
        turns: sentTurns,
        systemInstruction,
      });

      if (usage?.promptTokens > 0) {
        const estimated =
          estimateTokens(systemInstruction) +
          sentTurns.reduce((sum, turn) => sum + estimateTokens(turn.text), 0);
        calibration.set(key, Math.max(0.5, usage.promptTokens / estimated));
      }
      const recent = [...sentTurns, { role: "model", text: reply }];
      await store.put(key, {
        recent,
        summary: conversation.summary,
        lastActive: at,
      });
      if (tokensOf(key, conversation.summary, recent) > budget * cfg.compactAt) {
        compact(key, compaction, budget);
      }
      return { kind: "reply", text: reply };
    });
  }

  return { respond, reset };
}
