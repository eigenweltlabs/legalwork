import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import common from "./legalwork-plugins-common.js";
import mandatory from "./legalwork-plugins-mandatory.js";
import mandatoryTail from "./legalwork-plugins-mandatory-tail.js";
import sandboxRunner from "./legalwork-plugins-sandbox.js";
import { combinedPlugin, combinedPluginFailures } from "./combined-plugins.js";

/** Separate bundles in the engine's configured order: the shared document, then the mandatory list (duplicates load once). */
const SHARED = ["legalwork-extensions-preview", "legalwork-capabilities-knowledge", "legalwork-legalmemory-knowledge", "legalwork-anthropic-adaptive-thinking",
  "legalwork-anthropic-tool-schema", "legalwork-openai-tool-call-ids", "legalwork-word-tools", "legalwork-excel-tools", "legalwork-powerpoint-tools",
  "legalwork-benchmark-tools", "legalwork-skill-tools", "legalwork-storage-tools", "legalwork-task-tools", "legalwork-calendar-tools", "legalwork-support-tools",
  "legalwork-draft-tools", "legalwork-scheduled-task-tools", "legalwork-assistant-tools", "legalwork-project-tools", "legalwork-tool-output",
  "legalwork-tool-recovery", "legalwork-review-tools", "legalwork-wiki-tools", "legalwork-org-policy-guard"];

let root = "", settingsPath = "", server: ReturnType<typeof Bun.serve> | undefined;
const previous = { url: process.env.LEGALWORK_SERVER_URL, token: process.env.LEGALWORK_SERVER_TOKEN };
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "legalwork-combined-"));
  const directory = join(root, "Matter");
  settingsPath = join(root, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ version: 2, sharedConfiguration: {}, workspaces: { ws_matter: {
    directory, configuration: {}, providerActivation: {}, projectPermissionApprovals: [] } } }));
  // The server's answers that plugins read while they start (workspace list, agent definitions).
  server = Bun.serve({ port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/workspaces") return Response.json({ items: [{ id: "ws_matter", path: directory }] });
    if (path.endsWith("/commands/definitions")) return Response.json({ commands: { "fixture-review": { template: "Review $ARGUMENTS", description: "Synthetic command" } } });
    if (path === "/assistant") return Response.json({ workspace: null });
    if (path === "/assistant/settings/context") return Response.json({ context: "" });
    if (path.endsWith("/agents/definitions")) return Response.json({ watchRoots: [], documents: [{ agents: { legalwork: { mode: "primary", system: "Synthetic LegalWork agent prompt" } } }] });
    return Response.json({ ok: true, items: [] });
  } });
  process.env.LEGALWORK_SERVER_URL = server.url.origin; process.env.LEGALWORK_SERVER_TOKEN = "fixture-token";
});
afterAll(async () => {
  server?.stop(true); await rm(root, { recursive: true, force: true });
  if (previous.url === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = previous.url;
  if (previous.token === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = previous.token;
});

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "undefined").digest("hex").slice(0, 16);

/** An engine stand-in that records every registration a plugin makes, in order. */
function recordingEngine(directory: string) {
  const log: string[] = [];
  /** Registrations of the separate plugin being started, for the engine's disposal on failure. */
  let current: Array<{ dispose: () => Promise<void> }> = [];
  const registration = () => { const value = { dispose: async () => { log.push("dispose"); } }; current.push(value); return value; };
  const draft = () => ({ permissions: [], request: { headers: {}, body: {} }, models: new Map(), enabled: true });
  /** A permissive editor: every member is callable and has members itself; calls are logged. */
  const editor = (domain: string, path = ""): unknown => new Proxy(function editorMember() {}, {
    get(_target, key) {
      if (key === "then" || typeof key !== "string") return undefined;
      return editor(domain, path ? `${path}.${key}` : key);
    },
    apply(_target, _this, args: unknown[]) {
      const key = path.split(".").at(-1);
      if (path === "add" && domain === "tool") {
        const info = args[0] as { name: string; description?: string; input?: unknown; output?: unknown; options?: unknown };
        log.push(`tool.add ${info.name} description=${digest(info.description)} input=${digest(info.input)} output=${digest(info.output)} options=${digest(info.options)}`);
        return undefined;
      }
      if (key === "list" || key === "keys") return [];
      if (key === "get") return undefined;
      if (key === "update" && typeof args.at(-1) === "function") {
        const value = draft(); (args.at(-1) as (value: unknown) => void)(value);
        log.push(`${domain}.${path} ${digest(args.slice(0, -1))} ${digest(value)}`);
        return undefined;
      }
      log.push(`${domain}.editor.${path} ${digest(args)}`);
      return undefined;
    },
  });
  const domain = (name: string): unknown => new Proxy({}, { get(_target, key) {
    if (key === "then") return undefined;
    return (...args: unknown[]) => {
      const label = `${name}.${String(key)}`;
      if (key === "hook") { log.push(`${label} ${String(args[0])}`); return Promise.resolve(registration()); }
      if (key === "transform") { log.push(label); (args[0] as (editor: unknown) => void)(editor(name)); return Promise.resolve(registration()); }
      if (key === "register") { log.push(`${label} ${digest(args[0])}`); return Promise.resolve(registration()); }
      if (key === "subscribe") return new ReadableStream({ start() {} });
      if (key === "get") return Promise.resolve({ id: "ses_fixture", agent: "legalwork", location: { directory }, metadata: {} });
      if (key === "list") return Promise.resolve(name === "tool" ? [] : { data: [] });
      log.push(`${label} ${digest(args)}`);
      return Promise.resolve({});
    };
  } });
  const domains = new Map<string, unknown>();
  // Like the engine: one location object for all plugins of a location load.
  const location = { directory };
  const ctxFor = (options: Record<string, unknown>) => new Proxy({}, { get(_target, key) {
    if (key === "options") return options;
    if (key === "location") return location;
    if (typeof key !== "string") return undefined;
    if (!domains.has(key)) domains.set(key, domain(key));
    return domains.get(key);
  } }) as Plugin.Context;
  return { log, ctxFor, begin: () => { current = []; }, failed: async () => { for (const value of current.reverse()) await value.dispose(); current = []; } };
}

const cleanups: Array<() => unknown> = [];
/** Starts one engine plugin. A separate plugin that throws has its registrations disposed by the engine;
 * a combined plugin does that itself and reports on stderr. Both end up as the same log lines. */
async function start(engine: ReturnType<typeof recordingEngine>, plugin: Plugin.Plugin, options: Record<string, unknown> = {}) {
  if (!("setup" in plugin) || typeof plugin.setup !== "function") return;
  engine.begin();
  const report = console.error;
  console.error = (...args: unknown[]) => { const match = /^\[[^\]]+\] (\S+) failed to start: ([\s\S]*)$/.exec(String(args[0])); if (match) engine.log.push(`failed ${match[1]}: ${match[2]}`); else report(...args); };
  try { const cleanup = await plugin.setup(engine.ctxFor(options)); if (typeof cleanup === "function") cleanups.push(cleanup); }
  catch (error) { await engine.failed(); engine.log.push(`failed ${plugin.id}: ${error instanceof Error ? error.message : String(error)}`); }
  finally { console.error = report; }
}
async function stopAll() { for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => {}); }

function mandatoryLists(sandbox: boolean) {
  return {
    head: [
      { id: "legalwork.costs", options: { settingsPath, directory: join(root, "gateway-costs") } },
      { id: "legalwork.project-admission", options: { registryPath: join(root, "registry.json"), protectedHostExecution: sandbox } },
      { id: "legalwork.product-scope" }, { id: "legalwork.content-digest" }, { id: "legalwork.history-images" },
    ],
    tail: [
      { id: "legalwork.tool-image-originals" }, { id: "legalwork.managed-config", options: { settingsPath, agentDefinitions: true } },
      { id: "legalwork.model-catalog", options: { connectionProviders: {}, azureCatalogPath: join(root, "catalog.json") } },
      { id: "legalwork.commands", options: { settingsPath } }, { id: "legalwork.org-policy-guard" },
      ...(sandbox ? [{ id: "legalwork.sandbox" }] : []),
      { id: "legalwork.legalmemory-access", options: { settingsPath } },
    ],
  };
}

const moduleFiles: Record<string, string> = { "legalwork.costs": "legalwork-costs", "legalwork.project-admission": "legalwork-project-admission",
  "legalwork.product-scope": "legalwork-product-scope", "legalwork.content-digest": "legalwork-digest-tools", "legalwork.history-images": "legalwork-history-image-tools",
  "legalwork.tool-image-originals": "legalwork-tool-image-originals", "legalwork.managed-config": "legalwork-managed-config", "legalwork.model-catalog": "legalwork-model-catalog",
  "legalwork.commands": "legalwork-commands", "legalwork.org-policy-guard": "legalwork-org-policy-guard", "legalwork.sandbox": "legalwork-sandbox",
  "legalwork.legalmemory-access": "legalwork-legalmemory" };
const load = async (file: string): Promise<Plugin.Plugin> => (await import(`./${file}.js`) as { default: Plugin.Plugin }).default;

for (const sandbox of [false, true]) {
  test(`the combined plugins register exactly what the separate bundles registered, in the same order${sandbox ? " (protected execution on)" : ""}`, async () => {
    const lists = mandatoryLists(sandbox);
    // Separate engine plugins, as configured before (the engine starts a package configured twice once).
    const separate = recordingEngine(join(root, "Matter"));
    const startedIds = new Set<string>();
    for (const file of [...SHARED, ...(sandbox ? ["legalwork-sandbox"] : [])]) { const plugin = await load(file); startedIds.add(plugin.id); await start(separate, plugin); }
    for (const entry of [...lists.head, ...lists.tail]) {
      if (startedIds.has(entry.id)) continue;
      startedIds.add(entry.id);
      await start(separate, await load(moduleFiles[entry.id]!), entry.options ?? {});
    }
    // Combined engine plugins, as configured now.
    const combined = recordingEngine(join(root, "Matter"));
    await start(combined, common);
    if (sandbox) await start(combined, sandboxRunner);
    await start(combined, mandatory, { plugins: lists.head });
    await start(combined, mandatoryTail, { plugins: lists.tail });

    const registered = { separate: [...separate.log], combined: [...combined.log] };
    await stopAll();
    expect(registered.combined).toEqual(registered.separate);
    expect(separate.log.filter(line => line.startsWith("tool.add")).length).toBeGreaterThan(100);
    expect(separate.log.some(line => line.startsWith(`agent.update ${digest(["legalwork"])}`))).toBe(true);
    expect(separate.log.filter(line => line.startsWith("failed"))).toEqual([]);
    // The sandbox tools are registered once although the mandatory list repeats the plugin.
    if (sandbox) expect(combined.log.filter(line => line.startsWith("tool.add legalwork_shell ")).length).toBe(1);
  }, 60_000);
}

test("a plugin that throws while starting is reported, its registrations are disposed and the others still start", async () => {
  const engine = recordingEngine(join(root, "Matter"));
  const failing: Plugin.Plugin = { id: "fixture.failing", async setup(ctx) { await ctx.session.hook("prompt", () => {}); throw new Error("fixture failure"); } };
  const working: Plugin.Plugin = { id: "fixture.working", async setup(ctx) { await ctx.session.hook("context", () => {}); } };
  await start(engine, combinedPlugin("fixture.combined", [failing, working]));
  const registered = [...engine.log];
  await stopAll();
  expect(registered).toEqual(["session.hook prompt", "dispose", "failed fixture.failing: fixture failure", "session.hook context"]);
  expect(combinedPluginFailures().at(-1)).toMatchObject({ id: "fixture.failing", message: "fixture failure" });
});

test("a guard repeated in two combined plugins starts once per location load, and again when the location loads again before the old load is disposed", async () => {
  let starts = 0;
  const guard: Plugin.Plugin = { id: "fixture.guard", async setup() { starts++; } };
  const load = recordingEngine(join(root, "Reloaded"));
  await start(load, combinedPlugin("fixture.first", [guard]));
  await start(load, combinedPlugin("fixture.second", [guard]));
  expect(starts).toBe(1);
  // The engine creates a new location object when it loads the folder again.
  await start(recordingEngine(join(root, "Reloaded")), combinedPlugin("fixture.first", [guard]));
  expect(starts).toBe(2);
  await stopAll();
});
