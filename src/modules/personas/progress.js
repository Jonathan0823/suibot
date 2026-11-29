const MESSAGE_LIMIT = 2000;

const THINKING_STATUS = "-# 💭 Thinking...";
const GENERIC_STATUS = "-# 🔧 Using a tool...";
export const TOOL_STATUS = {
  web_search: "-# 🔧 Searching the web...",
  get_current_time: "-# 🔧 Checking the time...",
  get_redeem_codes: "-# 🔧 Checking codes...",
  get_player_showcase: "-# 🔧 Looking up the player...",
};

// Names in the footer that tells the member which Tools really ran.
export const TOOL_LABEL = {
  web_search: "web search",
  get_current_time: "clock",
  get_redeem_codes: "redeem codes",
  get_player_showcase: "player showcase",
};

const EMPTY_ANSWER = "Sorry, I have nothing to say to that.";

const outgoing = (content) => ({
  content,
  allowedMentions: { parse: [], repliedUser: false },
});

export const sendToChannel = (message, content) => message.channel.send(outgoing(content));

/**
 * What the member sees for one reply: one status message, posted at once, showing that the bot
 * is thinking or which Tool is running, and then delivery of the answer (the status message is
 * edited into its first part, never deleted). An answer that used Tools ends with a footer
 * naming them. The footer is written here, never by the model, and is not stored as a Turn.
 * Create it when the request is accepted.
 */
export function createProgress(message) {
  let finished = false;
  let status = null; // resolves to the sent status message, or null if sending it failed
  let delivered = false;
  const toolRuns = []; // { name, ok }, ok stays undefined while the Tool runs

  const replyWith = async (content) =>
    message.reply({ ...outgoing(content), failIfNotExists: false });

  // Posts the status message, or edits it once posted. Updates run one at a time, in order.
  function showStatus(text) {
    const previous = status;
    status = (async () => {
      const sent = await previous;
      // The answer is waiting on this queue: a state that has already ended is not worth a request.
      if (finished && previous) return sent;
      if (!sent) return replyWith(text).catch(() => null);
      await sent.edit(outgoing(text)).catch(() => {});
      return sent;
    })();
  }

  showStatus(THINKING_STATUS);

  const statusFor = (name) => TOOL_STATUS[name] ?? GENERIC_STATUS;

  function onToolStart(name) {
    if (finished) return undefined;
    const run = { name, ok: undefined };
    toolRuns.push(run);
    showStatus(statusFor(name));
    return (ok = true) => {
      run.ok = ok;
      if (finished) return;
      const running = toolRuns.findLast((other) => other.ok === undefined);
      showStatus(running ? statusFor(running.name) : THINKING_STATUS);
    };
  }

  function toolFooter() {
    if (!toolRuns.length) return "";
    const entries = toolRuns.map(
      ({ name, ok }) => `${TOOL_LABEL[name] ?? "unknown tool"} ${ok ? "✓" : "✗ failed"}`,
    );
    return `-# 🔧 ${[...new Set(entries)].join(" · ")}`;
  }

  function withFooter(parts) {
    const footer = toolFooter();
    if (!footer) return parts;
    const joined = `${parts.at(-1)}\n${footer}`;
    return joined.length <= MESSAGE_LIMIT ? [...parts.slice(0, -1), joined] : [...parts, footer];
  }

  async function sendFirst(content) {
    const sent = await status;
    try {
      if (sent) await sent.edit(outgoing(content));
      else await replyWith(content);
    } catch {
      await sendToChannel(message, content);
    }
    delivered = true;
  }

  async function send([first, ...rest]) {
    finished = true;
    await sendFirst(first);
    for (const part of rest) await sendToChannel(message, part);
  }

  const deliver = (parts) => send(withFooter(parts.length ? parts : [EMPTY_ANSWER]));

  // An error never replaces a part of the answer the member already has.
  async function fail(content) {
    if (delivered) await sendToChannel(message, content);
    else await send([content]);
  }

  return { onToolStart, deliver, fail };
}
