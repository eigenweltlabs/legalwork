import type { UIMessage } from "ai";
import { Marked } from "marked";
import { matchesSearch, searchTerms } from "@legalwork/types/search";
import { isCompactionMessage } from "@/components/chat/compaction-message";
import type { HistoryBatch } from "./history-window";

export type SearchRow = { id: string; text: string; cursor?: string };
export type ChatHit = { id: string; occurrence: number };
export type Turn = { id: string; prompt: string; reply: string };

function messageText(message: UIMessage) {
  return message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
}

// Off-screen replies have no DOM yet. Index the label of a Markdown link
// instead of its URL, and keep phrases intact across emphasis and code.
const markdown = new Marked();
export function prose(text: string) {
  if (!/[`*_#~[<>]/.test(text)) return text;
  const chunks: string[] = [];
  markdown.walkTokens(markdown.lexer(text), token => {
    if (["space", "br", "heading", "paragraph", "list_item"].includes(token.type)) chunks.push("\n");
    if (token.type === "text" && !token.tokens?.length || token.type === "escape" || token.type === "code" || token.type === "codespan") {
      chunks.push(token.text);
    }
  });
  return chunks.join("").trim();
}

export function chatTurns(messages: UIMessage[]) {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const prompt = messageText(message).trim() || message.parts.find(part => part.type === "file")?.filename;
      if (prompt) turns.push({ id: message.id, prompt: prompt.slice(0, 240), reply: "" });
    } else if (message.role === "assistant" && !isCompactionMessage(message)) {
      const turn = turns.at(-1);
      if (turn && !turn.reply) turn.reply = messageText(message).trim().slice(0, 360);
    }
  }
  return turns;
}

export function searchRows(messages: UIMessage[], cursor?: string): SearchRow[] {
  return messages.flatMap(message => message.role === "user" || (message.role === "assistant" && !isCompactionMessage(message))
    ? [{ id: message.id, text: message.role === "assistant" ? prose(messageText(message)) : messageText(message), cursor }] : []);
}

// Retain only prose and the cursor needed to reveal a match, never tool payloads or attachments.
export async function scanHistory(cursor: string | undefined, read: (cursor: string, signal: AbortSignal) => Promise<HistoryBatch>,
  signal: AbortSignal, receive: (rows: SearchRow[]) => void) {
  const seen = new Set<string>();
  while (cursor) {
    signal.throwIfAborted();
    if (seen.has(cursor)) throw new Error("Repeated search cursor");
    seen.add(cursor);
    const page = await read(cursor, signal);
    signal.throwIfAborted();
    if (!page.count) return;
    receive(searchRows(page.messages, cursor));
    cursor = page.olderCursor;
  }
}

function escapeTerm(term: string) {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Passage = { part: number; index: number; length: number };

// Global search accepts words in any order. If the selected message doesn't
// contain the exact phrase, locate the tightest passage containing its terms.
// Never paint entire paragraphs just because the words are far apart.
function globalPassage(parts: string[], words: RegExp, termCount: number, query: string) {
  let best: Passage | undefined;
  let anchor: Passage | undefined;
  for (const [part, text] of parts.entries()) {
    const latest = new Map<string, number>();
    for (const match of text.matchAll(words)) {
      const length = match[0].length;
      if (!anchor || length > anchor.length) anchor = { part, index: match.index, length };
      latest.set(match[0].toLowerCase(), match.index);
      if (latest.size !== termCount) continue;
      const index = Math.min(...latest.values());
      const span = match.index + length - index;
      if (span <= query.length + 40 && (!best || span < best.length)) best = { part, index, length: span };
    }
  }
  // Terms may straddle a tool call. Point to one word without highlighting the tool.
  return best ?? (anchor && matchesSearch(parts.join("\n"), query) ? anchor : undefined);
}

export function chatPattern(query: string, targetId?: string) {
  const text = query.trim();
  if (!text) return null;
  const phrase = new RegExp(escapeTerm(text).replace(/\s+/g, "\\s+"), "giu");
  const terms = targetId ? [...new Set(searchTerms(text))].sort((a, b) => b.length - a.length) : [];
  const words = terms.length ? new RegExp(terms.map(escapeTerm).join("|"), "giu") : null;
  return {
    phrase,
    targetId,
    passage: (parts: string[]) => words && globalPassage(parts, words, terms.length, text),
  };
}

export type ChatPattern = NonNullable<ReturnType<typeof chatPattern>>;

// A short query can match hundreds of thousands of times. Store one
// interval per message and only materialize the occurrence we navigate to.
export function createChatMatcher(pattern: ChatPattern) {
  const counts = new WeakMap<SearchRow, number>();
  return (rows: SearchRow[], rendered: Map<string, Range[]>) => {
    const groups = new Map<string, { first: number; count: number }>();
    let total = 0;
    for (const row of rows) {
      let count = rendered.get(row.id)?.length ?? counts.get(row);
      if (count === undefined) {
        count = 0;
        for (const _ of row.text.matchAll(pattern.phrase)) count++;
        if (!count && row.id === pattern.targetId && pattern.passage([row.text])) count = 1;
        counts.set(row, count);
      }
      if (!count) continue;
      groups.set(row.id, { first: total, count });
      total += count;
    }
    return {
      total,
      indexOf(hit: ChatHit) {
        const group = groups.get(hit.id);
        return group && hit.occurrence < group.count ? group.first + hit.occurrence : -1;
      },
      at(index: number): ChatHit | null {
        if (index < 0 || index >= total) return null;
        for (const [id, group] of groups) {
          if (index < group.first + group.count) return { id, occurrence: index - group.first };
        }
        return null;
      },
    };
  };
}

// Like OpenCode's timeline search, paint ranges without mutating React's DOM.
// Match across inline markdown nodes (including bold text in the middle of a phrase).
export function renderedHits(root: HTMLElement, pattern: ChatPattern) {
  const result = new Map<string, Range[]>();
  const targetParts: { text: string; rangeAt: (index: number, length: number) => Range }[] = [];
  for (const message of root.querySelectorAll<HTMLElement>("[data-message-id][data-message-role]")) {
    // A tool call can split one assistant reply into multiple rendered rows.
    const id = message.closest<HTMLElement>("[data-source-message-id]")?.dataset.sourceMessageId ?? message.dataset.messageId;
    if (!id) continue;
    const ranges: Range[] = result.get(id) ?? [];
    result.set(id, ranges);
    for (const bubble of message.querySelectorAll("[data-user-message-bubble], [data-assistant-message-bubble]")) {
      const walker = root.ownerDocument.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
      const nodes: { node: Node; offset: number }[] = [];
      let text = "";
      let block: Element | null = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || !node.nodeValue || parent.closest("button, [aria-hidden=true], [hidden], .sr-only, [role=status]")) continue;
        const nextBlock = parent.closest("p, li, pre, td, th, h1, h2, h3, h4, h5, h6");
        if (nodes.length && (block !== nextBlock || node.previousSibling?.nodeName === "BR")) text += "\n";
        block = nextBlock;
        nodes.push({ node, offset: text.length });
        text += node.nodeValue;
      }
      let start = 0;
      const rangeAt = (index: number, length: number) => {
        const endOffset = index + length;
        while (nodes[start + 1]?.offset <= index) start++;
        let end = start;
        while (nodes[end + 1]?.offset < endOffset) end++;
        const range = root.ownerDocument.createRange();
        range.setStart(nodes[start].node, index - nodes[start].offset);
        range.setEnd(nodes[end].node, endOffset - nodes[end].offset);
        return range;
      };
      for (const match of text.matchAll(pattern.phrase)) ranges.push(rangeAt(match.index, match[0].length));
      if (id === pattern.targetId && !ranges.length) targetParts.push({ text, rangeAt });
    }
  }
  // Prefer an exact match even when it comes after a tool call in the same reply.
  const target = pattern.targetId && result.get(pattern.targetId);
  if (target && !target.length) {
    const passage = pattern.passage(targetParts.map(part => part.text));
    if (passage) target.push(targetParts[passage.part].rangeAt(passage.index, passage.length));
  }
  return result;
}
