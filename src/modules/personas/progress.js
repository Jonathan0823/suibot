const TYPING_INTERVAL_MS = 8000;
const TOOL_STATUS_DELAY_MS = 3000;
const REPLY_STATUS_DELAY_MS = 8000;

const GENERIC_STATUS = "Still working on it...";
export const TOOL_STATUS = {
  web_search: "Searching the web...",
  get_current_time: "Checking the time...",
  get_redeem_codes: "Checking codes...",
  get_player_showcase: "Looking up the player...",
};

const EMPTY_ANSWER = "Sorry, I have nothing to say to that.";

const outgoing = (content) => ({
  content,
  allowedMentions: { parse: [], repliedUser: false },
});

export const sendToChannel = (message, content) => message.channel.send(outgoing(content));

/**
 * What the member sees for one reply: the typing indicator, at most one status message, and
 * delivery of the answer (the status message is edited into its first part, never deleted).
 * Create it when the request is accepted and always call stop() when done.
 */
export function createProgress(message) {
  let stopped = false;
  let status = null; // resolves to the sent status message, or null if sending it failed
  let delivered = false;
  const timers = new Set();

  const replyWith = (content) => message.reply({ ...outgoing(content), failIfNotExists: false });

  // Typing is cosmetic: a missing method or a refusal is ignored.
  const type = () => {
    new Promise((resolve) => resolve(message.channel.sendTyping())).catch(() => {});
  };
  type();
  const typing = setInterval(type, TYPING_INTERVAL_MS);

  function showStatus(text) {
    status ??= replyWith(text).catch(() => null);
  }

  function after(ms, text) {
    const timer = setTimeout(() => showStatus(text), ms);
    timers.add(timer);
    return timer;
  }
  after(REPLY_STATUS_DELAY_MS, GENERIC_STATUS);

  function onToolStart(name) {
    if (stopped) return undefined;
    const timer = after(TOOL_STATUS_DELAY_MS, TOOL_STATUS[name] ?? GENERIC_STATUS);
    return () => clearTimeout(timer);
  }

  function stop() {
    stopped = true;
    clearInterval(typing);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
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

  async function deliver([first = EMPTY_ANSWER, ...rest]) {
    stop();
    await sendFirst(first);
    for (const part of rest) await sendToChannel(message, part);
  }

  // An error never replaces a part of the answer the member already has.
  async function fail(content) {
    if (delivered) await sendToChannel(message, content);
    else await deliver([content]);
  }

  return { onToolStart, deliver, fail, stop };
}
