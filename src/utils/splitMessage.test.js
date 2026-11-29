import { describe, expect, it } from "vitest";
import splitMessage from "./splitMessage.js";

const fenceCount = (text) => text.split("\n").filter((l) => l.startsWith("```")).length;

describe("splitMessage", () => {
  it("returns short messages unchanged", () => {
    expect(splitMessage("hello", 10)).toEqual(["hello"]);
  });

  it("splits on line boundaries and keeps every part within maxLength", () => {
    const text = ["alpha", "bravo", "charlie", "delta", "echo"].join("\n");
    const parts = splitMessage(text, 12);
    expect(parts).toEqual(["alpha\nbravo", "charlie", "delta\necho"]);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(12);
  });

  it("breaks a single line longer than maxLength at whitespace when possible", () => {
    const parts = splitMessage("one two three four five six", 12);
    expect(parts.every((p) => p.length > 0 && p.length <= 12)).toBe(true);
    expect(parts.join(" ")).toBe("one two three four five six");
    expect(parts[0]).toBe("one two");
    expect(parts[1]).toBe("three four");
  });

  it("hard cuts a single line with no whitespace", () => {
    const parts = splitMessage("x".repeat(25), 12);
    expect(parts).toEqual(["x".repeat(12), "x".repeat(12), "x"]);
  });

  it("splits a code block longer than maxLength, closing and reopening the fence", () => {
    const body = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    const text = `intro\n\`\`\`js\n${body}\n\`\`\`\noutro`;
    const parts = splitMessage(text, 40);
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) {
      expect(p.length).toBeGreaterThan(0);
      expect(p.length).toBeLessThanOrEqual(40);
      expect(fenceCount(p) % 2).toBe(0);
    }
    const reopened = parts.slice(1).filter((p) => p.startsWith("```js"));
    expect(reopened.length).toBeGreaterThan(0);
    const code = parts
      .map((p) =>
        p
          .split("\n")
          .filter((l) => l.startsWith("line "))
          .join("\n"),
      )
      .filter(Boolean)
      .join("\n");
    expect(code).toBe(body);
  });

  it("splits an oversized single code line inside a block within maxLength", () => {
    const text = `\`\`\`\n${"word ".repeat(30).trim()}\n\`\`\``;
    const parts = splitMessage(text, 30);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeGreaterThan(0);
      expect(p.length).toBeLessThanOrEqual(30);
    }
  });

  it("never returns empty or oversized parts for mixed random input", () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const alphabet = "ab c\n\n`\t";
    for (let round = 0; round < 200; round++) {
      let text = "";
      const len = Math.floor(rand() * 400) + 1;
      for (let i = 0; i < len; i++) text += alphabet[Math.floor(rand() * alphabet.length)];
      const max = Math.floor(rand() * 40) + 12;
      const parts = splitMessage(text, max);
      for (const p of parts) {
        expect(p.length).toBeGreaterThan(0);
        expect(p.length).toBeLessThanOrEqual(max);
      }
    }
  });

  it("closes and reopens a fence opened by an over-long line", () => {
    const text = `\`\`\`${"x".repeat(60)}\nmore code\n\`\`\``;
    const parts = splitMessage(text, 30);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(30);
      expect(p.startsWith("```")).toBe(true);
      expect(p.endsWith("\n```")).toBe(true);
    }
    expect(parts.join("").split("x").length - 1).toBe(60);
  });

  it("does not treat a one-line code span as an opening fence", () => {
    const parts = splitMessage("```code```\nalpha bravo charlie", 12);
    expect(parts).toEqual(["```code```", "alpha bravo", "charlie"]);
  });

  it("does not split a surrogate pair on a hard cut", () => {
    const text = `a${"😀".repeat(20)}`;
    const parts = splitMessage(text, 12);
    expect(parts.join("")).toBe(text);
    for (const p of parts) expect(p.isWellFormed()).toBe(true);
    const fenced = splitMessage(`\`\`\`abc\n${"😀".repeat(10)}\n\`\`\``, 12);
    for (const p of fenced) expect(p.isWellFormed() && p.length <= 12).toBe(true);
  });

  it("returns no parts for blank input", () => {
    expect(splitMessage("")).toEqual([]);
    expect(splitMessage("  \n\t ")).toEqual([]);
    expect(splitMessage(" \n".repeat(20), 12)).toEqual([]);
  });

  it("never returns a code block with no content", () => {
    for (const text of [
      `\`\`\`js\n${"x".repeat(12)}\n\`\`\``,
      `\`\`\`js ${"y".repeat(30)}\n\`\`\``,
      `\`\`\`\n${" ".repeat(40)}\n\`\`\``,
    ]) {
      for (const p of splitMessage(text, 14)) {
        expect(p.replace(/^```(js)?$/gm, "").trim()).not.toBe("");
      }
    }
  });
});

describe("splitMessage fence-like content", () => {
  it("keeps a fence with trailing text as content of the open block", () => {
    const parts = splitMessage(["```js", "```literal", "y".repeat(60), "```"].join("\n"), 40);
    for (const part of parts) expect(part.startsWith("```js\n")).toBe(true);
  });

  it("does not drop a part holding only a fence-like content line", () => {
    const text = ["```", "x".repeat(32), "```literal", "y".repeat(32), "```"].join("\n");
    expect(splitMessage(text, 40).join("\n")).toContain("```literal");
  });

  it("treats a shorter fence inside a longer block as content", () => {
    const parts = splitMessage(["````md", "```", "y".repeat(60), "````"].join("\n"), 40);
    for (const part of parts) {
      expect(part.startsWith("````md\n")).toBe(true);
      expect(part.endsWith("\n````")).toBe(true);
      expect(part.length).toBeLessThanOrEqual(40);
    }
  });

  it("terminates on an absurdly long backtick run", () => {
    const parts = splitMessage("`".repeat(100), 20);
    expect(parts.join("")).toBe("`".repeat(100));
  });
});
