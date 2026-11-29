const FENCE = "```";
const FENCE_CLOSE_LENGTH = "\n```".length;
const MIN_MAX_LENGTH = 12;

// Tracks the fence line that is open after `line`, or null when outside a code block.
function nextFence(openFence, line) {
  if (!line.startsWith(FENCE)) {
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
  return [text.slice(0, room), text.slice(room)];
}

function splitMessage(message, maxLength = 2000) {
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

  const flush = () => {
    const text = render(openFence !== null);
    if (text) {
      parts.push(text);
    }
    lines = [];
    bodyLength = 0;
    if (openFence === null) {
      reopen = null;
    } else {
      reopen = openFence.length <= Math.floor(maxLength / 2) ? openFence : FENCE;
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
      const [piece, remainder] = findCut(rest, roomFor(openFence));
      append(piece);
      flush();
      rest = remainder;
    }
    append(rest);
    openFence = after;
  }

  if (lines.length > 0) {
    const text = render(false);
    if (text) {
      parts.push(text);
    }
  }

  return parts;
}

export default splitMessage;
