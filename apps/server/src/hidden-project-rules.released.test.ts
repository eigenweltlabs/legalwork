import { waitForNativeLocation } from "./native-mcp.test-support.js";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode, type JsonValue } from "@opencode/client";
import { z } from "zod";
import { createManagedOpencodeServer } from "./managed-opencode.js";
import { managedSettingsRpc } from "./managed-engine-settings.js";
import { legalworkMandatoryRuntimeConfigContent, legalworkRuntimeConfigFilePath, writeLegalworkRuntimeConfigFile } from "./legalwork-runtime-config.js";
import { orgPolicyEngineDir } from "./org-policy-engine.js";
import { closeRuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import { startServer } from "./server.js";
import { activeCaptureProfile, timekeepingPreset } from "./time-capture/profile.js";
import { ensureWikiAgentToken } from "./wiki/agent-access.js";
import type { ServerConfig } from "./types.js";

/**
 * The engine's plug-ins sign in to the server with the shared token. That token cannot see a Timekeeping
 * project or a wiki that is not shared, so the settings plug-in used to stop while loading in such a
 * project: the engine then ran it with its stock agents and without LegalWork's file rules, and every
 * settings refresh was refused ("RPC is unavailable"), which the server retried for half an hour.
 */
const binary = process.env.LEGALWORK_TEST_OPENCODE_BIN;
const rpc = { id: "fixture.hidden-project", methods: { run: {
  input: { type: "object", properties: { sessionID: { type: "string" }, agent: { type: "string" }, tool: { type: "string" }, input: { type: "object" } }, required: ["sessionID", "agent", "tool", "input"] },
  output: { type: "string" },
} }, events: {} };
const failureSchema = z.array(z.object({ id: z.string(), directory: z.string(), message: z.string() }));

async function engineWithHiddenProjects(git: boolean, timekeepingAccount: (active: string) => string) {
  // Outside the checkout: native file tools treat the surrounding Git worktree as internal.
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-hidden-project-")));
  const previous = { ...process.env }, a = join(root, "a"), timekeeping = join(root, "timekeeping");
  const library = join(root, "library", "opencode"), fixture = join(library, "plugins", "hidden-project");
  process.env.LEGALWORK_RUNTIME_DB = join(root, "runtime.sqlite");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  process.env.LEGALWORK_DATA_DIR = join(root, "data-dir");
  process.env.XDG_CONFIG_HOME = join(root, "library");
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "fixture", hostToken: "fixture-host", configPath: join(root, "private", "server.json"),
    managedEngineStorageDirectory: join(root, "private"), engineConfigurationMode: "native-project", engineProjectTrustRequired: true,
    workspaces: [{ id: "a", name: "Matter", path: a, preset: "starter", workspaceType: "local" }], authorizedRoots: [root],
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], readOnly: false,
    startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  let server: Awaited<ReturnType<typeof startServer>> | undefined, engine: Awaited<ReturnType<typeof createManagedOpencodeServer>> | undefined;
  const close = async () => {
    await engine?.close(); await server?.stop(); await closeRuntimeOpencodeConfig(config);
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  };
  try {
    for (const directory of [a, timekeeping, fixture]) await mkdir(directory, { recursive: true });
    if (git) {
      const init = Bun.spawn(["git", "init", "--quiet", root], { stdout: "pipe", stderr: "pipe" });
      expect(await init.exited).toBe(0);
      const commit = Bun.spawn(["git", "-C", root, "-c", "user.name=LegalWork fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "--quiet", "-m", "Fixture"], { stdout: "pipe", stderr: "pipe" });
      expect(await commit.exited).toBe(0);
    }
    await writeFile(join(fixture, "index.js"), `import {Plugin} from '@opencode/plugin';
      export default Plugin.define({id:'fixture.hidden-project',async setup(ctx){const outcomes=new Map();
        await ctx.rpc.register(${JSON.stringify(rpc)},{async run(input){
          if(input.tool==='failures')return JSON.stringify(Reflect.get(globalThis,Symbol.for('legalwork.plugins.combined-failures.v1'))||[]);
          if(input.tool==='result')return outcomes.get(input.sessionID)||'pending';
          const tool=(await ctx.tool.list()).find(tool=>tool.name===input.tool);
          if(!tool)throw new Error('Missing file tool');
          outcomes.set(input.sessionID,'pending');
          void tool.execute(input.input,{sessionID:input.sessionID,agent:input.agent,messageID:'msg_hidden_project',id:'call_hidden_project',signal:new AbortController().signal,progress:async()=>{}})
            .then(value=>outcomes.set(input.sessionID,'done: '+JSON.stringify(value)),error=>outcomes.set(input.sessionID,'refused: '+String(error)));
          return 'started';
        }})}});`);
    const active = (await activeCaptureProfile(config)).profileId;
    config.workspaces.push({ id: "timekeeping", name: "Timekeeping", path: timekeeping, preset: timekeepingPreset(timekeepingAccount(active)), workspaceType: "local" });
    server = await startServer(config);
    const base = `http://127.0.0.1:${server.port}`;
    // A wiki that is not shared belongs to its owner alone, like the Timekeeping project.
    const created = await fetch(`${base}/wikis`, { method: "POST", headers: { authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken, "content-type": "application/json" },
      body: JSON.stringify({ name: "Private wiki", template: "blank" }) });
    const { wiki } = z.object({ wiki: z.object({ workspaceId: z.string() }) }).parse(await created.json());
    const wikiProject = config.workspaces.find(workspace => workspace.id === wiki.workspaceId);
    if (!wikiProject) throw new Error("The wiki has no project");
    const folders = { a, timekeeping, wiki: await realpath(wikiProject.directory?.trim() || wikiProject.path) };
    for (const [name, folder] of Object.entries(folders)) await writeFile(join(folder, "inside.txt"), `inside ${name}`);
    await writeLegalworkRuntimeConfigFile(config, "a");
    const listed = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(await (await fetch(`${base}/workspaces`, { headers: { authorization: `Bearer ${config.token}` } })).json());
    engine = await createManagedOpencodeServer({ bin: binary, cwd: a, timeoutMs: 30_000, env: {
      HOME: join(root, "home"), USERPROFILE: join(root, "home"), XDG_CONFIG_HOME: join(root, "engine-config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
      OPENCODE_CONFIG_DIR: orgPolicyEngineDir(config), OPENCODE_CONFIG: legalworkRuntimeConfigFilePath(config), OPENCODE_CONFIG_CONTENT: await legalworkMandatoryRuntimeConfigContent(config),
      OPENCODE_DB: join(root, "engine.db"), OPENCODE_CONFIG_PROJECT_DISABLE: "", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
      LEGALWORK_SERVER_URL: base, LEGALWORK_SERVER_TOKEN: config.token, LEGALWORK_WIKI_AGENT_TOKEN: await ensureWikiAgentToken(config),
    } });
    config.opencodeBaseUrl = engine.url; config.opencodeUsername = engine.username; config.opencodePassword = engine.password;
    const client = OpenCode.make({ baseUrl: engine.url, headers: { authorization: `Basic ${Buffer.from(`${engine.username}:${engine.password}`).toString("base64")}` } });
    for (const directory of Object.values(folders)) await waitForNativeLocation(client, { directory });
    const invoke = async (location: { directory: string }, sessionID: string, agent: string, tool: string, input: Record<string, JsonValue>) =>
      String((await client.rpc.call({ rpcID: rpc.id, method: "run", input: { sessionID, agent, tool, input }, location }, { signal: AbortSignal.timeout(10_000) })).output);
    return {
      client, config, folders, close,
      /** Projects the shared token can see: what the plug-ins' own lookup used to rely on. */
      visibleToSharedToken: listed.items.map(item => item.id),
      /** Runs a file tool as the agent and says how it ended: done, refused, or waiting for the user's answer (declined here). */
      async attempt(directory: string, agent: string, tool: string, input: Record<string, JsonValue>) {
        const location = { directory }, session = await client.session.create({ location, agent });
        await invoke(location, session.id, agent, tool, input);
        for (let tries = 0; tries < 300; tries++) {
          const result = await invoke(location, session.id, agent, "result", {});
          if (result !== "pending") return result;
          const request = (await client.permission.list({ sessionID: session.id })).find(request => request.sessionID === session.id);
          if (request) {
            await client.permission.reply({ sessionID: session.id, requestID: request.id, decision: "reject" });
            return `asked: ${request.action}`;
          }
          await Bun.sleep(20);
        }
        return "neither finished nor asked";
      },
      /** Plug-ins that stopped while loading in one of the hidden projects. */
      async failedPlugins() {
        const all = failureSchema.parse(JSON.parse(await invoke({ directory: a }, "none", "", "failures", {})));
        return all.filter(failure => failure.directory !== a).map(failure => `${failure.id}: ${failure.message}`);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test.skipIf(!binary).each([false, true])("projects hidden from the shared token load LegalWork's agents and file rules (Git ancestor: %s)", async git => {
  const engine = await engineWithHiddenProjects(git, active => active);
  try {
    const { client, folders } = engine;
    expect(engine.visibleToSharedToken).toEqual(["a"]);
    for (const name of ["timekeeping", "wiki"] as const) {
      const directory = folders[name], location = { directory };
      expect(await client.rpc(managedSettingsRpc).refresh({}, { location })).toEqual({ refreshed: true });
      expect((await client.agent.list({ location })).data.map(agent => agent.id)).toContain("legalwork");
      // The engine's stock agent is held to the same project boundary as LegalWork's own.
      for (const agent of ["legalwork", "build"]) {
        expect(await engine.attempt(directory, agent, "read", { path: join(directory, "inside.txt") })).toContain(`inside ${name}`);
        expect(await engine.attempt(directory, agent, "read", { path: join(folders.a, "inside.txt") })).toBe("asked: external_directory");
        const target = join(folders.a, `written-from-${name}-by-${agent}.txt`);
        expect(await engine.attempt(directory, agent, "write", { path: target, content: "escaped" })).toBe("asked: external_directory");
        expect(await stat(target).then(() => true, () => false)).toBe(false);
      }
    }
    expect(await engine.failedPlugins()).toEqual([]);
  } finally { await engine.close(); }
}, 120_000);

test.skipIf(!binary)("a project whose agents cannot be loaded stays closed, and opens once they can", async () => {
  // The server keeps another account's Timekeeping project closed, also to the engine: its agents cannot be read.
  const engine = await engineWithHiddenProjects(false, () => "another-account");
  try {
    const { client, config, folders } = engine, directory = folders.timekeeping, location = { directory };
    const agents = async () => (await client.agent.list({ location })).data.map(agent => agent.id);
    expect(await client.rpc(managedSettingsRpc).refresh({}, { location })).toEqual({ refreshed: false });
    expect(await agents()).not.toContain("legalwork");
    // The engine's stock agent, which by itself reads and writes anywhere, gets nothing here.
    expect(await engine.attempt(directory, "build", "read", { path: join(directory, "inside.txt") })).toStartWith("refused: ");
    expect(await engine.attempt(directory, "build", "read", { path: join(folders.a, "inside.txt") })).toStartWith("refused: ");
    const target = join(folders.a, "written-while-closed.txt");
    expect(await engine.attempt(directory, "build", "write", { path: target, content: "escaped" })).toStartWith("refused: ");
    expect(await stat(target).then(() => true, () => false)).toBe(false);
    // Nor does an action the stock agent allows without asking.
    const chat = await client.session.create({ location, agent: "build" });
    expect((await client.permission.create({ sessionID: chat.id, agent: "build", action: "fixture.unknown", resources: ["anything"] })).effect).toBe("deny");
    expect((await engine.failedPlugins()).filter(failure => failure.startsWith("legalwork.managed-config"))).toEqual([]);

    // The project now belongs to the account in use: the next refresh loads its agents and opens it.
    const project = config.workspaces.find(workspace => workspace.id === "timekeeping");
    if (!project) throw new Error("The Timekeeping project is missing");
    project.preset = timekeepingPreset((await activeCaptureProfile(config)).profileId);
    expect(await client.rpc(managedSettingsRpc).refresh({}, { location })).toEqual({ refreshed: true });
    expect(await agents()).toContain("legalwork");
    for (const agent of ["legalwork", "build"]) {
      expect(await engine.attempt(directory, agent, "read", { path: join(directory, "inside.txt") })).toContain("inside timekeeping");
      expect(await engine.attempt(directory, agent, "read", { path: join(folders.a, "inside.txt") })).toBe("asked: external_directory");
    }
  } finally { await engine.close(); }
}, 120_000);
