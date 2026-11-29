import { describe, expect, it, vi } from "vitest";
import { createConversation } from "../conversation/conversation.js";
import { createMemoryStore } from "../conversation/memoryStore.js";
import { createToolLoop } from "./toolLoop.js";

const echoTool = {
  name: "echo",
  description: "Echo",
  parameters: { type: "object", properties: { text: { type: "string" } } },
  run: async ({ text }) => `echoed ${text}`,
};

function scripted(...replies) {
  const calls = [];
  const generate = vi.fn(async (request) => {
    calls.push(structuredClone(request));
    return replies[calls.length - 1];
  });
  return { generate, calls };
}

const call = (id) => ({
  text: "",
  toolCalls: [{ id, name: "echo", args: { text: id } }],
});

describe("tool loop", () => {
  it("runs a call, feeds the result back and returns the final reply", async () => {
    const { generate, calls } = scripted(call("a"), {
      text: "done",
      usage: null,
    });
    const loop = createToolLoop({ generate, tools: [echoTool] });

    const result = await loop({
      systemInstruction: "s",
      turns: [{ role: "user", text: "hi" }],
    });

    expect(result.text).toBe("done");
    expect(calls[0].toolDefs.map((tool) => tool.name)).toEqual(["echo"]);
    expect(calls[0].toolDefs[0]).not.toHaveProperty("run");
    expect(calls[1].toolRounds).toEqual([
      {
        calls: [{ id: "a", name: "echo", args: { text: "a" } }],
        results: [{ id: "a", name: "echo", output: "echoed a" }],
      },
    ]);
  });

  it("returns the first call's usage so Tool transcripts do not inflate calibration", async () => {
    const first = { promptTokens: 100, outputTokens: 5 };
    const last = { promptTokens: 900, outputTokens: 7 };
    const { generate } = scripted({ ...call("a"), usage: first }, { text: "done", usage: last });
    const loop = createToolLoop({ generate, tools: [echoTool] });

    const result = await loop({ turns: [{ role: "user", text: "hi" }] });

    expect(result).toEqual({ text: "done", usage: first });
  });

  it("returns the first call's usage after the capped last call too", async () => {
    const usage = (promptTokens) => ({ promptTokens, outputTokens: 1 });
    const { generate } = scripted(
      { ...call("1"), usage: usage(10) },
      { ...call("2"), usage: usage(20) },
      { ...call("3"), usage: usage(30) },
      { ...call("4"), usage: usage(40) },
      { text: "final", usage: usage(50) },
    );
    const loop = createToolLoop({ generate, tools: [echoTool] });

    const result = await loop({ turns: [{ role: "user", text: "hi" }] });

    expect(result.usage).toEqual(usage(10));
  });

  it("stops after 4 Tool rounds and makes a last call with tools off", async () => {
    const { generate, calls } = scripted(call("1"), call("2"), call("3"), call("4"), {
      text: "final",
    });
    const loop = createToolLoop({ generate, tools: [echoTool] });

    const result = await loop({ turns: [{ role: "user", text: "hi" }] });

    expect(result.text).toBe("final");
    expect(calls).toHaveLength(5);
    expect(calls[3].toolDefs).toBeDefined();
    expect(calls[4].toolDefs).toBeUndefined();
    expect(calls[4].googleSearch).toBe(false);
    expect(calls[4].toolRounds).toHaveLength(4);
  });

  it("returns an error result to the model when a Tool throws", async () => {
    const failing = {
      ...echoTool,
      run: async () => {
        throw new Error("boom secret");
      },
    };
    const { generate, calls } = scripted(call("a"), { text: "sorry" });
    const logEvent = vi.fn();
    const loop = createToolLoop({ generate, tools: [failing], logEvent });

    await loop({ requestId: "r1", turns: [{ role: "user", text: "hi" }] });

    expect(calls[1].toolRounds[0].results[0].output).toMatch(/^Tool error/);
    expect(calls[1].toolRounds[0].results[0].output).toContain("do not guess");
    expect(logEvent).toHaveBeenCalledWith("ai_tool_use", {
      requestId: "r1",
      tool: "echo",
      durationMs: expect.any(Number),
      ok: false,
      errorMessage: "boom secret",
      errorType: "Error",
    });
  });

  it("logs the message, name and HTTP status of a failing Tool", async () => {
    const failing = {
      ...echoTool,
      run: async () => {
        throw Object.assign(new Error("Request to enka.network failed"), {
          name: "UserNotFoundError",
          statusCode: 404,
        });
      },
    };
    const { generate } = scripted(call("a"), { text: "sorry" });
    const logEvent = vi.fn();
    const loop = createToolLoop({ generate, tools: [failing], logEvent });

    await loop({ requestId: "r1", turns: [{ role: "user", text: "hi" }] });

    expect(logEvent).toHaveBeenCalledWith("ai_tool_use", {
      requestId: "r1",
      tool: "echo",
      durationMs: expect.any(Number),
      ok: false,
      errorMessage: "Request to enka.network failed",
      errorType: "UserNotFoundError",
      statusCode: 404,
    });
  });

  it("does not run a Tool whose arguments were malformed and reports an error result", async () => {
    const run = vi.fn();
    const { generate, calls } = scripted(
      { text: "", toolCalls: [{ id: "x", name: "echo", args: {}, invalidArgs: true }] },
      { text: "done" },
    );
    const loop = createToolLoop({ generate, tools: [{ ...echoTool, run }] });
    await loop({ turns: [{ role: "user", text: "hi" }] });
    expect(run).not.toHaveBeenCalled();
    expect(calls[1].toolRounds[0].results).toEqual([
      {
        id: "x",
        name: "echo",
        output:
          "Tool error: echo received invalid arguments. Tell the member you couldn't check right now; do not guess.",
      },
    ]);
  });

  it("reports an unknown Tool as an error result", async () => {
    const { generate, calls } = scripted(
      { text: "", toolCalls: [{ id: "x", name: "nope", args: {} }] },
      { text: "ok" },
    );
    const loop = createToolLoop({ generate, tools: [echoTool] });
    await loop({ turns: [{ role: "user", text: "hi" }] });
    expect(calls[1].toolRounds[0].results[0].output).toMatch(/^Tool error/);
  });

  it("does not offer Tools to requests that turn googleSearch off", async () => {
    const { generate, calls } = scripted({ text: "summary" });
    const loop = createToolLoop({ generate, tools: [echoTool] });
    await loop({
      googleSearch: false,
      turns: [{ role: "user", text: "fold" }],
    });
    expect(calls[0].toolDefs).toBeUndefined();
  });

  it("keeps only the member Turn and the reply Turn in the Conversation", async () => {
    const { generate } = scripted(call("a"), call("b"), {
      text: "final reply",
    });
    const loop = createToolLoop({ generate, tools: [echoTool] });
    const store = createMemoryStore();
    const conversation = createConversation({ store, generate: loop });
    const scope = {
      guildId: "g",
      channelId: "c",
      userId: "u",
      commandName: "suisei",
    };

    await conversation.respond({
      scope,
      speaker: "Alice",
      text: "hello",
      persona: "p",
      context: {},
    });

    const [key] = await store.keys();
    expect((await store.get(key)).recent).toEqual([
      { role: "user", text: "from Alice: hello" },
      { role: "model", text: "final reply" },
    ]);
  });
});

describe("tool loop progress hook", () => {
  const turns = [{ role: "user", text: "hi" }];

  it("tells onToolStart the Tool name and calls done() when the Tool ends", async () => {
    const events = [];
    const tool = { ...echoTool, run: async () => void events.push("run") };
    const replies = [call("a"), { text: "done" }];
    const loop = createToolLoop({ generate: async () => replies.shift(), tools: [tool] });

    await loop({
      turns,
      onToolStart: (name) => {
        events.push(`start ${name}`);
        return (ok) => events.push(`done ${ok}`);
      },
    });

    expect(events).toEqual(["start echo", "run", "done true"]);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("ui");
      },
    ],
    ["rejects", async () => Promise.reject(new Error("ui"))],
    [
      "returns a throwing done()",
      () => () => {
        throw new Error("ui");
      },
    ],
    ["returns a rejecting done()", () => async () => Promise.reject(new Error("ui"))],
  ])("keeps the Tool result when onToolStart %s", async (_, onToolStart) => {
    const requests = [];
    const replies = [call("a"), { text: "done" }];
    const generate = async (request) => {
      requests.push(request);
      return replies.shift();
    };
    const loop = createToolLoop({ generate, tools: [echoTool] });

    await loop({ turns, onToolStart });

    expect(requests[1].toolRounds[0].results[0].output).toBe("echoed a");
  });
});

describe("tool loop forced Tool", () => {
  const turns = [{ role: "user", text: "hi" }];
  const forced = { ...echoTool, requiredFor: () => true };

  it("forces the required Tool on the first call only", async () => {
    const requests = [];
    const replies = [call("a"), { text: "done" }];
    const generate = async (request) => {
      requests.push(request);
      return replies.shift();
    };
    await createToolLoop({ generate, tools: [forced] })({ turns });
    expect(requests.map((request) => request.toolChoice)).toEqual(["echo", undefined]);
    expect(requests[0].toolDefs[0]).not.toHaveProperty("requiredFor");
  });

  it("logs when the model answers without the required Tool", async () => {
    const logEvent = vi.fn();
    const generate = async () => ({ text: "made up" });
    await createToolLoop({ generate, tools: [forced], logEvent })({ turns, requestId: "r1" });
    expect(logEvent).toHaveBeenCalledWith("ai_tool_skipped", { requestId: "r1", tool: "echo" });
  });
});
