import { describe, expect, it, vi } from "vitest";
import { createContextBudget } from "./contextBudget.js";

const provider = (model) => ({ type: "openai-compatible", baseUrl: "https://x.test/v1", model });

function setup({ sizes, env = {}, providers = Object.keys(sizes) }) {
  const clock = { t: 0 };
  const lookup = vi.fn(async (_listing, model) => sizes[model] ?? null);
  const state = { providers: providers.map(provider) };
  const resolve = createContextBudget({
    loadConfig: async () => ({ providers: state.providers }),
    getApiKey: () => "k",
    catalog: { getContextTokens: lookup },
    env,
    now: () => clock.t,
    backoffMs: 1000,
  });
  return { resolve, lookup, sizes, state, clock };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

describe("context budget", () => {
  it("is 60% of the smallest enabled model", async () => {
    const { resolve } = setup({ sizes: { big: 100_000, small: 20_000 } });
    expect(await resolve()).toBe(12_000);
  });

  it("is capped at 32000, or at CONVERSATION_TOKEN_CEILING", async () => {
    expect(await setup({ sizes: { big: 1_000_000 } }).resolve()).toBe(32_000);
    const env = { CONVERSATION_TOKEN_CEILING: "50000" };
    expect(await setup({ sizes: { big: 1_000_000 }, env }).resolve()).toBe(50_000);
  });

  it("falls back when a size is unknown, unless a known model is smaller", async () => {
    expect(await setup({ sizes: { mystery: null } }).resolve()).toBe(8000);
    expect(await setup({ sizes: { big: 100_000, mystery: null } }).resolve()).toBe(8000);
    expect(await setup({ sizes: { small: 5000, mystery: null } }).resolve()).toBe(3000);
    const env = { CONVERSATION_TOKEN_BUDGET: "12000" };
    expect(await setup({ sizes: { mystery: null }, env }).resolve()).toBe(12_000);
  });

  it("follows the enabled providers, shrinking when a smaller model is enabled", async () => {
    const { resolve, state } = setup({ sizes: { big: 40_000, small: 10_000 }, providers: ["big"] });
    expect(await resolve()).toBe(24_000);
    state.providers.push(provider("small"));
    expect(await resolve()).toBe(6000);
  });

  it("never throws or returns 0", async () => {
    const broken = createContextBudget({
      loadConfig: async () => {
        throw new Error("db down");
      },
      env: {},
    });
    expect(await broken()).toBe(8000);
    expect(await setup({ sizes: {} }).resolve()).toBe(8000);
    expect(await setup({ sizes: { tiny: 1 } }).resolve()).toBe(1);
    const badKey = createContextBudget({
      loadConfig: async () => ({ providers: [provider("a")] }),
      getApiKey: () => {
        throw new Error("no key");
      },
      env: {},
    });
    expect(await badKey()).toBe(8000);
  });

  it("keeps the last known size when a later lookup fails, and stops waiting for it", async () => {
    const { resolve, lookup, sizes, clock } = setup({ sizes: { m: 40_000 } });
    expect(await resolve()).toBe(24_000);
    sizes.m = null;
    expect(await resolve()).toBe(24_000);

    lookup.mockImplementation(() => new Promise(() => {}));
    clock.t = 500;
    expect(await resolve()).toBe(24_000);
    expect(lookup).toHaveBeenCalledTimes(2); // backing off
    clock.t = 1000;
    expect(await resolve()).toBe(24_000); // refreshes in the background
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("picks up the size from a background refresh", async () => {
    const { resolve, sizes, clock } = setup({ sizes: { m: null } });
    expect(await resolve()).toBe(8000);
    sizes.m = 10_000;
    clock.t = 1000;
    expect(await resolve()).toBe(8000);
    await settle();
    expect(await resolve()).toBe(6000);
  });
});

describe("context budget lookup recovery", () => {
  it("retries after the API key lookup throws once", async () => {
    const clock = { t: 0 };
    let broken = true;
    const resolve = createContextBudget({
      loadConfig: async () => ({ providers: [provider("m")] }),
      getApiKey: () => {
        if (broken) throw new Error("no key");
        return "k";
      },
      catalog: { getContextTokens: async () => 20_000 },
      env: {},
      now: () => clock.t,
      backoffMs: 1000,
    });
    expect(await resolve()).toBe(8000);
    broken = false;
    clock.t = 2000;
    await resolve();
    await settle();
    expect(await resolve()).toBe(12_000);
  });
});
