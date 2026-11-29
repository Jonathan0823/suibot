import { describe, expect, it, vi } from "vitest";
import { createTools } from "../ai/tools.js";
import { TOOL_STATUS, createProgress } from "./progress.js";

describe("progress", () => {
  it("has a status text for every Tool", () => {
    for (const { name } of createTools({})) expect(TOOL_STATUS[name]).toBeTruthy();
  });

  it("sends a fallback text when there are no parts", async () => {
    const edit = vi.fn(async () => {});
    const message = { reply: vi.fn(async () => ({ edit })), channel: { send: vi.fn() } };
    await createProgress(message).deliver([]);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0][0].content).toBeTruthy();
  });
});
