import type { UIMessage } from "ai";

const isStreamedText = (part: UIMessage["parts"][number]): part is Extract<UIMessage["parts"][number], { type: "text" | "reasoning" }> =>
  part.type === "text" || part.type === "reasoning";

/** Index of the `occurrence`-th part of `type` in `parts`, or -1. */
function nthPartOfType(parts: UIMessage["parts"], type: "text" | "reasoning", occurrence: number) {
  let seen = 0;
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index]!.type !== type) continue;
    if (seen === occurrence) return index;
    seen += 1;
  }
  return -1;
}

/**
 * Text and reasoning parts are matched by kind and order (the first live text
 * part to the first snapshot text part, and so on), not by array position: a
 * snapshot read while the answer is still being written can hold a different
 * set of parts than the live stream (for example only the empty reasoning part
 * at position 0 while the live message already streams its text at position 0).
 * Matching by position then kept the snapshot's empty part and dropped the
 * live text until the turn ended and the snapshot was read again, so a new
 * chat showed the whole answer at once. Live text and reasoning without a
 * counterpart in the snapshot are kept; other parts follow the snapshot, and
 * live ones beyond its length are appended as before.
 */
function mergeMessageParts(snapshotMessage: UIMessage, cachedMessage: UIMessage) {
  const used = new Set<number>();
  const occurrences = { text: 0, reasoning: 0 };
  const parts = snapshotMessage.parts.map((part) => {
    if (!isStreamedText(part)) return part;
    const cachedIndex = nthPartOfType(cachedMessage.parts, part.type, occurrences[part.type]++);
    if (cachedIndex === -1) return part;
    used.add(cachedIndex);
    const cachedPart = cachedMessage.parts[cachedIndex]!;
    if (!isStreamedText(cachedPart)) return part;
    // A snapshot's part is always marked done. While the live part is still
    // streaming and at least as long, keep its text and state: the stream
    // keeps writing into it, and a part marked done takes no more deltas.
    const streaming = cachedPart.state === "streaming" && cachedPart.text.length >= part.text.length;
    if (streaming || cachedPart.text.length > part.text.length) {
      return { ...part, text: cachedPart.text, ...(cachedPart.state ? { state: cachedPart.state } : {}) };
    }
    return part;
  });

  cachedMessage.parts.forEach((cachedPart, index) => {
    if (used.has(index)) return;
    if (isStreamedText(cachedPart) || index >= snapshotMessage.parts.length) parts.push(cachedPart);
  });

  return parts;
}

// The same pair is merged again on every streamed update. Returning the same
// object keeps memoised rows from re-rendering when neither side changed.
const mergedPairs = new WeakMap<UIMessage, { cached: UIMessage; merged: UIMessage }>();

function mergeSnapshotMessageWithCached(snapshotMessage: UIMessage, cachedMessage: UIMessage): UIMessage {
  const previous = mergedPairs.get(snapshotMessage);
  if (previous?.cached === cachedMessage) return previous.merged;
  const metadata = snapshotMessage.metadata ?? cachedMessage.metadata;

  const merged = {
    ...snapshotMessage,
    ...(metadata === undefined ? {} : { metadata }),
    parts: mergeMessageParts(snapshotMessage, cachedMessage),
  };
  mergedPairs.set(snapshotMessage, { cached: cachedMessage, merged });
  return merged;
}

function messageCreated(message: UIMessage) {
  const metadata = message.metadata;
  if (!metadata || typeof metadata !== "object" || !("opencode" in metadata)) return null;

  const opencode = metadata.opencode;
  if (!opencode || typeof opencode !== "object" || !("created" in opencode)) return null;

  const created = opencode.created;
  return typeof created === "number" ? created : null;
}

function insertMessageByChronology(messages: UIMessage[], message: UIMessage, sourceOrder: UIMessage[]) {
  const created = messageCreated(message);
  if (created !== null) {
    const timestampIndex = messages.findIndex((existing) => {
      const existingCreated = messageCreated(existing);
      return existingCreated !== null && existingCreated > created;
    });
    if (timestampIndex !== -1) {
      messages.splice(timestampIndex, 0, message);
      return;
    }
  }

  const sourceIndex = sourceOrder.findIndex((item) => item.id === message.id);
  if (sourceIndex !== -1) {
    for (let index = sourceIndex + 1; index < sourceOrder.length; index += 1) {
      const nextIndex = messages.findIndex((item) => item.id === sourceOrder[index]?.id);
      if (nextIndex !== -1) {
        messages.splice(nextIndex, 0, message);
        return;
      }
    }

    for (let index = sourceIndex - 1; index >= 0; index -= 1) {
      const previousIndex = messages.findIndex((item) => item.id === sourceOrder[index]?.id);
      if (previousIndex !== -1) {
        messages.splice(previousIndex + 1, 0, message);
        return;
      }
    }
  }

  messages.push(message);
}

function sortFullyTimestampedMessages(messages: UIMessage[]) {
  const withCreated = messages.map((message, index) => ({ message, index, created: messageCreated(message) }));
  if (withCreated.some((item) => item.created === null)) return messages;

  return withCreated
    .sort((a, b) => (a.created ?? 0) - (b.created ?? 0) || a.index - b.index)
    .map((item) => item.message);
}

export function messageListContainsAll(container: UIMessage[], required: UIMessage[]) {
  if (required.length === 0) return true;
  const ids = new Set(container.map((message) => message.id));
  return required.every((message) => ids.has(message.id));
}

export function mergeSnapshotAndLiveMessages(
  snapshotMessages: UIMessage[],
  liveMessages: UIMessage[],
  options: { appendLiveOnlyMessages?: boolean } = {},
) {
  if (snapshotMessages.length === 0) return liveMessages;
  if (liveMessages.length === 0) return snapshotMessages;

  const liveById = new Map(liveMessages.map((message) => [message.id, message]));
  const snapshotIds = new Set(snapshotMessages.map((message) => message.id));
  const merged = snapshotMessages.map((snapshotMessage) => {
    const liveMessage = liveById.get(snapshotMessage.id);
    return liveMessage ? mergeSnapshotMessageWithCached(snapshotMessage, liveMessage) : snapshotMessage;
  });

  if (options.appendLiveOnlyMessages) {
    for (const liveMessage of liveMessages) {
      if (!snapshotIds.has(liveMessage.id)) insertMessageByChronology(merged, liveMessage, liveMessages);
    }
  }

  return sortFullyTimestampedMessages(merged);
}

export function mergeSnapshotIntoCachedMessages(snapshotMessages: UIMessage[], cachedMessages: UIMessage[]) {
  if (snapshotMessages.length === 0) return cachedMessages;
  if (cachedMessages.length === 0) return snapshotMessages;

  const snapshotById = new Map(snapshotMessages.map((message) => [message.id, message]));
  const cachedById = new Map(cachedMessages.map((message) => [message.id, message]));
  const seen = new Set<string>();
  const merged = snapshotMessages.map((message) => {
    seen.add(message.id);
    const snapshotMessage = snapshotById.get(message.id);
    const cachedMessage = cachedById.get(message.id);
    return snapshotMessage && cachedMessage
      ? mergeSnapshotMessageWithCached(snapshotMessage, cachedMessage)
      : message;
  });

  for (const message of cachedMessages) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    insertMessageByChronology(merged, message, cachedMessages);
  }

  return sortFullyTimestampedMessages(merged);
}
