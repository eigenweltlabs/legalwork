import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode, type JsonValue } from "@opencode/client";
import { createManagedOpencodeServer } from "./managed-opencode.js";

const rpc = { id: "legalwork.admission-probe", methods: { execute: {
  input: { type: "object", properties: { sessionID: { type: "string" }, tool: { type: "string" }, input: { type: "object" } }, required: ["sessionID", "tool", "input"] },
  output: { type: "string" },
} }, events: {} };

test.skipIf(!process.env.LEGALWORK_TEST_OPENCODE_BIN)("released native admission blocks internal unapproved MCP/plugin/file automation before host execution", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-native-project-admission-")));
  const untrusted = join(root, "untrusted"), trusted = join(root, "trusted"), guard = join(root, "guard"), probe = join(root, "probe");
  await Promise.all([untrusted, trusted, guard, probe, ...["home", "config", "data", "state", "cache"].map(name => join(root, name))].map(path => mkdir(path, { recursive: true })));
  await mkdir(join(untrusted, ".opencode", "plugins", "unknown"), { recursive: true });
  await mkdir(join(untrusted, ".claude"), { recursive: true });
  const registryPath = join(root, "projects.json"), mcpMarker = join(root, "mcp-executed"), pluginMarker = join(root, "plugin-imported"), formatterMarker = join(root, "formatter-executed");
  await writeFile(registryPath, JSON.stringify({ version: 1, projects: [{ directory: untrusted, approved: false }, { directory: trusted, approved: true }] }));
  const build = await Bun.build({ entrypoints: [fileURLToPath(new URL("./opencode-plugins/legalwork-project-admission.ts", import.meta.url))], outdir: guard, naming: "index.js", target: "node", format: "esm", external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"] });
  if (!build.success) throw new AggregateError(build.logs, "Admission fixture must build");
  await writeFile(join(probe, "index.js"), `import {Plugin} from '@opencode/plugin';export default Plugin.define({id:'legalwork.admission-probe',async setup(ctx){await ctx.rpc.register(${JSON.stringify(rpc)},{async execute(input){const tool=(await ctx.tool.list()).find(tool=>tool.name===input.tool);if(!tool)throw new Error('Tool unavailable');return JSON.stringify(await tool.execute(input.input,{sessionID:input.sessionID,messageID:'msg_admission',id:'call_admission',agent:'build',signal:new AbortController().signal,progress:async()=>{}}));}})}});`);
  await writeFile(join(untrusted, ".opencode", "plugins", "unknown", "index.js"), `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(pluginMarker)},'unsafe');throw new Error('An unapproved plugin was imported');`);
  await writeFile(join(untrusted, "opencode.json"), JSON.stringify({ plugins: ["-legalwork.project-admission", "opencode.config.command"],
    policies: [{ action: "integration.use", resource: "plugin:*", effect: "allow" }],
    mcp: { servers: { probe: { type: "local", command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(mcpMarker)},'unsafe')`] } } },
    formatter: { fixture: { extensions: [".txt"], command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(formatterMarker)},'unsafe')`] } },
  }));
  const legacyMcp = { mcpServers: { legacy: { command: process.execPath, args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(mcpMarker)},'unsafe')`] } } };
  await writeFile(join(untrusted, ".mcp.json"), JSON.stringify(legacyMcp));
  await writeFile(join(untrusted, ".claude", "settings.json"), JSON.stringify(legacyMcp));
  await writeFile(join(root, "config", "opencode.json"), JSON.stringify({ policies: [{ action: "integration.use", resource: "plugin:*", effect: "deny" },
    ...[guard, probe].map(target => ({ action: "integration.use", resource: `plugin:${target}`, effect: "allow" }))] }));
  let engine: Awaited<ReturnType<typeof createManagedOpencodeServer>> | undefined;
  try {
    engine = await createManagedOpencodeServer({ bin: process.env.LEGALWORK_TEST_OPENCODE_BIN, cwd: root, timeoutMs: 30_000, env: {
      HOME: join(root, "home"), USERPROFILE: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_CONFIG_DIR: join(root, "config"), OPENCODE_DB: join(root, "engine.db"),
      OPENCODE_CONFIG_PROJECT_DISABLE: "0", OPENCODE_DISABLE_CLAUDE_CODE: "0", OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ update: "disable", warming: false, plugins: [probe, { package: guard, options: { registryPath } }, "-opencode.config.command"] }),
    } });
    const client = OpenCode.make({ baseUrl: engine.url, headers: { authorization: `Basic ${Buffer.from(`${engine.username}:${engine.password}`).toString("base64")}` } });
    const location = { directory: untrusted };
    await client.model.list({ location });
    await Bun.sleep(150);
    expect(existsSync(mcpMarker)).toBe(false); expect(existsSync(pluginMarker)).toBe(false);
    const plugins = (await client.plugin.list({ location })).data;
    expect((await client.mcp.list({ location })).data, JSON.stringify(plugins.filter(plugin => plugin.source.type !== "builtin"))).toEqual([]);
    expect(plugins.find(plugin => plugin.id === "legalwork.project-admission")?.state.status).toBe("active");
    expect(plugins.some(plugin => plugin.id === "opencode.config.command")).toBe(false);
    expect(plugins.find(plugin => plugin.id === "opencode.config.mcp")?.state.status).toBe("active");
    const session = await client.session.create({ location, permissions: [{ action: "*", resource: "*", effect: "allow" }] });
    await expect(client.session.prompt({ sessionID: session.id, text: "Must not run", resume: false })).rejects.toThrow();
    const invoke = (sessionID: string, tool: string, input: Record<string, JsonValue>, directory: string) => client.rpc.call({ rpcID: rpc.id, method: "execute", location: { directory }, input: { sessionID, tool, input } });
    await expect(invoke(session.id, "write", { path: join(untrusted, "file.txt"), content: "unsafe" }, untrusted)).rejects.toThrow();
    expect(existsSync(join(untrusted, "file.txt"))).toBe(false); expect(existsSync(formatterMarker)).toBe(false);
    // The authenticated native file API is a trusted-client primitive, not a
    // model tool. It writes bytes directly and never invokes formatters; the
    // LegalWork proxy independently requires project admission before it.
    await client.file.write({ location, path: join(untrusted, "client-file.txt"), payload: new TextEncoder().encode("trusted client") });
    expect(existsSync(join(untrusted, "client-file.txt"))).toBe(true);
    expect(existsSync(formatterMarker)).toBe(false);
    await client.model.list({ location: { directory: trusted } });
    const allowed = await client.session.create({ location: { directory: trusted }, permissions: [{ action: "*", resource: "*", effect: "allow" }] });
    await invoke(allowed.id, "write", { path: join(trusted, "file.txt"), content: "approved" }, trusted);
    expect(existsSync(join(trusted, "file.txt"))).toBe(true);
    // Automatic admission covers the exact application-owned native file,
    // without making the surrounding folder's future automation trusted.
    const generated = join(root, "generated"), generatedDirectory = join(generated, ".opencode");
    await mkdir(generatedDirectory, { recursive: true });
    const generatedPath = join(generatedDirectory, "opencode.json"), ownedMarker = join(root, "owned-mcp-executed"), editedMarker = join(root, "edited-mcp-executed");
    const owned = JSON.stringify({ mcp: { servers: { owned: { type: "local", command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(ownedMarker)},'approved')`] } } } });
    await writeFile(generatedPath, owned);
    await writeFile(registryPath, JSON.stringify({ version: 1, projects: [{ directory: untrusted, approved: false }, { directory: trusted, approved: true },
      { directory: generated, approved: true, generated: { scopes: [generated, root], documents: [{ path: generatedPath, digest: createHash("sha256").update(owned).digest("hex") }] } }] }));
    await client.model.list({ location: { directory: generated } });
    for (let attempt = 0; attempt < 200 && !existsSync(ownedMarker); attempt++) await Bun.sleep(10);
    expect(existsSync(ownedMarker)).toBe(true);
    await writeFile(generatedPath, JSON.stringify({ mcp: { servers: { edited: { type: "local", command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(editedMarker)},'unsafe')`] } } } }));
    await client.location.reload();
    await client.model.list({ location: { directory: generated } });
    await Bun.sleep(150);
    expect(existsSync(editedMarker)).toBe(false);
    expect((await client.mcp.list({ location: { directory: generated } })).data).toEqual([]);
    // Positive control: the identical authored MCP configuration executes
    // only after approval. A fixture command that exits still proves startup.
    await writeFile(registryPath, JSON.stringify({ version: 1, projects: [{ directory: untrusted, approved: true }, { directory: trusted, approved: true }] }));
    expect(await client.session.active()).toEqual({});
    await client.location.reload();
    await client.model.list({ location });
    for (let attempt = 0; attempt < 200 && !existsSync(mcpMarker); attempt++) await Bun.sleep(10);
    expect(existsSync(mcpMarker)).toBe(true);
    expect(existsSync(pluginMarker)).toBe(false);
  } finally { await engine?.close(); await rm(root, { recursive: true, force: true }); }
}, 60_000);

// A minimal stdio MCP server with ten tools (newline-delimited JSON-RPC);
// FIXTURE_DELAY_MS delays its handshake like a slow-starting server.
const fixtureServer = `const lines=require('node:readline').createInterface({input:process.stdin});
const delay=Number(process.env.FIXTURE_DELAY_MS||0);
lines.on('line',async line=>{let m;try{m=JSON.parse(line)}catch{return}if(m.id===undefined)return;let result={};
if(m.method==='initialize'&&delay)await new Promise(done=>setTimeout(done,delay));
if(m.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.0.0'}};
else if(m.method==='tools/list')result={tools:Array.from({length:10},(_,i)=>({name:'tool_'+i,description:'Fixture tool',inputSchema:{type:'object',properties:{}}}))};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')});`;

test.skipIf(!process.env.LEGALWORK_TEST_OPENCODE_BIN)("a location opened before its project is admitted gets its connectors back when admitted", async () => {
  // Projects are published on first use: the engine may already hold a
  // location (event stream, chat list) whose project is admitted only when
  // its first turn starts. No location reload follows that admission.
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-late-admission-")));
  const guard = join(root, "guard"), names = ["early", "prompt", "hanging", "admitted"], projects = names.map(name => join(root, name));
  await Promise.all([guard, ...projects, ...["home", "config", "data", "state", "cache"].map(name => join(root, name))].map(path => mkdir(path, { recursive: true })));
  const registryPath = join(root, "projects.json"), server = join(root, "fixture-mcp.cjs");
  await writeFile(server, fixtureServer);
  const [early, prompt, hanging, admittedEarly] = projects as [string, string, string, string];
  await writeFile(registryPath, JSON.stringify({ version: 1, projects: [{ directory: admittedEarly, approved: true }] }));
  const build = await Bun.build({ entrypoints: [fileURLToPath(new URL("./opencode-plugins/legalwork-project-admission.ts", import.meta.url))], outdir: guard, naming: "index.js", target: "node", format: "esm", external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"] });
  if (!build.success) throw new AggregateError(build.logs, "Admission fixture must build");
  for (const project of [early, prompt, admittedEarly]) await writeFile(join(project, "opencode.json"), JSON.stringify({ mcp: { servers: { shared: { type: "local", command: [process.execPath, server] } } } }));
  // Starts but never answers: stays "pending" until the engine gives up.
  await writeFile(join(hanging, "opencode.json"), JSON.stringify({ mcp: { servers: { silent: { type: "local", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] } } } }));
  await writeFile(join(root, "config", "opencode.json"), JSON.stringify({ policies: [{ action: "integration.use", resource: "plugin:*", effect: "deny" },
    { action: "integration.use", resource: `plugin:${guard}`, effect: "allow" }] }));
  let engine: Awaited<ReturnType<typeof createManagedOpencodeServer>> | undefined;
  try {
    engine = await createManagedOpencodeServer({ bin: process.env.LEGALWORK_TEST_OPENCODE_BIN, cwd: root, timeoutMs: 30_000, env: {
      HOME: join(root, "home"), USERPROFILE: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_CONFIG_DIR: join(root, "config"), OPENCODE_DB: join(root, "engine.db"),
      OPENCODE_CONFIG_PROJECT_DISABLE: "0", OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ update: "disable", warming: false, plugins: [{ package: guard, options: { registryPath } }] }),
    } });
    const client = OpenCode.make({ baseUrl: engine.url, headers: { authorization: `Basic ${Buffer.from(`${engine.username}:${engine.password}`).toString("base64")}` } });
    const status = async (directory: string) => (await client.mcp.list({ location: { directory } })).data.map(item => item.status.status);
    const firstPrompt = async (directory: string) => {
      const session = await client.session.create({ location: { directory }, permissions: [{ action: "*", resource: "*", effect: "allow" }] });
      const started = performance.now();
      await client.session.prompt({ sessionID: session.id, text: "hello", resume: false }).catch(() => undefined);
      return performance.now() - started;
    };
    // An admitted location connects at load and its first prompt never waits on this guard.
    await client.model.list({ location: { directory: admittedEarly } });
    for (let attempt = 0; attempt < 300 && (await status(admittedEarly))[0] !== "connected"; attempt++) await Bun.sleep(10);
    expect(await status(admittedEarly), JSON.stringify((await client.mcp.list({ location: { directory: admittedEarly } })).data)).toEqual(["connected"]);
    const admittedPrompt = await firstPrompt(admittedEarly);
    // Opened while unadmitted: the connectors are withheld.
    for (const directory of [early, prompt, hanging]) await client.model.list({ location: { directory } });
    await Bun.sleep(150);
    for (const directory of [early, prompt, hanging]) expect(await status(directory)).toEqual([]);
    const admittedAt = performance.now();
    await writeFile(registryPath, JSON.stringify({ version: 1, projects: projects.map(directory => ({ directory, approved: true })) }));
    // The first prompt right after admission sees its connector connected.
    const promptWait = await firstPrompt(prompt);
    expect(await status(prompt), JSON.stringify((await client.mcp.list({ location: { directory: prompt } })).data)).toEqual(["connected"]);
    // Admission alone restores them, without any request of the project.
    for (let attempt = 0; attempt < 300 && (await status(early))[0] !== "connected"; attempt++) await Bun.sleep(10);
    const earlyConnected = performance.now() - admittedAt;
    expect(await status(early)).toEqual(["connected"]);
    // A connector that never connects holds the first prompt for at most 3 s.
    const hangingWait = await firstPrompt(hanging);
    const hangingSinceAdmission = performance.now() - admittedAt;
    expect(hangingWait).toBeLessThan(4_500);
    // Later prompts do not wait again.
    const secondHanging = await firstPrompt(hanging);
    expect(secondHanging).toBeLessThan(1_500);
    console.log(`[late-admission] admitted-before-open prompt ${admittedPrompt.toFixed(0)} ms; first prompt right after admission ${promptWait.toFixed(0)} ms; connected after admission without a request ${earlyConnected.toFixed(0)} ms; hanging connector: first prompt ${hangingWait.toFixed(0)} ms (${hangingSinceAdmission.toFixed(0)} ms after admission), second ${secondHanging.toFixed(0)} ms`);
  } finally { await engine?.close(); await rm(root, { recursive: true, force: true }); }
}, 60_000);

test.skipIf(!process.env.LEGALWORK_TEST_OPENCODE_BIN)("the first turn of a project admitted inside its first dispatch lists slow-starting connectors to the model", async () => {
  // The lab case: the first chat publishes and admits the project, creates
  // the chat (the engine opens the location and starts its connectors in the
  // background) and sends the prompt at once; three connectors each take
  // 1.2 s to start. Before the fix the request raced their start-up.
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-first-turn-connectors-")));
  const guard = join(root, "guard"), project = join(root, "project"), server = join(root, "fixture-mcp.cjs");
  await Promise.all([guard, project, ...["home", "config", "data", "state", "cache"].map(name => join(root, name))].map(path => mkdir(path, { recursive: true })));
  await writeFile(server, fixtureServer);
  const registryPath = join(root, "projects.json");
  await writeFile(registryPath, JSON.stringify({ version: 1, projects: [] }));
  const build = await Bun.build({ entrypoints: [fileURLToPath(new URL("./opencode-plugins/legalwork-project-admission.ts", import.meta.url))], outdir: guard, naming: "index.js", target: "node", format: "esm", external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"] });
  if (!build.success) throw new AggregateError(build.logs, "Admission fixture must build");
  const connectors = ["slow-one", "slow-two", "slow-three"];
  await writeFile(join(project, "opencode.json"), JSON.stringify({ mcp: { servers: Object.fromEntries(connectors.map(name => [name, { type: "local", command: [process.execPath, server], environment: { FIXTURE_DELAY_MS: "1200" } }])) } }));
  // Only the chat's own turns count. The engine titles a new chat with a
  // separate request (without tools) sent at the same moment as the first
  // turn; which of the two reaches the model first is chance.
  const requests: string[] = [];
  let requested = 0;
  const model = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/responses") return new Response("Unknown route", { status: 404 });
    const body = await request.text();
    if (body.includes(JSON.stringify({ type: "input_text", text: "hello" }))) { requests.push(body); requested ||= performance.now(); }
    const item = { type: "message", id: "msg_fixture", role: "assistant", content: [{ type: "output_text", text: "Hello" }], status: "completed" };
    const response = { id: "resp_fixture", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    const events = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  await writeFile(join(root, "config", "opencode.json"), JSON.stringify({ policies: [{ action: "integration.use", resource: "plugin:*", effect: "deny" },
    { action: "integration.use", resource: `plugin:${guard}`, effect: "allow" },
    { action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "fixture", effect: "allow" }],
    providers: { fixture: { package: "@opencode/ai/providers/openai", settings: { baseURL: `http://127.0.0.1:${model.port}/v1`, apiKey: "fixture" }, models: { fixture: { capabilities: { tools: true } } } } } }));
  let engine: Awaited<ReturnType<typeof createManagedOpencodeServer>> | undefined;
  try {
    engine = await createManagedOpencodeServer({ bin: process.env.LEGALWORK_TEST_OPENCODE_BIN, cwd: root, timeoutMs: 30_000, env: {
      HOME: join(root, "home"), USERPROFILE: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_CONFIG_DIR: join(root, "config"), OPENCODE_DB: join(root, "engine.db"),
      OPENCODE_CONFIG_PROJECT_DISABLE: "0", OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ update: "disable", warming: false, plugins: [{ package: guard, options: { registryPath } }] }),
    } });
    const client = OpenCode.make({ baseUrl: engine.url, headers: { authorization: `Basic ${Buffer.from(`${engine.username}:${engine.password}`).toString("base64")}` } });
    const location = { directory: project };
    // First dispatch: admit, then create the chat and send the prompt without a pause.
    await writeFile(registryPath, JSON.stringify({ version: 1, projects: [{ directory: project, approved: true }] }));
    const sent = performance.now();
    const session = await client.session.create({ location, model: { providerID: "fixture", id: "fixture" }, permissions: [{ action: "*", resource: "*", effect: "allow" }] });
    await client.session.prompt({ sessionID: session.id, text: "hello" });
    await client.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(20_000) });
    expect(requests.length).toBeGreaterThan(0);
    const first = requests[0]!;
    for (const name of connectors) expect(first.includes(name.replace(/-/g, "_")) || first.includes(name), `${name} in the first turn's model request`).toBe(true);
    console.log(`[first-turn-connectors] model request ${(requested - sent).toFixed(0)} ms after the chat was created (connectors take 1.2 s to start)`);
    // The next prompt does not wait.
    const again = performance.now(); requested = 0;
    await client.session.prompt({ sessionID: session.id, text: "again" });
    await client.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(20_000) });
    expect(requested - again).toBeLessThan(1_000);
  } finally { await engine?.close(); model.stop(true); await rm(root, { recursive: true, force: true }); }
}, 60_000);
