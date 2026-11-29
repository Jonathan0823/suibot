import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCredentialCache, getProviderApiKey } from "./config.js";
import { encryptApiKey } from "./crypto.js";
import {
  AiGenerationError,
  createAiProviderService,
  generateWithGemini,
  generateWithOpenAiCompatible,
} from "./providers.js";

const encryptionKey = Buffer.alloc(32, 9).toString("base64");

function openAiProvider(name, priority = 1) {
  const encrypted = encryptApiKey(`${name}-key`, encryptionKey);
  return {
    id: name,
    name,
    type: "openai-compatible",
    model: `${name}-model`,
    baseUrl: "https://example.test/v1",
    apiKeyCiphertext: encrypted.ciphertext,
    apiKeyIv: encrypted.iv,
    apiKeyAuthTag: encrypted.authTag,
    enabled: true,
    priority,
    createdAt: new Date(priority),
    updatedAt: new Date(priority),
  };
}

function dbFor(providers, settings = null) {
  return {
    aiProvider: {
      findMany: vi.fn().mockResolvedValue(providers),
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    aiSettings: {
      findUnique: vi.fn().mockResolvedValue(settings),
    },
  };
}

afterEach(() => {
  clearCredentialCache();
  vi.restoreAllMocks();
  delete process.env.API_KEY;
});

describe("OpenAI-compatible provider", () => {
  it("sends system and user messages and returns response text", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "hello" } }] }),
    });

    const text = await generateWithOpenAiCompatible(openAiProvider("test"), {
      systemInstruction: "Be helpful",
      turns: [
        { role: "user", text: "from Alice: hi" },
        { role: "model", text: "hello there" },
        { role: "user", text: "from Alice: again" },
      ],
      apiKey: "secret",
      fetchImpl,
    });

    expect(text).toEqual({ text: "hello", usage: null });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.test/v1/chat/completions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer secret" }),
      }),
    );
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).messages).toEqual([
      { role: "system", content: "Be helpful" },
      { role: "user", content: "from Alice: hi" },
      { role: "assistant", content: "hello there" },
      { role: "user", content: "from Alice: again" },
    ]);
  });

  it("returns token usage when reported and null when zero or missing", async () => {
    const run = (usage) =>
      generateWithOpenAiCompatible(openAiProvider("test"), {
        systemInstruction: "s",
        turns: [{ role: "user", text: "hi" }],
        apiKey: "secret",
        fetchImpl: vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ choices: [{ message: { content: "hello" } }], usage }),
        }),
      });
    expect((await run({ prompt_tokens: 12, completion_tokens: 3 })).usage).toEqual({
      promptTokens: 12,
      outputTokens: 3,
    });
    expect((await run({ prompt_tokens: 0, completion_tokens: 0 })).usage).toBeNull();
    expect((await run(undefined)).usage).toBeNull();
  });

  it("supports text parts in a compatible response", async () => {
    const text = await generateWithOpenAiCompatible(openAiProvider("test"), {
      systemInstruction: "Be helpful",
      turns: [{ role: "user", text: "hi" }],
      apiKey: "secret",
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: [null, { type: "image" }, { type: "text", text: "hello" }],
              },
            },
          ],
        }),
      }),
    });

    expect(text.text).toBe("hello");
  });
});

describe("AI provider service", () => {
  it("falls back to the next provider on a rate limit", async () => {
    const providers = [openAiProvider("first"), openAiProvider("second", 2)];
    const db = dbFor(providers);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ choices: [{ message: { content: "fallback" } }] }),
      });

    const service = createAiProviderService({ db, encryptionKey, fetchImpl });
    const text = await service.generate({
      requestId: "request-1",
      commandName: "test",
      systemInstruction: "system",
      turns: [{ role: "user", text: "question" }],
    });

    expect(text.text).toBe("fallback");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("stops on a non-fallback client error", async () => {
    const providers = [openAiProvider("first"), openAiProvider("second", 2)];
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    const service = createAiProviderService({
      db: dbFor(providers),
      encryptionKey,
      fetchImpl,
    });

    await expect(
      service.generate({ turns: [{ role: "user", text: "question" }] }),
    ).rejects.toBeInstanceOf(AiGenerationError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([404, 410])(
    "falls back to the next provider when the model is gone (%i)",
    async (status) => {
      const providers = [openAiProvider("first"), openAiProvider("second", 2)];
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ choices: [{ message: { content: "fallback" } }] }),
        });

      const service = createAiProviderService({ db: dbFor(providers), encryptionKey, fetchImpl });
      await expect(
        service.generate({ turns: [{ role: "user", text: "question" }] }),
      ).resolves.toMatchObject({ text: "fallback" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );

  it("does not fall back on a 400 bad request", async () => {
    const providers = [openAiProvider("first"), openAiProvider("second", 2)];
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    const service = createAiProviderService({ db: dbFor(providers), encryptionKey, fetchImpl });

    await expect(
      service.generate({ turns: [{ role: "user", text: "question" }] }),
    ).rejects.toBeInstanceOf(AiGenerationError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("falls back to the next provider when Gemini reports a 404", async () => {
    process.env.API_KEY = "gemini-key";
    const gemini = {
      id: "gemini",
      name: "gemini",
      type: "gemini",
      model: "gemini-x",
      enabled: true,
      priority: 1,
      createdAt: new Date(1),
      updatedAt: new Date(1),
    };
    const db = dbFor([gemini, openAiProvider("second", 2)]);
    db.aiProvider.upsert.mockResolvedValue({});
    const generateContent = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("nf"), { status: 404 }));
    const geminiClientFactory = vi.fn().mockReturnValue({ models: { generateContent } });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "fallback" } }] }),
    });

    const service = createAiProviderService({
      db,
      encryptionKey,
      fetchImpl,
      geminiClientFactory,
    });
    await expect(
      service.generate({ turns: [{ role: "user", text: "question" }] }),
    ).resolves.toMatchObject({ text: "fallback" });
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses Gemini's native adapter and search tool", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "gemini reply" });
    const geminiClientFactory = vi.fn().mockReturnValue({
      models: { generateContent },
    });

    const text = await generateWithGemini(
      { type: "gemini", model: "gemini-model" },
      {
        systemInstruction: "system",
        turns: [
          { role: "user", text: "q1" },
          { role: "user", text: "q2" },
          { role: "model", text: "a1" },
          { role: "user", text: "q3" },
        ],
        apiKey: "gemini-key",
        geminiClientFactory,
      },
    );

    expect(text).toEqual({ text: "gemini reply", usage: null });
    expect(generateContent).toHaveBeenCalledWith({
      model: "gemini-model",
      contents: [
        { role: "user", parts: [{ text: "q1\n\nq2" }] },
        { role: "model", parts: [{ text: "a1" }] },
        { role: "user", parts: [{ text: "q3" }] },
      ],
      config: {
        systemInstruction: "system",
        tools: [{ googleSearch: {} }],
      },
    });
  });

  it("removes the googleSearch tool when turned off", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "ok" });
    await generateWithGemini(
      { type: "gemini", model: "gemini-model" },
      {
        systemInstruction: "system",
        turns: [{ role: "user", text: "q" }],
        googleSearch: false,
        apiKey: "k",
        geminiClientFactory: () => ({ models: { generateContent } }),
      },
    );
    expect(generateContent.mock.calls[0][0].config).toEqual({ systemInstruction: "system" });
  });

  it("reads Gemini usageMetadata and maps zero or missing to null", async () => {
    const run = (usageMetadata) =>
      generateWithGemini(
        { type: "gemini", model: "m" },
        {
          systemInstruction: "s",
          turns: [{ role: "user", text: "q" }],
          apiKey: "k",
          geminiClientFactory: () => ({
            models: { generateContent: vi.fn().mockResolvedValue({ text: "ok", usageMetadata }) },
          }),
        },
      );
    expect((await run({ promptTokenCount: 20, candidatesTokenCount: 5 })).usage).toEqual({
      promptTokens: 20,
      outputTokens: 5,
    });
    expect((await run({ promptTokenCount: 0, candidatesTokenCount: 0 })).usage).toBeNull();
    expect((await run(undefined)).usage).toBeNull();
  });

  it("rejects a Gemini Turn list that does not start with a user Turn", async () => {
    await expect(
      generateWithGemini(
        { type: "gemini", model: "m" },
        {
          systemInstruction: "s",
          turns: [{ role: "model", text: "hi" }],
          apiKey: "k",
          geminiClientFactory: () => ({ models: { generateContent: vi.fn() } }),
        },
      ),
    ).rejects.toMatchObject({ errorType: "configuration" });
  });
});

describe("Tool calls through the provider adapters", () => {
  const toolDefs = [
    {
      name: "get_current_time",
      description: "Current time",
      parameters: { type: "object", properties: {} },
    },
  ];
  const rounds = [
    {
      calls: [{ id: "c1", name: "get_current_time", args: {} }],
      results: [{ id: "c1", name: "get_current_time", output: "12:00" }],
    },
  ];

  it("sends Gemini functionDeclarations without googleSearch and reads functionCall parts", async () => {
    const generateContent = vi.fn().mockResolvedValue({
      candidates: [
        {
          content: {
            parts: [{ functionCall: { name: "get_current_time", args: {} } }],
          },
        },
      ],
    });
    const result = await generateWithGemini(
      { type: "gemini", model: "m" },
      {
        systemInstruction: "s",
        turns: [{ role: "user", text: "what time is it" }],
        toolDefs,
        apiKey: "k",
        geminiClientFactory: () => ({ models: { generateContent } }),
      },
    );

    expect(result.toolCalls).toEqual([
      expect.objectContaining({ name: "get_current_time", args: {} }),
    ]);
    const config = generateContent.mock.calls[0][0].config;
    expect(config.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "get_current_time",
            description: "Current time",
            parametersJsonSchema: { type: "object", properties: {} },
          },
        ],
      },
    ]);
    expect(JSON.stringify(config)).not.toContain("googleSearch");
  });

  it("marks a Gemini functionCall without a thoughtSignature with the skip sentinel", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "It is noon" });
    await generateWithGemini(
      { type: "gemini", model: "m" },
      {
        systemInstruction: "s",
        turns: [{ role: "user", text: "what time is it" }],
        toolDefs,
        toolRounds: rounds,
        apiKey: "k",
        geminiClientFactory: () => ({ models: { generateContent } }),
      },
    );
    expect(generateContent.mock.calls[0][0].contents[1].parts).toEqual([
      {
        functionCall: { name: "get_current_time", args: {} },
        thoughtSignature: "skip_thought_signature_validator",
      },
    ]);
  });

  it("keeps a real Gemini thoughtSignature on a replayed functionCall", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "It is noon" });
    const signedRounds = [
      {
        calls: [{ id: "c1", name: "get_current_time", args: {}, thoughtSignature: "real-sig" }],
        results: [{ id: "c1", name: "get_current_time", output: "12:00" }],
      },
    ];
    await generateWithGemini(
      { type: "gemini", model: "m" },
      {
        systemInstruction: "s",
        turns: [{ role: "user", text: "what time is it" }],
        toolDefs,
        toolRounds: signedRounds,
        apiKey: "k",
        geminiClientFactory: () => ({ models: { generateContent } }),
      },
    );
    expect(generateContent.mock.calls[0][0].contents[1].parts).toEqual([
      { functionCall: { name: "get_current_time", args: {} }, thoughtSignature: "real-sig" },
    ]);
  });

  it("answers Gemini function calls with functionResponse parts", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "It is noon" });
    await generateWithGemini(
      { type: "gemini", model: "m" },
      {
        systemInstruction: "s",
        turns: [{ role: "user", text: "what time is it" }],
        toolDefs,
        toolRounds: rounds,
        apiKey: "k",
        geminiClientFactory: () => ({ models: { generateContent } }),
      },
    );
    expect(generateContent.mock.calls[0][0].contents.slice(1)).toEqual([
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "get_current_time", args: {} },
            thoughtSignature: "skip_thought_signature_validator",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: { name: "get_current_time", response: { output: "12:00" } },
          },
        ],
      },
    ]);
  });

  it("sends OpenAI-compatible tools and reads tool_calls", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "get_current_time", arguments: "{}" },
                },
              ],
            },
          },
        ],
      }),
    });
    const result = await generateWithOpenAiCompatible(openAiProvider("t"), {
      systemInstruction: "s",
      turns: [{ role: "user", text: "time?" }],
      toolDefs,
      apiKey: "k",
      fetchImpl,
    });
    expect(result.toolCalls).toEqual([{ id: "c1", name: "get_current_time", args: {} }]);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).tools).toEqual([
      {
        type: "function",
        function: {
          name: "get_current_time",
          description: "Current time",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
  });

  it("flags malformed OpenAI-compatible tool arguments instead of passing {} silently", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { id: "c1", function: { name: "get_current_time", arguments: "{oops" } },
                { id: "c2", function: { name: "get_current_time", arguments: "" } },
              ],
            },
          },
        ],
      }),
    });
    const result = await generateWithOpenAiCompatible(openAiProvider("t"), {
      systemInstruction: "s",
      turns: [{ role: "user", text: "time?" }],
      toolDefs,
      apiKey: "k",
      fetchImpl,
    });
    expect(result.toolCalls).toEqual([
      { id: "c1", name: "get_current_time", args: {}, invalidArgs: true },
      { id: "c2", name: "get_current_time", args: {} },
    ]);
  });

  it("answers OpenAI-compatible tool calls with role tool messages", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "It is noon" } }] }),
    });
    await generateWithOpenAiCompatible(openAiProvider("t"), {
      systemInstruction: "s",
      turns: [{ role: "user", text: "time?" }],
      toolDefs,
      toolRounds: rounds,
      apiKey: "k",
      fetchImpl,
    });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).messages.slice(2)).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "get_current_time", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "12:00" },
    ]);
  });

  it("returns Gemini grounding source URLs", async () => {
    const result = await generateWithGemini(
      { type: "gemini", model: "m" },
      {
        systemInstruction: "s",
        turns: [{ role: "user", text: "q" }],
        apiKey: "k",
        geminiClientFactory: () => ({
          models: {
            generateContent: vi.fn().mockResolvedValue({
              text: "answer",
              candidates: [
                {
                  groundingMetadata: {
                    groundingChunks: [
                      { web: { uri: "https://a.test" } },
                      { web: { uri: "https://b.test" } },
                    ],
                  },
                },
              ],
            }),
          },
        }),
      },
    );
    expect(result.sources).toEqual(["https://a.test", "https://b.test"]);
  });
});

describe("web search", () => {
  it("queries the first Gemini provider with only googleSearch on", async () => {
    process.env.API_KEY = "gemini-key";
    const generateContent = vi.fn().mockResolvedValue({ text: "answer" });
    const gemini = { id: "g", name: "gemini", type: "gemini", model: "gm", enabled: true };
    const db = dbFor([openAiProvider("a"), gemini]);
    db.aiProvider.upsert.mockResolvedValue({});
    const service = createAiProviderService({
      db,
      encryptionKey,
      geminiClientFactory: () => ({ models: { generateContent } }),
    });

    const result = await service.search("news");

    expect(result.text).toBe("answer");
    expect(generateContent.mock.calls[0][0].config.tools).toEqual([{ googleSearch: {} }]);
  });

  it("fails when no Gemini provider is configured", async () => {
    const service = createAiProviderService({ db: dbFor([openAiProvider("a")]), encryptionKey });
    await expect(service.search("news")).rejects.toMatchObject({ errorType: "configuration" });
  });
});

describe("provider credential cache", () => {
  it("invalidates cached credentials when updatedAt changes", () => {
    const first = encryptApiKey("first-key", encryptionKey);
    const second = encryptApiKey("second-key", encryptionKey);
    const provider = {
      id: "provider-1",
      type: "openai-compatible",
      apiKeyCiphertext: first.ciphertext,
      apiKeyIv: first.iv,
      apiKeyAuthTag: first.authTag,
      updatedAt: new Date(1),
    };

    expect(getProviderApiKey(provider, encryptionKey)).toBe("first-key");
    provider.apiKeyCiphertext = second.ciphertext;
    provider.apiKeyIv = second.iv;
    provider.apiKeyAuthTag = second.authTag;
    expect(getProviderApiKey(provider, encryptionKey)).toBe("first-key");
    provider.updatedAt = new Date(2);
    expect(getProviderApiKey(provider, encryptionKey)).toBe("second-key");
  });
});

describe("AI failure alerts", () => {
  const cooldownMs = 5 * 60 * 1000;
  const request = {
    requestId: "request-1",
    commandName: "yukinon",
    systemInstruction: "system",
    turns: [{ role: "user", text: "secret question" }],
  };

  function serviceFor(
    providers,
    {
      settings = { operationsChannelId: "ops-1" },
      fetchImpl,
      alert = vi.fn(),
      logEvent,
      clock,
    } = {},
  ) {
    const service = createAiProviderService({
      db: dbFor(providers, settings),
      encryptionKey,
      fetchImpl,
      alert,
      logEvent,
      clock,
    });
    return { service, alert };
  }

  function timeSource() {
    const state = { now: 0 };
    return { state, clock: () => state.now };
  }

  it("alerts once when every provider fails, with sanitised text", async () => {
    const providers = [openAiProvider("first"), openAiProvider("second", 2)];
    const rawBody = "RAW_UPSTREAM_BODY_7f3a";
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => rawBody })
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => rawBody });
    const { service, alert } = serviceFor(providers, { fetchImpl });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(1);
    const [channelId, text] = alert.mock.calls[0];
    expect(channelId).toBe("ops-1");
    expect(text).toContain("yukinon");
    expect(text).toContain("request-1");
    expect(text).toContain("first (first-model) status 429");
    expect(text).toContain("second (second-model) status 500");
    expect(text).not.toContain(rawBody);
    expect(text).not.toContain("secret question");
    expect(text).not.toContain("first-key");
    expect(text).not.toContain("second-key");
  });

  it("does not alert again inside the cooldown", async () => {
    const { state, clock } = timeSource();
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const { service, alert } = serviceFor([openAiProvider("first")], { fetchImpl, clock });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);
    state.now = cooldownMs - 1;
    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("alerts again once the cooldown has passed", async () => {
    const { state, clock } = timeSource();
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const { service, alert } = serviceFor([openAiProvider("first")], { fetchImpl, clock });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);
    state.now = cooldownMs;
    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(2);
  });

  it("does not alert when no operations channel is configured", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const { service, alert } = serviceFor([openAiProvider("first")], {
      settings: null,
      fetchImpl,
    });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).not.toHaveBeenCalled();
  });

  it("keeps the generation error when the alert throws", async () => {
    const logEvent = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const alert = vi.fn().mockRejectedValue(new Error("discord down"));
    const { service } = serviceFor([openAiProvider("first")], { fetchImpl, alert, logEvent });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    await vi.waitFor(() =>
      expect(logEvent).toHaveBeenCalledWith(
        "ai_alert_failed",
        expect.objectContaining({ requestId: "request-1" }),
      ),
    );
  });

  it("rejects with the generation error without waiting for a pending alert", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const alert = vi.fn(() => new Promise(() => {}));
    const { service } = serviceFor([openAiProvider("first")], { fetchImpl, alert });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("starts the cooldown even when sending the alert fails", async () => {
    const { state, clock } = timeSource();
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const alert = vi.fn().mockRejectedValue(new Error("discord down"));
    const { service } = serviceFor([openAiProvider("first")], { fetchImpl, alert, clock });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);
    state.now = 1000;
    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("does not alert when a fallback provider succeeds", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ choices: [{ message: { content: "fallback" } }] }),
      });
    const { service, alert } = serviceFor([openAiProvider("first"), openAiProvider("second", 2)], {
      fetchImpl,
    });

    await expect(service.generate(request)).resolves.toMatchObject({ text: "fallback" });

    expect(alert).not.toHaveBeenCalled();
  });

  it("alerts when a non-fallback error stops the loop early", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    const { service, alert } = serviceFor([openAiProvider("first"), openAiProvider("second", 2)], {
      fetchImpl,
    });

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(1);
    const [, text] = alert.mock.calls[0];
    expect(text).toContain("first (first-model)");
    expect(text).not.toContain("second-model");
  });

  it("says none configured when no providers are configured", async () => {
    const { service, alert } = serviceFor([]);

    await expect(service.generate(request)).rejects.toBeInstanceOf(AiGenerationError);

    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toContain("none configured");
  });
});

describe("forced Tool", () => {
  const toolDefs = [{ name: "look", description: "d", parameters: { type: "object" } }];
  const request = {
    systemInstruction: "s",
    turns: [{ role: "user", text: "hi" }],
    toolDefs,
    toolChoice: "look",
    apiKey: "k",
  };
  const ok = { ok: true, json: async () => ({ choices: [{ message: { content: "hello" } }] }) };

  it("sends tool_choice, and retries without it when the model rejects it", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValue(ok);
    const result = await generateWithOpenAiCompatible(openAiProvider("test"), {
      ...request,
      fetchImpl,
    });
    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(result.text).toBe("hello");
    expect(bodies[0].tool_choice).toEqual({ type: "function", function: { name: "look" } });
    expect(bodies[1]).not.toHaveProperty("tool_choice");
    expect(bodies[1].tools).toHaveLength(1);
  });

  it("restricts Gemini to calling that Tool", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "hello" });
    await generateWithGemini(
      { model: "m" },
      { ...request, geminiClientFactory: () => ({ models: { generateContent } }) },
    );
    expect(generateContent.mock.calls[0][0].config.toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["look"] },
    });
  });
});

describe("thinking level", () => {
  const base = { systemInstruction: "s", turns: [{ role: "user", text: "hi" }], apiKey: "k" };
  const ok = (message = { content: "hello" }) => ({
    ok: true,
    json: async () => ({ choices: [{ message }] }),
  });
  const bodiesOf = (fetchImpl) => fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body));
  const openRouter = {
    ...openAiProvider("test"),
    baseUrl: "https://openrouter.ai/api/v1",
    thinking: "medium",
  };

  it.each([
    ["OpenRouter", openRouter, { reasoning: { effort: "medium" } }],
    ["others", { ...openAiProvider("test"), thinking: "high" }, { reasoning_effort: "high" }],
  ])("sends it in the endpoint's own shape: %s", async (_, provider, expected) => {
    const fetchImpl = vi.fn().mockResolvedValue(ok());
    await generateWithOpenAiCompatible(provider, { ...base, fetchImpl });
    expect(bodiesOf(fetchImpl)[0]).toMatchObject(expected);
  });

  it("sends nothing for default", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok());
    const provider = { ...openAiProvider("test"), thinking: "default" };
    await generateWithOpenAiCompatible(provider, { ...base, fetchImpl });
    expect(bodiesOf(fetchImpl)[0]).not.toHaveProperty("reasoning_effort");
  });

  it("drops thinking before the forced Tool, and says so", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValue(ok());
    const result = await generateWithOpenAiCompatible(openRouter, {
      ...base,
      toolChoice: "look",
      fetchImpl,
    });
    const [, retry] = bodiesOf(fetchImpl);
    expect(retry).not.toHaveProperty("reasoning");
    expect(retry.tool_choice).toBeDefined();
    expect(result.thinkingRejected).toBe(true);
  });

  it("returns OpenRouter reasoning details with the Tool results", async () => {
    const details = [{ type: "reasoning.encrypted", data: "x" }];
    const withCall = ok({
      content: null,
      reasoning_details: details,
      tool_calls: [{ id: "a", function: { name: "look", arguments: "{}" } }],
    });
    const fetchImpl = vi.fn().mockResolvedValueOnce(withCall).mockResolvedValue(ok());
    const first = await generateWithOpenAiCompatible(openRouter, { ...base, fetchImpl });
    const toolRounds = [
      { calls: first.toolCalls, results: [{ id: "a", name: "look", output: "o" }] },
    ];
    await generateWithOpenAiCompatible(openRouter, { ...base, toolRounds, fetchImpl });
    expect(bodiesOf(fetchImpl)[1].messages.at(-2).reasoning_details).toEqual(details);
  });

  const gemini = (model, generateContent) =>
    generateWithGemini(
      { model, thinking: "medium" },
      { ...base, geminiClientFactory: () => ({ models: { generateContent } }) },
    );

  it.each([
    ["gemini-2.5-flash", { thinkingBudget: 8192 }],
    ["gemini-3-flash-preview", { thinkingLevel: "MEDIUM" }],
  ])("configures Gemini model %s", async (model, expected) => {
    const generateContent = vi.fn().mockResolvedValue({ text: "hello" });
    await gemini(model, generateContent);
    expect(generateContent.mock.calls[0][0].config.thinkingConfig).toEqual(expected);
  });

  it("asks Gemini again without thinking when it is rejected", async () => {
    const generateContent = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("bad"), { status: 400 }))
      .mockResolvedValue({ text: "hello" });
    const result = await gemini("gemini-x", generateContent);
    expect(generateContent.mock.calls[1][0].config).not.toHaveProperty("thinkingConfig");
    expect(result).toMatchObject({ text: "hello", thinkingRejected: true });
  });
});
