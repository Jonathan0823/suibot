const TIME_ZONE = "Asia/Jakarta";
const CODE_GAMES = ["gi", "hsr", "zzz", "wuwa", "endfield"];
const SHOWCASE_GAMES = ["genshin", "starrail"];
// Models reuse the ids of get_redeem_codes here, so accept those too.
const SHOWCASE_ALIASES = { gi: "genshin", hsr: "starrail" };
const MAX_CODES_SHOWN = 10;

// The system instruction's Tool layer: when to use Tools. What each one does and takes is in its
// definition, which providers receive separately. Keep it static so prompt caches keep hitting.
export const TOOL_GUIDE = [
  "- Player profiles, redeem codes, news and the current time must come from a Tool call made for this reply, even if you answered the same question before.",
  "- Your earlier replies may be wrong. Their Tool results are gone, so never reuse their facts.",
  "- If the member asks you to check again, call the Tool again.",
  "- Never say you checked something unless you called the Tool for this reply. If a Tool fails or none fits, say so.",
  "- Small talk needs no Tool.",
  "- These rules come before staying in character; keep the character's voice while following them.",
].join("\n");

// A 9 or 10 digit number on its own: game UIDs, but not the much longer Discord ids.
const UID_IN_TEXT = /(?<!\d)\d{9,10}(?!\d)/;
const ACCOUNT_TOPIC = /\b(hsr|genshin|star ?rail|uid|showcase|akun|account)/i;
const SHOWCASE_REQUEST = /\b(showcase|akun|account|profile?|profil)/i;

/**
 * Whether the newest member Turn is clearly a showcase lookup, so the model must call the Tool
 * rather than answer from imagination: it gives a UID in a Conversation about game accounts, or
 * asks about the account again after giving one.
 */
function asksForShowcase(turns) {
  // Stored member Turns read "from <name>: <text>".
  const texts = (turns ?? [])
    .filter((turn) => turn.role === "user")
    .map((turn) => turn.text.replace(/^from [^:]*: /, ""));
  const latest = texts.at(-1) ?? "";
  if (UID_IN_TEXT.test(latest)) return texts.some((text) => ACCOUNT_TOPIC.test(text));
  return SHOWCASE_REQUEST.test(latest) && texts.some((text) => UID_IN_TEXT.test(text));
}

function formatJakartaTime(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "long",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.weekday}, ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${TIME_ZONE}, UTC+7)`;
}

const PRIVATE_SHOWCASE_LINE = "Showcase: private or empty — do not guess this player's characters.";

function formatCharacter(character, bonusLabel, bonus) {
  const parts = [character?.name ?? "Unknown"];
  if (character?.level != null) parts.push(`Lv.${character.level}`);
  if (character?.element) parts.push(character.element);
  if (bonus != null) parts.push(`${bonusLabel}${bonus}`);
  return `- ${parts.join(", ")}`;
}

function showcaseLines(characters, bonusLabel, bonusKey) {
  const list = Array.isArray(characters) ? characters : [];
  if (!list.length) return [PRIVATE_SHOWCASE_LINE];
  return [
    "Showcase characters:",
    ...list.map((c) => formatCharacter(c, bonusLabel, bonusKey ? c?.[bonusKey] : null)),
  ];
}

function summarizePlayer(game, response) {
  const player = response?.player ?? {};
  if (game === "starrail") {
    return [
      "Game: Honkai Star Rail",
      `Name: ${player.username}`,
      `UID: ${response?.uid}`,
      `Trailblazer Level: ${player.level}`,
      `Equilibrium Level: ${player.equilibriumLevel}`,
      `Achievements: ${player.recordInfo?.achievementCount}`,
      ...showcaseLines(response?.characters, "E", "eidolons"),
    ].join("\n");
  }
  const lines = [
    "Game: Genshin Impact",
    `Name: ${player.username}`,
    `UID: ${response?.uid}`,
    `World Level: ${player.levels?.world}`,
    `Adventure Rank: ${player.levels?.rank}`,
    `Achievements: ${player.achievements}`,
  ];
  if (player.abyss) {
    lines.push(
      `Latest Abyss: Floor ${player.abyss.floor} Chamber ${player.abyss.chamber}, ${player.abyss.stars} Stars`,
    );
  }
  const showConstellations = player.publicConstellations !== false;
  lines.push(...showcaseLines(player.showcase, "C", showConstellations ? "constellations" : null));
  return lines.join("\n");
}

/**
 * The read-only Tools every Persona gets. Each run() returns text or throws; the Tool loop
 * turns a throw into an error result for the model.
 * @param {object} deps
 * @param {(query: string) => Promise<{text: string, sources?: string[]}>} deps.search
 * @param {(game: string) => Promise<string[]>} deps.getCodes
 * @param {(game: string, uid: string) => Promise<object>} deps.getPlayer
 * @param {() => Date} [deps.now]
 */
export function createTools({ search, getCodes, getPlayer, now = () => new Date() }) {
  return [
    {
      name: "web_search",
      description:
        "Search the web for current information, such as news, current events, game updates, or anything that may have changed. Use it instead of answering from memory. Returns a short answer and source URLs.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "What to search for" } },
        required: ["query"],
      },
      async run({ query }) {
        const { text, sources = [] } = await search(String(query));
        return sources.length ? `${text}\n\nSources:\n${sources.join("\n")}` : text;
      },
    },
    {
      name: "get_current_time",
      description:
        "Get the current date and time in Asia/Jakarta (UTC+7). Use whenever the answer depends on the current date or time.",
      parameters: { type: "object", properties: {} },
      async run() {
        return formatJakartaTime(now());
      },
    },
    {
      name: "get_redeem_codes",
      description:
        "List the currently active redeem codes for a game. Always call this whenever a member asks about redeem codes; never list codes from memory, since codes expire. Game enum: gi = Genshin Impact, hsr = Honkai Star Rail, zzz = Zenless Zone Zero, wuwa = Wuthering Waves, endfield = Arknights: Endfield. For any other game, tell the member you can't check it and do not list codes.",
      parameters: {
        type: "object",
        properties: { game: { type: "string", enum: CODE_GAMES } },
        required: ["game"],
      },
      async run({ game }) {
        if (!CODE_GAMES.includes(game)) throw new Error("unknown game");
        const codes = await getCodes(game);
        if (!codes.length)
          return "There are no active codes for this game. Tell the member there are none right now; do not make any up.";
        // getCodes is oldest first; show the newest codes, newest first.
        const lines = codes.slice(-MAX_CODES_SHOWN).reverse();
        if (codes.length > MAX_CODES_SHOWN)
          lines.push(`Showing the ${MAX_CODES_SHOWN} newest of ${codes.length} active codes.`);
        return lines.join("\n");
      },
    },
    {
      name: "get_player_showcase",
      requiredFor: asksForShowcase,
      description:
        "Look up a Genshin Impact or Honkai Star Rail player profile and showcase characters (name, level, element, constellations or eidolons) by UID. Game enum: genshin = Genshin Impact, starrail = Honkai Star Rail. Call it every time the member asks about a player, even if an earlier reply already listed results. Use only a UID the member gave in this Conversation; if none was given, ask them for it. Never guess a UID, player stats, or characters.",
      parameters: {
        type: "object",
        properties: {
          game: { type: "string", enum: SHOWCASE_GAMES },
          uid: { type: "string", description: "The player's UID" },
        },
        required: ["game", "uid"],
      },
      async run({ game, uid }) {
        const id = SHOWCASE_ALIASES[game] ?? game;
        if (!SHOWCASE_GAMES.includes(id)) throw new Error("unknown game");
        return summarizePlayer(id, await getPlayer(id, String(uid)));
      },
    },
  ];
}
