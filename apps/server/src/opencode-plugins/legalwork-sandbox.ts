import { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { z } from "zod";
import { webFetchArgs, webSearchArgs } from "../agent-sandbox/web.js";
import { resolveWorkspaceId, serverUrl, workspaceToolHeaders } from "./office-plugin-shared.js";
import { isBrowserTool, requireBrowserNetwork } from "./browser-network-policy.js";
import { nativeTool, nativeToolSignal } from "./native-tool.js";
import { registerAppStateReminders } from "./native-app-state-reminders.js";
import { registerPrimaryContext } from "./native-review-worker.js";
import { nativeHostExecutionActions } from "../agent-sandbox/engine-policy.js";
import { rawHttpInputSchema, rawHttpOutputSchema, rawHttpToolName } from "../agent-sandbox/raw-http-schema.js";
import { usageLimitDetailsSchema } from "../provider-usage-limit.js";

const args = z.object({
  command: z.string().min(1).max(128000).describe("Command to execute using the shell and paths in the latest sandbox-settings reminder."),
  description: z.string().describe("Briefly describe what the command does."),
  workdir: z.string().optional().describe("Optional working directory. With sandboxing on use /workspace or /authorized/N; with it off use an absolute host folder. Omit to use the project directory."),
  skills: z.array(z.string().min(1).max(200)).max(16).optional().describe("Installed skills needed by this command. When sandboxing is on their folders are shared at /skills/0, /skills/1. Project skills follow the project edit permission; skills outside the project are read-only. When off use their host paths."),
  timeout: z.number().int().min(1).max(600000).optional(),
  write: z.boolean().optional().describe("Set true when the command needs to change project files. When sandboxing is on, false makes shared folders read-only. When off, this flag cannot restrict host access. File-change permissions still apply."),
});


const webResult = z.object({ title: z.string(), output: z.string(), metadata: z.record(z.string(), z.unknown()),
  attachments: z.array(z.object({ type: z.literal("file"), mime: z.string(), url: z.string() })).optional(),
}).passthrough();
const shellResult = z.object({ output: z.string(), exitCode: z.number(), truncated: z.boolean(), sandbox: z.enum(["host", "virtual-machine"]) }).passthrough();
const hostTools = new Set(nativeHostExecutionActions);
const webKinds: Array<"fetch" | "search"> = ["fetch", "search"];
const wikiCommandGuidance = "Wiki chats require protected execution. With sandbox off use wiki tools, read and glob. Request Sandbox only if needed.";
const guidance = "Use legalwork_shell, legalwork_webfetch and legalwork_websearch per sandbox-settings. Never bypass execution or network restrictions. Resolve failures through user settings. " + wikiCommandGuidance;

export const LegalWorkSandbox = Plugin.define({
  id: "legalwork.sandbox",
  async setup(ctx) {
    const reminders = await registerAppStateReminders(ctx, {
      topic: "sandbox-settings",
      cleared: "Read the chat's current sandbox settings before running commands.",
      async read(sessionID, directory) {
        try {
          const context = { directory, sessionID };
          const workspace = await resolveWorkspaceId(context, { requireDirectory: true });
          const response = await fetch(`${serverUrl()}/workspace/${encodeURIComponent(workspace)}/sandbox/session/${encodeURIComponent(sessionID)}`, {
            headers: await workspaceToolHeaders(context), signal: AbortSignal.timeout(10000),
          });
          if (!response.ok) return null;
          const state = z.object({ enabled: z.boolean(), networkMode: z.string(), shell: z.string(), platform: z.string(), cwd: z.string(), contentPath: z.string().optional(), enginePath: z.string().optional() }).parse(await response.json());
          const engine = state.enginePath || directory, documents = state.contentPath || directory;
          return [
            `Sandboxing is ${state.enabled ? "on" : "off"}. Shell: ${state.shell} (${state.platform}). Engine directory on host: ${engine}.`,
            `Command default: ${state.cwd === engine ? "engine directory" : state.cwd}. Document workdir on host: ${documents === engine ? "engine directory" : documents}.`,
            "Create .legalwork/scratch/<task>/ in the default command directory. Never create, read, search for or request access to scratch files in system temp. Never request parent folder access for scratch work.",
            "File tools resolve relative paths and attachments in the engine directory. Use absolute host paths for connected files. Save final documents in the configured main project folder unless directed otherwise. Use the document workdir only if no main folder is configured.",
            state.enabled
              ? `Protected Linux, shared folders only. Python 3, Node.js, /authorized/N, /skills/N. Network: ${state.networkMode}. Browser ${state.networkMode === "allow" ? "available" : "disabled, use managed web tools"}.`
              : "Project commands run on the host without sandbox network controls. Wiki chats cannot run commands while sandboxing is off.",
          ].join(" ");
        } catch { return null; }
      },
    });
    await registerPrimaryContext(ctx, event => { event.system.push({ type: "text", text: guidance }); });
    // Commands expand shell interpolation outside the tool catalog. Guard the
    // native shell domain as well, before it can create any host process.
    await ctx.shell.hook("create.before", () => { throw new Error("Use legalwork_shell for command execution."); });
    await ctx.tool.hook("execute.before", async event => {
      if (hostTools.has(event.tool)) throw new Error("Use legalwork_shell, legalwork_webfetch or legalwork_websearch so this chat's execution and network settings are enforced.");
      const input = event.input && typeof event.input === "object" && !Array.isArray(event.input) ? Object.fromEntries(Object.entries(event.input)) : {};
      if (isBrowserTool(event.tool, input)) {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        await requireBrowserNetwork({ sessionID: event.sessionID, directory: session.location.directory });
      }
    });
    await ctx.tool.transform(editor => {
      for (const tool of editor.list()) if (hostTools.has(tool.name) || hostTools.has(tool.id)) editor.remove(tool.id);
      // The patched native executor reserves this ID for built-in fetch and
      // excludes it from both advertised catalogs. Full payload stays private.
      editor.add(nativeTool(ctx, {
        name: rawHttpToolName,
        description: "Internal policy-controlled Code Mode HTTP transport.",
        schema: rawHttpInputSchema, outputSchema: rawHttpOutputSchema, permission: "domain",
        async execute(input, context) {
          if (!context.sessionID || !context.agent || !context.abort) throw new Error("HTTP access requires an active native session and agent identity.");
          const workspace = await resolveWorkspaceId(context, { requireDirectory: true });
          const response = await fetch(`${serverUrl()}/workspace/${encodeURIComponent(workspace)}/sandbox/http`, {
            method: "POST", headers: { ...await workspaceToolHeaders(context), "Content-Type": "application/json" },
            body: JSON.stringify({ ...input, sessionID: context.sessionID, agent: context.agent }), signal: context.abort,
          });
          if (!response.ok) throw new Error(`HTTP access failed (${response.status}): ${await response.text()}`);
          const output = rawHttpOutputSchema.parse(await response.json());
          return { output, content: [], metadata: { method: input.method, url: input.url } };
        },
      }));
      for (const kind of webKinds) {
        const webTool = nativeTool(ctx, {
          name: kind === "fetch" ? "legalwork_webfetch" : "legalwork_websearch",
          description: kind === "fetch" ? "Read a web page using this chat's network setting and web permissions. Approval appears in the chat before contacting the website. Redirects require separate approval." : "Search the web using regional AWS search for paid LegalWork accounts or Exa for free accounts, following this chat's network setting and web permissions. The firm's Model API region policy controls search location. If both EU and US are enabled, the hosted chat model supplies a preference; BYOK or unknown models default to EU. The query is sent only after any required approval. Paid queries must be at most 200 characters; use the default type and livecrawl. Use legalwork_webfetch to read complete source pages.",
          schema: kind === "fetch" ? webFetchArgs : webSearchArgs,
          outputSchema: webResult,
          permission: "domain",
          async execute(input, context) {
            if (!context.sessionID || !context.agent) throw new Error("Web access requires a session and agent identity.");
            const workspace = await resolveWorkspaceId(context, { requireDirectory: true });
            const response = await fetch(`${serverUrl()}/workspace/${encodeURIComponent(workspace)}/sandbox/web`, {
              method: "POST", headers: { ...await workspaceToolHeaders(context), "Content-Type": "application/json" },
              body: JSON.stringify({ ...input, kind, sessionID: context.sessionID, agent: context.agent }), signal: nativeToolSignal(900000, context),
            });
            if (!response.ok) {
              const body = await response.text();
              if (kind === "search" && response.status === 429) {
                let payload: unknown;
                try { payload = JSON.parse(body); } catch { /* Preserve the normal web error. */ }
                const error = z.object({ code: z.literal("web_search_usage_limit"), message: z.string(), details: usageLimitDetailsSchema }).safeParse(payload);
                if (error.success) throw new ToolError({ message: error.data.message,
                  metadata: { legalworkWebSearchUsageLimit: error.data.details } });
              }
              throw new Error(`Web access failed (${response.status}): ${body}`);
            }
            const result = webResult.parse(await response.json());
            return { output: result, metadata: { ...result.metadata, title: result.title },
              content: [{ type: "text", text: result.output }, ...(result.attachments ?? []).map(file => ({ type: file.type, mime: file.mime, uri: file.url }))] };
          },
        });
        // Reuse Settings → Tool Permissions → Web Search for both web tools.
        editor.add({ ...webTool, options: { ...webTool.options, permission: "legalwork_webfetch" } });
      }
      editor.add(nativeTool(ctx, {
        name: "legalwork_shell",
        description: "Execute commands using this chat's sandbox setting and the user's shell and file permissions. Supply both command and description. With sandboxing on, Linux commands have isolated files and controlled network access, with no host fallback. In project chats with sandboxing off, commands use the local shell and host paths. " + wikiCommandGuidance,
        schema: args,
        outputSchema: shellResult,
        permission: "domain",
        async execute(input, context) {
          if (!context.sessionID || !context.agent) throw new Error("Sandbox execution requires a session and agent identity.");
          const workspace = await resolveWorkspaceId(context, { requireDirectory: true });
          const response = await fetch(`${serverUrl()}/workspace/${encodeURIComponent(workspace)}/sandbox/execute`, {
            method: "POST", headers: { ...await workspaceToolHeaders(context), "Content-Type": "application/json" },
            body: JSON.stringify({ command: input.command, description: input.description, workdir: input.workdir, skills: input.skills, write: input.write ?? false,
              timeoutMs: input.timeout ?? 120000, agent: context.agent, sessionID: context.sessionID }), signal: nativeToolSignal(900000, context),
          });
          if (!response.ok) throw new Error(`Command execution failed (${response.status}): ${await response.text()}`);
          const result = shellResult.parse(await response.json());
          return { content: result.output, output: result, metadata: { title: input.description, exit: result.exitCode, truncated: result.truncated, sandbox: result.sandbox } };
        },
      }));
    });
    return reminders;
  },
});
export default LegalWorkSandbox;
