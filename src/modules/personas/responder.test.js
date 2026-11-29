import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryStore } from "../conversation/memoryStore.js";
import { personas } from "./index.js";
import { createPersonaResponder } from "./responder.js";

const makeMessage = () => {
  const sent = [];
  return {
    sent,
    guildId: "g1",
    channelId: "c1",
    author: { id: "u1", username: "someone", globalName: "Someone" },
    channel: { send: async ({ content }) => void sent.push(content) },
  };
};

const persona = { trigger: "t", personaId: "testpersona", instruction: "Be a test." };

describe("createPersonaResponder", () => {
  it("sends a split reply and stores Turns under the personaId", async () => {
    const store = createMemoryStore();
    const requests = [];
    const long = Array.from({ length: 5 }, (_, i) => `line${i} ${"x".repeat(900)}`).join("\n");
    const generate = async (request) => {
      requests.push(request);
      return { text: long };
    };
    const responder = createPersonaResponder({ store, generate, logEvent: () => {} });
    const message = makeMessage();

    await responder.reply(message, persona, ["hello", "there"]);

    expect(message.sent.length).toBeGreaterThan(1);
    expect(message.sent.every((part) => part.length <= 2000)).toBe(true);
    expect(requests[0].systemInstruction).toContain("Be a test.");
    expect(await store.keys()).toEqual(["g1:c1:u1:testpersona"]);
    const record = await store.get("g1:c1:u1:testpersona");
    expect(record.recent.map((turn) => turn.role)).toEqual(["user", "model"]);
  });

  it("passes a budget resolver through to the Conversation", async () => {
    let resolved = 0;
    const responder = createPersonaResponder({
      store: createMemoryStore(),
      generate: async () => ({ text: "ok" }),
      logEvent: () => {},
      tokenBudget: async () => {
        resolved++;
        return 8000;
      },
    });
    await responder.reply(makeMessage(), persona, ["hi"]);
    expect(resolved).toBe(1);
  });

  it("reports a failure to the channel", async () => {
    const generate = async () => {
      throw new Error("boom");
    };
    const responder = createPersonaResponder({
      store: createMemoryStore(),
      generate,
      logEvent: () => {},
    });
    const message = makeMessage();
    await responder.reply(message, persona, ["hi"]);
    expect(message.sent).toEqual(["Sorry, something went wrong with the AI generation."]);
  });
});

describe("reply progress and delivery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const NO_PINGS = { parse: [], repliedUser: false };
  const ERROR_TEXT = "Sorry, something went wrong with the AI generation.";
  const THINKING = "-# 💭 Thinking...";
  const longText = `${"a".repeat(1500)}\n${"b".repeat(1500)}`;

  // Records everything the member would see, in order.
  function discord({ replyFails = false, editFails = false, sendFailsOn, replyDelayMs = 0 } = {}) {
    const ops = [];
    const options = [];
    const record = (op, payload) => {
      ops.push([op, payload.content]);
      options.push(payload);
    };
    const message = {
      guildId: "g1",
      channelId: "c1",
      author: { id: "u1", username: "someone" },
      reply: vi.fn(async (payload) => {
        if (replyDelayMs) await new Promise((r) => setTimeout(r, replyDelayMs));
        if (replyFails) throw new Error("Unknown message");
        record("reply", payload);
        return {
          edit: async (next) => {
            if (editFails) throw new Error("Unknown message");
            record("edit", next);
          },
        };
      }),
      channel: {
        send: async (payload) => {
          if (sendFailsOn?.(payload.content)) throw new Error("send failed");
          record("send", payload);
        },
      },
    };
    return { message, ops, options };
  }

  // A reply that stays in flight until the test finishes it.
  function start(message, args = ["hi"]) {
    const model = {};
    const generate = (request) =>
      new Promise((resolve, reject) => {
        model.request = request;
        model.answer = (text) => resolve({ text });
        model.fail = () => reject(new Error("boom"));
      });
    const responder = createPersonaResponder({
      store: createMemoryStore(),
      generate,
      logEvent: () => {},
    });
    const done = responder.reply(message, persona, args);
    return { model, done };
  }

  const wait = (ms) => vi.advanceTimersByTimeAsync(ms);

  it("posts a thinking status at once and edits it into the answer", async () => {
    const { message, ops, options } = discord();
    const { model, done } = start(message);
    await wait(0);
    expect(ops).toEqual([["reply", THINKING]]);
    model.answer(longText);
    await done;

    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", "a".repeat(1500)],
      ["send", "b".repeat(1500)],
    ]);
    expect(options[0]).toMatchObject({ failIfNotExists: false, allowedMentions: NO_PINGS });
    expect(options.every((o) => o.allowedMentions.repliedUser === false)).toBe(true);
    expect(options.every((o) => o.allowedMentions.parse.length === 0)).toBe(true);
  });

  it("sends to the channel when the reply fails", async () => {
    const { message, ops } = discord({ replyFails: true });
    const { model, done } = start(message);
    await wait(0);
    model.answer("yo");
    await done;
    expect(ops).toEqual([["send", "yo"]]);
  });

  it("does not post a status for reset", async () => {
    const { message, ops, options } = discord();
    const { done } = start(message, ["Reset"]);
    await done;
    expect(ops).toEqual([["send", "Chat history has been reset."]]);
    expect(options[0].allowedMentions).toEqual(NO_PINGS);
  });

  it.each([
    ["web_search", "-# 🔧 Searching the web...", "web search"],
    ["get_current_time", "-# 🔧 Checking the time...", "clock"],
    ["get_redeem_codes", "-# 🔧 Checking codes...", "redeem codes"],
    ["get_player_showcase", "-# 🔧 Looking up the player...", "player showcase"],
    ["something_else", "-# 🔧 Using a tool...", "unknown tool"],
  ])("shows %s while it runs and names it under the answer", async (tool, text, label) => {
    const { message, ops } = discord();
    const { model, done } = start(message);
    await wait(0);
    const toolDone = model.request.onToolStart(tool);
    await wait(0);
    toolDone(true);
    await wait(0);
    model.answer("yo");
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", text],
      ["edit", THINKING],
      ["edit", `yo\n-# 🔧 ${label} ✓`],
    ]);
  });

  it("keeps showing a Tool that is still running and marks a failed one", async () => {
    const { message, ops } = discord({ replyDelayMs: 1000 });
    const { model, done } = start(message);
    await wait(0);
    const searchDone = model.request.onToolStart("web_search");
    const playerDone = model.request.onToolStart("get_player_showcase");
    playerDone(false);
    searchDone(true);
    await wait(1000);
    model.answer("yo");
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", "-# 🔧 Searching the web..."],
      ["edit", "-# 🔧 Looking up the player..."],
      ["edit", "-# 🔧 Searching the web..."],
      ["edit", THINKING],
      ["edit", "yo\n-# 🔧 web search ✓ · player showcase ✗ failed"],
    ]);
  });

  it("drops status updates still queued when the answer is ready", async () => {
    const { message, ops } = discord({ replyDelayMs: 1000 });
    const { model, done } = start(message);
    await wait(0);
    model.request.onToolStart("web_search")(true);
    model.request.onToolStart("get_player_showcase")(true);
    model.answer("yo");
    await wait(1000);
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", "yo\n-# 🔧 web search ✓ · player showcase ✓"],
    ]);
  });

  it("sends the footer on its own when the answer leaves no room for it", async () => {
    const { message, ops } = discord();
    const { model, done } = start(message);
    await wait(0);
    model.request.onToolStart("web_search")(true);
    model.answer("a".repeat(2000));
    await done;
    expect(ops.slice(-2)).toEqual([
      ["edit", "a".repeat(2000)],
      ["send", "-# 🔧 web search ✓"],
    ]);
  });

  it("edits the status into the error text", async () => {
    const { message, ops } = discord();
    const { model, done } = start(message);
    await wait(0);
    model.fail();
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", ERROR_TEXT],
    ]);
  });

  it("sends to the channel when editing the status fails", async () => {
    const { message, ops } = discord({ editFails: true });
    const { model, done } = start(message);
    await wait(0);
    model.answer("yo");
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["send", "yo"],
    ]);
  });

  it("waits for a status still being sent before delivering the answer", async () => {
    const { message, ops } = discord({ replyDelayMs: 1000 });
    const { model, done } = start(message);
    await wait(0);
    model.answer("yo");
    await wait(1000);
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", "yo"],
    ]);
  });

  it("does not overwrite the delivered first part when a later part fails", async () => {
    const { message, ops } = discord({ sendFailsOn: (content) => content.startsWith("b") });
    const { model, done } = start(message);
    await wait(0);
    model.answer(longText);
    await done;
    expect(ops).toEqual([
      ["reply", THINKING],
      ["edit", "a".repeat(1500)],
      ["send", ERROR_TEXT],
    ]);
  });
});

describe("personas", () => {
  it("have unique triggers and personaIds", () => {
    expect(new Set(personas.map((p) => p.trigger)).size).toBe(personas.length);
    expect(new Set(personas.map((p) => p.personaId)).size).toBe(personas.length);
    expect(personas.every((p) => p.instruction && p.description)).toBe(true);
  });
});
