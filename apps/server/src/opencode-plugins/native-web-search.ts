import { AsyncLocalStorage } from "node:async_hooks";
import type { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { z } from "zod";
import { usageLimitDetailsSchema } from "../provider-usage-limit.js";
import { nativeToolContext, nativeToolSignal } from "./native-tool.js";
import { resolveWorkspaceId, serverUrl, workspaceToolHeaders, type OpenCodeContext } from "./office-plugin-shared.js";

const responseSchema = z.object({
  results: z.array(z.object({
    url: z.string().url(), title: z.string().optional(), content: z.string().optional(),
    time: z.object({ published: z.number().optional() }),
  })),
  metadata: z.object({ provider: z.enum(["aws", "exa"]), region: z.string().optional() }),
});

async function search(context: OpenCodeContext, query: string, signal: AbortSignal) {
  if (!context.sessionID || !context.agent || !context.abort) throw new Error("Web search requires an active chat.");
  const workspace = await resolveWorkspaceId(context, { requireDirectory: true });
  const response = await fetch(`${serverUrl()}/workspace/${encodeURIComponent(workspace)}/sandbox/web`, {
    method: "POST", headers: { ...await workspaceToolHeaders(context), "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "search", query, sessionID: context.sessionID, agent: context.agent }),
    signal: AbortSignal.any([signal, nativeToolSignal(900000, context)]),
  });
  if (!response.ok) {
    const body = await response.text();
    if (response.status === 429) {
      let payload: unknown;
      try { payload = JSON.parse(body); } catch { /* Keep the normal web error. */ }
      const error = z.object({ code: z.literal("web_search_usage_limit"), message: z.string(), details: usageLimitDetailsSchema }).safeParse(payload);
      if (error.success) throw new ToolError({ message: error.data.message,
        metadata: { legalworkWebSearchUsageLimit: error.data.details } });
    }
    throw new Error(`Web access failed (${response.status}): ${body}`);
  }
  return responseSchema.parse(await response.json());
}

/** OpenCode passes a provider only the query and abort signal. Bind identity to
 * each native invocation, even when two chats issue identical queries. */
export async function registerWebSearch(ctx: Plugin.Context) {
  type SearchCall = { context: OpenCodeContext; error?: unknown; metadata?: z.infer<typeof responseSchema>["metadata"] };
  const calls = new AsyncLocalStorage<SearchCall>();
  await ctx.websearch.transform(editor => {
    editor.add({
      id: "legalwork", name: "LegalWork",
      async execute({ query }, { signal }) {
        const call = calls.getStore();
        if (!call) throw new Error("Web search requires an active chat.");
        try {
          const result = await search(call.context, query, signal);
          call.metadata = result.metadata;
          return result.results;
        } catch (error) {
          // The engine replaces provider errors with a generic search failure.
          call.error = error;
          throw error;
        }
      },
    });
    editor.default.set("legalwork");
  });
  await ctx.tool.transform(editor => {
    editor.update("websearch", tool => {
      const execute = tool.execute;
      tool.options = { ...tool.options, permission: "legalwork_webfetch" };
      tool.execute = async (input, invocation) => {
        const call: SearchCall = { context: await nativeToolContext(ctx, invocation) };
        try {
          const result = await calls.run(call, () => execute(input, invocation));
          if (!call.metadata) throw new Error("LegalWork search provider unavailable.");
          return { ...result, metadata: { ...result.metadata, ...call.metadata } };
        } catch (error) {
          throw call.error ?? error;
        }
      };
    });
  });
}
