const MIN_MAX_LENGTH = 12;
// A fence line with at most a language name: nothing a reader would miss.
const BARE_FENCE = /^`{3,}[\w+#.-]{0,20}\s*$/;
const backticksOf = (line) => line.match(/^`*/)[0];

// Tracks the fence line that is open after `line`, or null when outside a code block.
function nextFence(openFence, line, maxLength) {
  const run = backticksOf(line);
  if (run.length < 3) {
    return openFence;
  }
  const after = line.slice(run.length);
  if (openFence !== null) {
    // Only a bare run at least as long as the opener closes it; anything else is content.
    return run.length >= backticksOf(openFence).length && !after.trim() ? null : openFence;
  }
  // A one-line ```code``` span opens nothing, nor does a run too long to repeat in every part.
  return after.includes("`") || 2 * run.length + 4 > maxLength ? null : line;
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
    (fence === null ? 0 : backticksOf(fence).length + 1);

  const append = (text, isDelimiter) => {
    bodyLength = lines.length === 0 ? text.length : bodyLength + 1 + text.length;
    lines.push({ text, isDelimiter });
  };

  const render = (closeFence) => {
    const head = reopen === null ? "" : `${reopen}\n`;
    const tail = closeFence ? `\n${backticksOf(openFence)}` : "";
    return (head + lines.map(({ text }) => text).join("\n") + tail).trim();
  };

  // Parts holding only whitespace and bare delimiter lines are dropped.
  const emit = (closeFence) => {
    if (
      lines.some(({ text, isDelimiter }) => text.trim() && !(isDelimiter && BARE_FENCE.test(text)))
    ) {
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
      const run = backticksOf(openFence);
      const limit = Math.min(maxLength / 2, maxLength - run.length - 4);
      reopen = openFence.length <= limit ? openFence : run;
    }
  };

  for (const line of message.split("\n")) {
    const after = nextFence(openFence, line, maxLength);
    const isDelimiter = after !== openFence;
    let rest = line;
    while (rest.length > roomFor(after)) {
      if (lines.length > 0) {
        flush();
        continue;
      }
      // A cut fence line takes effect with its first piece.
      const [piece, remainder] = findCut(rest, roomFor(openFence ?? after));
      append(piece, isDelimiter && rest === line);
      openFence = after;
      flush();
      rest = remainder;
    }
    append(rest, isDelimiter && rest === line);
    openFence = after;
  }

  emit(false);

  return parts;
}

export default splitMessage;
