import { describe, expect, it, vi } from "vitest";
import { createTools } from "./tools.js";

function toolsWith(deps = {}) {
  const tools = createTools({
    search: vi.fn(),
    getCodes: vi.fn(),
    getPlayer: vi.fn(),
    now: () => new Date("2026-01-01T00:00:00Z"),
    ...deps,
  });
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

describe("web_search", () => {
  it("returns the answer and source URLs", async () => {
    const search = vi.fn().mockResolvedValue({ text: "Sunny", sources: ["https://a.test"] });
    const out = await toolsWith({ search }).web_search.run({ query: "weather" });
    expect(search).toHaveBeenCalledWith("weather");
    expect(out).toContain("Sunny");
    expect(out).toContain("https://a.test");
  });

  it("throws a Tool error when Gemini is unavailable", async () => {
    const search = vi.fn().mockRejectedValue(new Error("no gemini"));
    await expect(toolsWith({ search }).web_search.run({ query: "x" })).rejects.toThrow();
  });
});

describe("get_current_time", () => {
  it("returns the time in Asia/Jakarta (UTC+7)", async () => {
    const out = await toolsWith().get_current_time.run({});
    expect(out).toContain("2026-01-01");
    expect(out).toContain("07:00");
    expect(out).toContain("Asia/Jakarta");
  });
});

describe("get_redeem_codes", () => {
  it("lists active codes for a game", async () => {
    const getCodes = vi.fn().mockResolvedValue(["AAA", "BBB"]);
    const out = await toolsWith({ getCodes }).get_redeem_codes.run({ game: "gi" });
    expect(getCodes).toHaveBeenCalledWith("gi");
    expect(out).toContain("AAA");
    expect(out).toContain("BBB");
  });

  it("lists the newest codes first", async () => {
    const getCodes = vi.fn().mockResolvedValue(["OLD", "MID", "NEW"]);
    const out = await toolsWith({ getCodes }).get_redeem_codes.run({ game: "gi" });
    expect(out).toBe("NEW\nMID\nOLD");
  });

  it("caps the list at the 10 newest codes and says how many there were", async () => {
    const codes = Array.from({ length: 12 }, (_, i) => `C${i + 1}`);
    const out = await toolsWith({
      getCodes: vi.fn().mockResolvedValue(codes),
    }).get_redeem_codes.run({
      game: "gi",
    });
    const lines = out.split("\n");
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe("C12");
    expect(lines[9]).toBe("C3");
    expect(out).not.toContain("C1\n");
    expect(out).not.toContain("C2\n");
    expect(lines[10]).toBe("Showing the 10 newest of 12 active codes.");
  });

  it("omits the count line when there are 10 or fewer codes", async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `C${i + 1}`);
    const out = await toolsWith({
      getCodes: vi.fn().mockResolvedValue(codes),
    }).get_redeem_codes.run({
      game: "gi",
    });
    expect(out.split("\n")).toHaveLength(10);
    expect(out).not.toMatch(/Showing the/);
  });

  it("says so when there are no codes", async () => {
    const out = await toolsWith({ getCodes: vi.fn().mockResolvedValue([]) }).get_redeem_codes.run({
      game: "hsr",
    });
    expect(out).toMatch(/no active codes/i);
    expect(out).toContain("do not make any up");
  });

  it("rejects an unknown game", async () => {
    await expect(toolsWith().get_redeem_codes.run({ game: "chess" })).rejects.toThrow();
  });
});

describe("get_player_showcase", () => {
  it("shortens an Enka player to text", async () => {
    const getPlayer = vi.fn().mockResolvedValue({
      uid: "800000001",
      player: {
        username: "Traveler",
        levels: { world: 8, rank: 60 },
        achievements: 500,
        abyss: { floor: 12, chamber: 3, stars: 36 },
      },
    });
    const out = await toolsWith({ getPlayer }).get_player_showcase.run({
      game: "genshin",
      uid: "800000001",
    });
    expect(getPlayer).toHaveBeenCalledWith("genshin", "800000001");
    expect(out).toContain("Traveler");
    expect(out).toContain("Adventure Rank: 60");
    expect(out).toContain("Floor 12");
  });

  it("shortens a Star Rail player to text without Genshin-only fields", async () => {
    const getPlayer = vi.fn().mockResolvedValue({
      uid: "800000002",
      player: {
        username: "Trailblazer",
        level: 70,
        equilibriumLevel: 60,
        recordInfo: { achievementCount: 321 },
      },
    });
    const out = await toolsWith({ getPlayer }).get_player_showcase.run({
      game: "starrail",
      uid: "800000002",
    });
    expect(getPlayer).toHaveBeenCalledWith("starrail", "800000002");
    expect(out).toContain("Game: Honkai Star Rail");
    expect(out).toContain("Name: Trailblazer");
    expect(out).toContain("UID: 800000002");
    expect(out).toContain("Trailblazer Level: 70");
    expect(out).toContain("Equilibrium Level: 60");
    expect(out).toContain("Achievements: 321");
    expect(out).not.toContain("Adventure Rank");
    expect(out).not.toContain("World Level");
  });

  it("lists Genshin showcase characters", async () => {
    const getPlayer = vi.fn().mockResolvedValue({
      uid: "1",
      player: {
        username: "T",
        showcase: [
          { name: "Furina", level: 90, element: "Hydro", constellations: 2 },
          { name: "Mystery" },
        ],
      },
    });
    const out = await toolsWith({ getPlayer }).get_player_showcase.run({
      game: "genshin",
      uid: "1",
    });
    expect(out).toContain("Showcase characters:");
    expect(out).toContain("- Furina, Lv.90, Hydro, C2");
    expect(out).toContain("- Mystery");
    expect(out).not.toMatch(/Mystery.*undefined/);
  });

  it("omits constellations when a Genshin player hides them", async () => {
    const getPlayer = vi.fn().mockResolvedValue({
      uid: "1",
      player: {
        username: "T",
        publicConstellations: false,
        showcase: [{ name: "Furina", level: 90, element: "Hydro", constellations: 0 }],
      },
    });
    const out = await toolsWith({ getPlayer }).get_player_showcase.run({
      game: "genshin",
      uid: "1",
    });
    expect(out).toContain("- Furina, Lv.90, Hydro");
    expect(out).not.toContain("C0");
    expect(out).not.toMatch(/Hydro, C\d/);
  });

  it("lists Star Rail characters with eidolons", async () => {
    const getPlayer = vi.fn().mockResolvedValue({
      uid: "2",
      player: { username: "T" },
      characters: [{ name: "Kafka", level: 80, element: "Lightning", eidolons: 1 }],
    });
    const out = await toolsWith({ getPlayer }).get_player_showcase.run({
      game: "starrail",
      uid: "2",
    });
    expect(out).toContain("- Kafka, Lv.80, Lightning, E1");
  });

  it("says the showcase is private or empty instead of leaving it blank", async () => {
    const getPlayer = vi
      .fn()
      .mockResolvedValue({ uid: "1", player: { username: "T", showcase: [] } });
    const out = await toolsWith({ getPlayer }).get_player_showcase.run({
      game: "genshin",
      uid: "1",
    });
    expect(out).toContain("private or empty");
    expect(out).not.toContain("Showcase characters:");
  });

  it("rejects an unknown game", async () => {
    await expect(toolsWith().get_player_showcase.run({ game: "zzz", uid: "1" })).rejects.toThrow();
  });

  it("propagates an Enka failure", async () => {
    const getPlayer = vi.fn().mockRejectedValue(new Error("404"));
    await expect(
      toolsWith({ getPlayer }).get_player_showcase.run({ game: "starrail", uid: "1" }),
    ).rejects.toThrow();
  });
});

describe("Tool descriptions", () => {
  it("tells the model to call get_redeem_codes and spells out the game enum", () => {
    const desc = toolsWith().get_redeem_codes.description;
    expect(desc).toContain("Genshin Impact");
    expect(desc).toContain("Arknights: Endfield");
  });

  it("tells the model to use web_search instead of memory for current information", () => {
    const desc = toolsWith().web_search.description;
    expect(desc).toMatch(/instead of answering from memory/);
  });

  it.each([
    ["hsr", "starrail"],
    ["gi", "genshin"],
  ])("accepts the redeem code game id %s for the showcase", async (given, expected) => {
    const getPlayer = vi.fn(async () => ({ player: {} }));
    const tool = createTools({ getPlayer }).find((t) => t.name === "get_player_showcase");
    await tool.run({ game: given, uid: "800000002" });
    expect(getPlayer).toHaveBeenCalledWith(expected, "800000002");
  });

  it.each([
    ["a UID after asking about HSR", ["bisa lihat aku hsr ku?", "808791484 ini ya"], true],
    ["a UID and game together", ["cek akun hsr ku dong 808791484"], true],
    ["asking again after a UID", ["uid 808791484", "coba get player showcase"], true],
    ["no UID yet", ["bisa lihat aku hsr ku?"], false],
    ["a Discord id", ["akun 123456789012345678"], false],
    ["a number with no account topic", ["nomorku 0812345678"], false],
    ["small talk after a UID", ["uid 808791484", "makasih ya"], false],
  ])("decides whether the showcase must be looked up: %s", (_, texts, expected) => {
    const tool = createTools({}).find((t) => t.name === "get_player_showcase");
    const turns = texts.map((text) => ({ role: "user", text: `from Alice: ${text}` }));
    expect(tool.requiredFor(turns)).toBe(expected);
  });
});
