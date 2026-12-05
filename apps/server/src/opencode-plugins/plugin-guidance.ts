import type { Plugin } from "@opencode/plugin";
import type { Result } from "@opencode/plugin/promise/tool";
import { registerPrimaryContext } from "./native-review-worker.js";

/**
 * Fixed plugin instructions with a size budget.
 *
 * Every model request carries the system prompt. A plugin therefore puts only
 * a short routing line into it ("[guide:<topic>] …": when to use the area, and
 * the rules that decide which tool to pick). The complete instructions of the
 * area stay available on demand: the model reads them with `legalwork_guide`
 * before it first works in the area, and the first result of one of the
 * area's tools in a chat carries them as well, in case the model went ahead
 * without reading them. Both are ordinary conversation content, so the fixed
 * system prefix stays byte-identical for the whole conversation (prompt
 * caching, see AGENTS.md).
 */
export type Guidance = {
  /** Stable lower-case identifier the model passes to legalwork_guide. */
  topic: string;
  /** One routing line for the system prompt; keep it short. */
  summary: string;
  /** The complete instructions, delivered on demand. */
  text: string;
  /** The area's tools: their first result in a chat carries `text`. */
  tools?: (tool: string) => boolean;
};

/** Size budget (bytes) for all fixed plugin text of one request: summaries and the few always-needed rules. Was about 103 KB. */
export const GUIDANCE_SUMMARY_BUDGET = 4_500;
export const GUIDE_TOOL = "legalwork_guide";

const REGISTRY = Symbol.for("legalwork.plugins.guidance.v1");
const DELIVERED = Symbol.for("legalwork.plugins.guidance-delivered.v1");

function registry(): Map<string, Guidance> {
  const existing: unknown = Reflect.get(globalThis, REGISTRY);
  if (existing instanceof Map) return existing;
  const created = new Map<string, Guidance>();
  Reflect.set(globalThis, REGISTRY, created);
  return created;
}

function delivered(): Map<string, Set<string>> {
  const existing: unknown = Reflect.get(globalThis, DELIVERED);
  if (existing instanceof Map) return existing;
  const created = new Map<string, Set<string>>();
  Reflect.set(globalThis, DELIVERED, created);
  return created;
}

/** Guidance registered by any plugin bundle of this engine process. */
export function guidanceTopics(): Guidance[] {
  return [...registry().values()];
}

export function guidanceText(topic: string): string | undefined {
  return registry().get(topic.trim().toLowerCase())?.text;
}

/** The complete text as the model receives it. */
export function guidanceBlock(guidance: Pick<Guidance, "topic" | "text">): string {
  return `<legalwork-guide topic="${guidance.topic}">\n${guidance.text}\n</legalwork-guide>`;
}

export function markGuidanceDelivered(sessionID: string, topic: string) {
  const sessions = delivered();
  if (sessions.size > 2_000) sessions.clear();
  const topics = sessions.get(sessionID) ?? new Set<string>();
  topics.add(topic);
  sessions.set(sessionID, topics);
}

function wasDelivered(sessionID: string, topic: string) {
  return delivered().get(sessionID)?.has(topic) === true;
}

function guideTextInHistoryText(text: string, topic: string) {
  return text.includes(`<legalwork-guide topic="${topic}">`);
}

/**
 * Register a plugin's fixed instructions. The system prompt gets the
 * summaries; the complete text is delivered on demand.
 */
export async function registerGuidance(ctx: Plugin.Context, entries: Guidance[]): Promise<{ dispose: () => Promise<void> }> {
  for (const entry of entries) registry().set(entry.topic, entry);
  const registrations: Array<{ dispose: () => Promise<void> | void }> = [];
  const dispose = async () => { for (const registration of registrations.splice(0)) await registration.dispose(); };
  registrations.push(await registerPrimaryContext(ctx, event => {
    for (const entry of entries) event.system.push({ type: "text", text: `[guide:${entry.topic}] ${entry.summary}` });
  }));
  const withTools = entries.filter(entry => entry.tools);
  if (!withTools.length) return { dispose };
  // Code Mode returns a child's typed output and drops its text: deliver on
  // the durable outer execute result instead (same rule as app-state reminders).
  const running = new Map<string, Set<string>>();
  const pending = new Map<string, Set<string>>();
  registrations.push(await ctx.tool.hook("execute.before", event => {
    if (event.tool !== "execute") return;
    const key = `${event.sessionID}:${event.messageID}`;
    const calls = running.get(key) ?? new Set<string>();
    calls.add(event.id); running.set(key, calls);
  }));
  registrations.push(await ctx.tool.hook("execute.after", async event => {
    if (typeof event.tool !== "string") return;
    const key = `${event.sessionID}:${event.messageID}`;
    const calls = running.get(key);
    if (event.tool !== "execute") {
      const due = withTools.filter(entry => entry.tools?.(event.tool) && !wasDelivered(event.sessionID, entry.topic));
      if (!due.length) return;
      if (calls?.size) {
        const later = pending.get(key) ?? new Set<string>();
        for (const entry of due) later.add(entry.topic);
        pending.set(key, later);
        return;
      }
      if (event.status !== "completed") return;
      deliver(event, due);
      return;
    }
    calls?.delete(event.id);
    if (!calls?.size) running.delete(key);
    const later = pending.get(key);
    if (!later?.size || calls?.size) return;
    pending.delete(key);
    if (event.status !== "completed") return;
    deliver(event, withTools.filter(entry => later.has(entry.topic) && !wasDelivered(event.sessionID, entry.topic)));
  }));
  return { dispose };

  function deliver(event: { sessionID: string; result: Result }, due: Guidance[]) {
    if (!due.length) return;
    const content: Exclude<Result["content"], string | undefined> = typeof event.result.content === "string"
      ? [{ type: "text", text: event.result.content }] : event.result.content ?? [];
    const fresh = due.filter(entry => !content.some(part => part.type === "text" && guideTextInHistoryText(part.text, entry.topic)));
    for (const entry of due) markGuidanceDelivered(event.sessionID, entry.topic);
    if (!fresh.length) return;
    // The metadata attests the added blocks, so the window shows (and parses
    // result cards from) the tool's own output only, as for app-state reminders.
    const previous: unknown = event.result.metadata?.legalworkGuides;
    const guides = previous && typeof previous === "object" && !Array.isArray(previous) ? Object.fromEntries(Object.entries(previous)) : {};
    event.result = { ...event.result,
      content: [...fresh.map(entry => ({ type: "text" as const, text: guidanceBlock(entry) })), ...content],
      metadata: { ...event.result.metadata, legalworkGuides: { ...guides, ...Object.fromEntries(fresh.map(entry => [entry.topic, entry.text])) } } };
  }
}
