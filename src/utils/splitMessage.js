const FENCE = "```";
const FENCE_CLOSE_LENGTH = `\n${FENCE}`.length;
const MIN_MAX_LENGTH = 12;
// A fence line with at most a language name: nothing a reader would miss.
const BARE_FENCE = /^```[\w+#.-]{0,20}\s*$/;

// Tracks the fence line that is open after `line`, or null when outside a code block.
function nextFence(openFence, line) {
  // A one-line ```code``` span closes itself, so it opens nothing.
  if (!line.startsWith(FENCE) || (openFence === null && line.includes(FENCE, FENCE.length))) {
    return openFence;
  }
  return openFence === null ? line : null;
}

// Splits `text` so the first piece is at most `room` characters, preferring a whitespace cut.
function findCut(text, room) {
  if (text.length <= room) {
    return [text, ""];
  }
  for (let i = room; i > 0; i--) {
    if (/\s/.test(text[i])) {
      return [text.slice(0, i), text.slice(i + 1)];
    }
  }
  // Never cut between the two halves of a surrogate pair.
  const end = text.codePointAt(room - 1) > 0xffff ? room - 1 : room;
  return [text.slice(0, end), text.slice(end)];
}

function splitMessage(message, maxLength = 2000) {
  if (!message.trim()) {
    return [];
  }
  if (message.length <= maxLength) {
    return [message];
  }
  if (maxLength < MIN_MAX_LENGTH) {
    throw new RangeError(`maxLength must be at least ${MIN_MAX_LENGTH}`);
  }

  const parts = [];
  let lines = [];
  let bodyLength = 0;
  // Fence line open at the end of the text so far, or null outside a code block.
  let openFence = null;
  // Fence line that starts the current part when it continues a code block.
  let reopen = null;

  const headerLength = () => (reopen === null ? 0 : reopen.length + 1);

  // Characters left for a line appended after the current lines, given the fence state after it.
  const roomFor = (fence) =>
    maxLength -
    headerLength() -
    (lines.length > 0 ? bodyLength + 1 : 0) -
    (fence === null ? 0 : FENCE_CLOSE_LENGTH);

  const append = (text) => {
    bodyLength = lines.length === 0 ? text.length : bodyLength + 1 + text.length;
    lines.push(text);
  };

  const render = (closeFence) => {
    const head = reopen === null ? "" : `${reopen}\n`;
    const tail = closeFence ? `\n${FENCE}` : "";
    return (head + lines.join("\n") + tail).trim();
  };

  // Parts holding only whitespace and fence lines are dropped.
  const emit = (closeFence) => {
    if (lines.some((line) => line.trim() && !BARE_FENCE.test(line))) {
      parts.push(render(closeFence));
    }
  };

  const flush = () => {
    emit(openFence !== null);
    lines = [];
    bodyLength = 0;
    if (openFence === null) {
      reopen = null;
    } else {
      // A reopened block needs room for at least a surrogate pair.
      const limit = Math.min(maxLength / 2, maxLength - FENCE_CLOSE_LENGTH - 3);
      reopen = openFence.length <= limit ? openFence : FENCE;
    }
  };

  for (const line of message.split("\n")) {
    const after = nextFence(openFence, line);
    let rest = line;
    while (rest.length > roomFor(after)) {
      if (lines.length > 0) {
        flush();
        continue;
      }
      // A cut fence line takes effect with its first piece.
      const [piece, remainder] = findCut(rest, roomFor(openFence ?? after));
      append(piece);
      openFence = after;
      flush();
      rest = remainder;
    }
    append(rest);
    openFence = after;
  }

  emit(false);

  return parts;
}

export default splitMessage;
