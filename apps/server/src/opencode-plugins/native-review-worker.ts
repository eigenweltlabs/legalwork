import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { REVIEW_AGENT } from "../reviews/worker-identity.js";

/** An ordinary chat cannot become an isolated worker merely by selecting the agent. */
export async function isNativeReviewWorker(ctx: Plugin.Context, sessionID: string, agent?: string): Promise<boolean> {
  if (agent !== undefined && agent !== REVIEW_AGENT) return false;
  return isReviewWorkerSession(await ctx.session.get({ sessionID }));
}

/** Same check on a session that was already read. */
export function isReviewWorkerSession(session: { agent?: string; metadata?: Record<string, unknown> }): boolean {
  return session.agent === REVIEW_AGENT && session.metadata?.legalworkReviewWorker === true
    && typeof session.metadata.legalworkReviewClaim === "string";
}

const chatGenerations = new WeakMap<SessionContext, Promise<boolean>>();

/** Shapes a chat's turns, its compaction summary and generation from that chat (follow-up
 * suggestions) alike, so those requests start with the chat's own system prompt and tools and read
 * its prompt cache. Internal one-off sessions, such as timesheet wording, keep the engine's base
 * context for generation. */
export async function registerModelContext(ctx: Plugin.Context, handler: (event: SessionContext) => void | Promise<void>) {
  const context = await ctx.session.hook("context", handler);
  const compaction = await ctx.session.hook("compaction", handler);
  const generate = await ctx.session.hook("generate", async event => {
    let chat = chatGenerations.get(event);
    if (!chat) {
      chat = ctx.session.get({ sessionID: event.sessionID }).then(session => !Object.hasOwn(session.metadata ?? {}, "legalworkInternal"));
      chatGenerations.set(event, chat);
    }
    if (await chat) await handler(event);
  });
  return { dispose: async () => { await Promise.all([context.dispose(), compaction.dispose(), generate.dispose()]); } };
}

export function registerPrimaryContext(ctx: Plugin.Context, handler: (event: SessionContext) => void | Promise<void>) {
  return registerModelContext(ctx, async event => {
    if (await isNativeReviewWorker(ctx, event.sessionID, event.agent)) return;
    await handler(event);
  });
}
