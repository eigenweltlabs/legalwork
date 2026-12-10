import type { UIMessage } from "ai";
import type { SessionHistoryPage } from "@/app/lib/legalwork-server";

export const HISTORY_BATCH_SIZE = 140;
export const HISTORY_BATCH_COUNT = 3;
/** A virtual transcript renders only nearby rows, so it keeps more pages loaded. */
export const VIRTUAL_HISTORY_BATCH_COUNT = 12;

export type HistoryBatch = SessionHistoryPage & { messages: UIMessage[]; sessionId?: string; date?: string; startReached?: boolean };

/**
 * Adds pages at one edge and trims the far edge. The window holds three full
 * pages, or as many small pages (e.g. short assistant days) as fit in the
 * same message budget, so tiny days do not shrink it to three days.
 */
export function nearbyHistoryBatches(batches: HistoryBatch[], next: HistoryBatch | HistoryBatch[], direction: "older" | "newer", count = HISTORY_BATCH_COUNT) {
  const added = Array.isArray(next) ? next : [next];
  const nearFirst = direction === "older" ? [...added, ...batches] : [...batches, ...added].reverse();
  const budget = HISTORY_BATCH_SIZE * count;
  const kept: HistoryBatch[] = [];
  let total = 0;
  for (const batch of nearFirst) {
    if (kept.length >= count && total + batch.messages.length > budget) break;
    kept.push(batch);
    total += batch.messages.length;
  }
  return direction === "older" ? kept : kept.reverse();
}

/**
 * The live messages that continue below the window: those after the newest
 * one it already holds. An older live message belongs above the window; added
 * below it, an answer from days ago showed under the newest answer.
 */
export function liveBelow(batches: HistoryBatch[], live: UIMessage[]) {
  const loaded = new Set(batches.flatMap(batch => batch.messages.map(message => message.id)));
  return live.slice(live.findLastIndex(message => loaded.has(message.id)) + 1);
}

export function historyBatchMessages(batches: HistoryBatch[], live: UIMessage[]) {
  const updates = new Map(live.map(message => [message.id, message]));
  const seen = new Set<string>();
  return batches.flatMap(batch => batch.messages).flatMap(message => {
    if (seen.has(message.id)) return [];
    seen.add(message.id);
    return [updates.get(message.id) ?? message];
  });
}

export function recentMessages<T>(messages: T[]) {
  return messages.length > HISTORY_BATCH_SIZE ? messages.slice(-HISTORY_BATCH_SIZE) : messages;
}

// IDs survive eviction; array indexes do not. Used by send/voice tracking.
export function messagesAfter(messages: UIMessage[], baseline: string) {
  return messages.slice(messages.findIndex(message => message.id === baseline) + 1);
}

export type HistoryAnchor = { id: string; top: number };

export function captureHistoryAnchor(container: HTMLElement, retained: Set<string>): HistoryAnchor | null {
  const bounds = container.getBoundingClientRect();
  for (const element of container.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const id = element.dataset.messageId;
    const rect = element.getBoundingClientRect();
    if (id && retained.has(id) && rect.bottom > bounds.top && rect.top < bounds.bottom) return { id, top: rect.top - bounds.top };
  }
  return null;
}

export function restoreHistoryAnchor(container: HTMLElement, anchor: HistoryAnchor) {
  const element = [...container.querySelectorAll<HTMLElement>("[data-message-id]")].find(node => node.dataset.messageId === anchor.id);
  if (element) container.scrollTop += element.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.top;
}
