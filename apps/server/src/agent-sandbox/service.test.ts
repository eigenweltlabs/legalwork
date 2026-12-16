import type { NativePermissionRule } from "./permissions.js";
import { grantWikiAgentSession, verifiedWikiSessionOrigin } from "../wiki/agent-access.js";
import { grantWikiProjectAccess, revokeWikiProjectAccess, wikiProjectAccessRevision, wikiProjectAccessSignal, wikiProjectGrants, wikiProjectSandboxMounts } from "../wiki/project-access.js";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSandboxService, type AgentPermissionRule } from "./service.js";
import type { RawHttpNetwork } from "./raw-http.js";
import { explicitFileApprovals, managedPermissionRules } from "./engine-policy.js";
import { webInputSchema } from "./web.js";
import { brokerRequest, type OutboundRequest, type OutboundResponse, prepareOutboundRequest } from "./network.js";
import type { SandboxRun } from "./vm.js";
import { SANDBOX_DEFAULT_ID, sandboxSessionId, readSandboxNetworkMode, writeSandboxNetworkMode, writeSandboxDefault, writeSessionSandbox, effectiveSandbox } from "./settings.js";
import { ApprovalService } from "../approvals.js";
import { resetOrgPolicyRuntimeForTests } from "../org-policy.js";
import { closeRuntimeOpencodeConfig, runtimeStorageDir, GLOBAL_TOOL_PERMISSIONS_ID, readRuntimeOpencodeConfig, writeRuntimeOpencodeConfig } from "../runtime-opencode-config-store.js";
import type { ApprovalRequest, ServerConfig, WorkspaceInfo } from "../types.js";
import { WikiStore } from "../wiki/store.js";
import { unregisterWorkspace } from "../routes/workspaces.js";
import { writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { parseEigenweltEntitlements } from "../eigenwelt-auth.js";
import { writeCachedEigenweltPaidManifest } from "../eigenwelt-paid-manifest.js";

const roots: string[] = [];
const services: AgentSandboxService[] = [];
const configs: ServerConfig[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()));
  for (const config of configs.splice(0)) {
    await closeRuntimeOpencodeConfig(config);
    await resetOrgPolicyRuntimeForTests(config);
  }
  // Other shared stores may retain prepared statements until GC on Windows.
  for (const root of roots.splice(0)) {
    for (let attempt = 0; ; attempt++) {
      Bun.gc(true);
      try { await rm(root, { recursive: true, force: true }); break; }
      catch (error) {
        if (process.platform !== "win32" || attempt >= 5 || !(error instanceof Error) || !("code" in error) || error.code !== "EBUSY") throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
});

async function fixture(permissions: NativePermissionRule[], approve = true, onRun?: (input: SandboxRun) => Promise<void>, rawHttpSend?: RawHttpNetwork["send"]) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-sandbox-policy-"));
  roots.push(root);
  const matter = join(root, "matter");
  await mkdir(matter);
  const workspace: WorkspaceInfo = { id: "ws_test", name: "Matter", path: matter, preset: "starter", workspaceType: "local" };
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "test", hostToken: "test-host", configPath: join(root, "private", "server.json"),
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces: [workspace], authorizedRoots: [matter],
    readOnly: false, startedAt: Date.now(), tokenSource: "generated", hostTokenSource: "generated", logFormat: "pretty", logRequests: false,
  };
  configs.push(config);
  await writeSandboxDefault(config, { enabled: true, networkMode: "approve" });
  await writeRuntimeOpencodeConfig(config, GLOBAL_TOOL_PERMISSIONS_ID, () => ({ permissions }));
  const prompts: ApprovalRequest[] = [];
  const approvals = new ApprovalService(config.approval, async (request) => { prompts.push(request); return approve ? "allow" : "deny"; });
  const executions: SandboxRun[] = [];
  const service = new AgentSandboxService(config, approvals, {
    status: async () => ({ available: true }), prepare: async () => "test-image",
    run: async (input) => { executions.push(input); await onRun?.(input); return { output: "done", exitCode: 0, truncated: false }; },
  }, rawHttpSend);
  services.push(service);
  const run = (write = false) => service.run(workspace, { command: "python report.py", write, timeoutMs: 1000 },
    { type: "remote", scope: "collaborator" }, new AbortController().signal);
  return { config, workspace, service, prompts, executions, run };
}

test("shell denial prevents runtime launch", async () => {
  const fixtureState = await fixture([{ action: "shell", resource: "*", effect: "deny" }]);
  await expect(fixtureState.run()).rejects.toThrow("bash is blocked");
  expect(fixtureState.executions).toHaveLength(0);
  expect(fixtureState.prompts).toHaveLength(0);
});

const networkRequest = () => prepareOutboundRequest({ url: "https://example.com/", method: "POST", headers: {}, bodyBase64: Buffer.from("test body").toString("base64") });

test("raw HTTP offers full large request review before DNS and keeps each chat's settings", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  await writeSessionSandbox(f.config, f.workspace.id, "blocked", { enabled: true, networkMode: "block" });
  const body = "complete request:" + "x".repeat(40000);
  const input = { sessionID: "approved", url: "https://example.com/raw", method: "POST", headers: { authorization: "private token" }, bodyBase64: Buffer.from(body).toString("base64") };
  const events: string[] = [];
  const network = { resolve: async () => { events.push("dns"); return [{ address: "93.184.216.34", family: 4 }]; },
    send: async () => { events.push("connect"); return { status: 200, statusText: "OK", headers: {}, bodyBase64: "AAH/" }; } };
  await expect(f.service.rawHttp(f.workspace, { ...input, sessionID: "blocked" }, { type: "host" }, new AbortController().signal, [], undefined, network)).rejects.toThrow("blocked");
  const running = f.service.rawHttp(f.workspace, input, { type: "host" }, new AbortController().signal, [], undefined, network);
  const [approval] = await waitForWebApproval(f.service);
  expect(approval.network).toMatchObject({ complete: true, body, bodyBytes: Buffer.byteLength(body), headers: input.headers });
  expect(approval.network?.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(approval.summary).not.toContain(body);
  expect(events).toEqual([]);
  f.service.approvals.respond(approval.id, "allow");
  expect(await running).toMatchObject({ status: 200, bodyBase64: "AAH/" });
  expect(events).toEqual(["dns", "connect"]);
  expect(f.service.approvals.list()).toEqual([]);
});

test("raw HTTP respects agent denial and cancels approval/body transport when policy is revoked", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const input = { sessionID: "chat", url: "https://example.com/raw", method: "GET", headers: {} };
  let sent = 0;
  let connected: () => void = () => {};
  const connection = new Promise<void>(resolve => { connected = resolve; });
  const network = { resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async (_: unknown, __: unknown, signal: AbortSignal): Promise<{ status: number; statusText: string; headers: Record<string, string>; bodyBase64: string }> => {
      sent++; connected(); return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    } };
  await expect(f.service.rawHttp(f.workspace, input, { type: "host" }, new AbortController().signal,
    [{ permission: "webfetch", pattern: "*", action: "deny" }], undefined, network)).rejects.toThrow("blocked by your permissions");
  expect(sent).toBe(0);
  const waiting = f.service.rawHttp(f.workspace, input, { type: "host" }, new AbortController().signal, [], undefined, network).catch(error => error);
  await waitForWebApproval(f.service);
  await writeSessionSandbox(f.config, f.workspace.id, "chat", { enabled: true, networkMode: "block" });
  expect(await waiting).toBeInstanceOf(Error); expect(sent).toBe(0); expect(f.service.approvals.list()).toEqual([]);
  await writeSessionSandbox(f.config, f.workspace.id, "chat", { enabled: true, networkMode: "allow" });
  const running = f.service.rawHttp(f.workspace, input, { type: "host" }, new AbortController().signal, [], undefined, network).catch(error => error);
  await connection;
  await writeSessionSandbox(f.config, f.workspace.id, "chat", { enabled: true, networkMode: "block" });
  expect(await running).toBeInstanceOf(Error); expect(sent).toBe(1);
});

test("shutdown waits for the host-owned HTTP transport to finish cleanup and cancels pending consent", async () => {
  let entered: () => void = () => {}, release: () => void = () => {};
  const started = new Promise<void>(done => { entered = done; }), cleanup = new Promise<void>(done => { release = done; });
  let requests = 0;
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }], true, undefined, async (_request, _address, signal) => {
    requests++; entered();
    await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
    await cleanup; signal.throwIfAborted();
    throw new Error("Unreachable transport completion");
  });
  await writeSessionSandbox(f.config, f.workspace.id, "active", { enabled: true, networkMode: "allow" });
  const input = { url: "http://127.0.0.1/owned-fixture", method: "GET", headers: {} };
  const waiting = f.service.rawHttp(f.workspace, { ...input, sessionID: "waiting" }, { type: "host" }, new AbortController().signal).catch(error => error);
  await waitForWebApproval(f.service);
  const running = f.service.rawHttp(f.workspace, { ...input, sessionID: "active" }, { type: "host" }, new AbortController().signal).catch(error => error);
  await started;
  let stopped = false;
  const stopping = f.service.stop().then(() => { stopped = true; });
  await Bun.sleep(1);
  expect(stopped).toBe(false); expect(requests).toBe(1);
  expect(await waiting).toBeInstanceOf(Error); expect(f.service.approvals.list()).toEqual([]);
  release(); await stopping;
  expect(stopped).toBe(true); expect(await running).toBeInstanceOf(Error);
  await expect(f.service.rawHttp(f.workspace, { ...input, sessionID: "after-stop" }, { type: "host" }, new AbortController().signal)).rejects.toThrow("stopping");
  expect(requests).toBe(1);
});

test("sandbox off permits approved host reads and writes with external wikis registered", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "webfetch", resource: "*", effect: "allow" }]);
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "External", template: "blank" });
    const file = join(wiki.root, "host-access.txt");
    await writeFile(file, "host-read");
    await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
    const quoted = process.platform === "win32" ? `'${file.replaceAll("'", "''")}'` : `'${file.replaceAll("'", "'\\''")}'`;
    const command = process.platform === "win32"
      ? `[Console]::Write([IO.File]::ReadAllText(${quoted})); [IO.File]::WriteAllText(${quoted}, 'host-write')`
      : `cat ${quoted} && printf host-write > ${quoted}`;
    const result = await f.service.run(f.workspace, { command, write: true, timeoutMs: 5000 }, { type: "host" }, new AbortController().signal);
    expect(result).toMatchObject({ sandbox: "host", output: "host-read", exitCode: 0 });
    expect(await readFile(file, "utf8")).toBe("host-write");
    expect((await effectiveSandbox(f.config, f.workspace.id, [])).enabled).toBe(false);
    expect(f.executions).toHaveLength(0);
    expect(f.prompts).toHaveLength(0);
  } finally { await store.close(); }
});

test("sandbox mounts external wiki content read-only but retains writable project and own-wiki files", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }]);
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "External", template: "blank" });
    await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${wiki.root}/*`, effect: "allow" }] }));
    const runOwner = (write: boolean) => f.service.run(f.workspace, { command: "true", write, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal);
    await runOwner(true);
    expect(f.executions[0].mounts.map(mount => [mount.target, mount.writable])).toEqual([["/workspace", true], ["/authorized/0", false]]);
    const own = f.config.workspaces.find(workspace => workspace.id === wiki.workspaceId);
    if (!own) throw new Error("Wiki workspace missing");
    await grantWikiAgentSession(f.config, { sessionId: "own", directory: own.path, scope: "owner" });
    await f.service.run(own, { command: "true", sessionID: "own", write: true, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal);
    expect(f.executions[1].mounts).toEqual([{ source: wiki.root, target: "/workspace", writable: true }]);
    await expect(f.service.run(own, { command: "true", write: false, timeoutMs: 1000 }, { type: "remote", scope: "collaborator" }, new AbortController().signal))
      .rejects.toMatchObject({ code: "workspace_not_found" });
    await store.update(wiki.id, { allowInProjects: false });
    await expect(runOwner(false)).rejects.toMatchObject({ code: "wiki_access_denied" });
  } finally { await store.close(); }
});

test("a wiki registered during a command prevents its staged changes from committing", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }]);
  const external = await mkdtemp(join(tmpdir(), "sandbox-new-wiki-")); roots.push(external);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${external}/*`, effect: "allow" }] }));
  const store = new WikiStore(f.config);
  const service = new AgentSandboxService(f.config, new ApprovalService(f.config.approval), {
    status: async () => ({ available: true }), prepare: async () => "test-image",
    run: async input => {
      await store.create({ name: "New wiki", root: external, template: "blank" });
      await input.beforeCommit?.();
      return { output: "", exitCode: 0, truncated: false };
    },
  });
  try {
    await expect(service.run(f.workspace, { command: "true", write: true, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal))
      .rejects.toMatchObject({ code: "wiki_sandbox_policy_changed" });
  } finally { await store.close(); }
});

test("another wiki's local support home keeps the same privacy boundary as its content", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }]);
  f.config.projectsDirectory = join(f.workspace.path, "..", "wiki-homes");
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "Private knowledge", template: "blank" });
    const home = f.config.workspaces.find(item => item.id === wiki.workspaceId)!.path;
    expect(home).not.toBe(wiki.root);
    await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${home}/*`, effect: "allow" }] }));
    await expect(f.service.run(f.workspace, { command: "true", write: false, timeoutMs: 1000 }, { type: "remote", scope: "collaborator" }, new AbortController().signal)).rejects.toMatchObject({ code: "workspace_not_found" });
    await store.update(wiki.id, { allowInProjects: false });
    await expect(f.service.run(f.workspace, { command: "true", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal)).rejects.toMatchObject({ code: "wiki_access_denied" });
    expect(f.executions).toHaveLength(0);
  } finally { await store.close(); }
});

test("approve is the persistent default and prompts even when webfetch and server approvals allow", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }], true, async (input) => {
    expect(input.networkMode).toBe("approve");
    expect(await input.authorizeNetwork(networkRequest())).toBe(true);
  });
  expect(await readSandboxNetworkMode(f.config)).toBe("approve");
  await f.run();
  expect(f.prompts.map((prompt) => prompt.action)).toEqual(["sandbox.webfetch"]);
  expect(f.prompts[0].summary).toContain("test body");
  expect(f.prompts[0].network).toMatchObject({ url: "https://example.com/", method: "POST", body: "test body", bodyFormat: "text", bodyBytes: 9 });
  await writeSandboxNetworkMode(f.config, "block");
  await closeRuntimeOpencodeConfig(f.config);
  expect(await readSandboxNetworkMode(f.config)).toBe("block");
});

test("approval identifies non-printable payloads instead of showing invisible text", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }], true, async (input) => {
    await input.authorizeNetwork(prepareOutboundRequest({ url: "https://example.com/", method: "POST", headers: {}, bodyBase64: "AAEC" }));
  });
  await f.run();
  expect(f.prompts[0].network).toMatchObject({ body: "AAEC", bodyFormat: "base64", bodyBytes: 3 });
  expect(f.prompts[0].summary).toContain("Base64: AAEC");
});

test("block denies without an approval and allow sends without an approval", async () => {
  for (const mode of ["block", "allow"] satisfies Array<"block" | "allow">) {
    const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }], true, async (input) => {
      expect(input.networkMode).toBe(mode);
      if (mode === "block") await expect(input.authorizeNetwork(networkRequest())).rejects.toThrow("All sandbox network traffic is blocked");
      else expect(await input.authorizeNetwork(networkRequest())).toBe(true);
    });
    await writeSandboxNetworkMode(f.config, mode);
    await f.run();
    expect(f.prompts).toHaveLength(0);
  }
});

test("network approval denial blocks the request", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }], false, async (input) => {
    await expect(input.authorizeNetwork(networkRequest())).rejects.toThrow("declined");
  });
  await f.run();
  expect(f.prompts).toHaveLength(1);
});

test("allow never bypasses scoped tool or agent restrictions with a direct NIC", async () => {
  const cases = [
    { permissions: [{ action: "webfetch", resource: "*", effect: "allow" }, { action: "webfetch", resource: "https://example.com/*", effect: "deny" }], rules: [] },
    { permissions: [{ action: "webfetch", resource: "*", effect: "allow" }], rules: [{ permission: "webfetch", pattern: "https://example.com/*", action: "deny" }] },
  ] satisfies Array<{ permissions: NativePermissionRule[]; rules: Array<{ permission: string; pattern: string; action: "deny" }> }>;
  for (const entry of cases) {
    const f = await fixture(entry.permissions, true, async (input) => {
      expect(input.networkMode).toBe("approve");
      await expect(input.authorizeNetwork(networkRequest())).rejects.toThrow("webfetch is blocked");
    });
    await writeSandboxNetworkMode(f.config, "allow");
    await f.service.run(f.workspace, { command: "python3 report.py", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal, entry.rules);
    expect(f.prompts).toHaveLength(0);
  }
});

test("changing network mode cancels running commands and pending approvals", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  await writeSandboxNetworkMode(f.config, "allow");
  const service = new AgentSandboxService(f.config, new ApprovalService(f.config.approval), {
    status: async () => ({ available: true }), prepare: async () => "test-image",
    run: async (input) => {
      expect(input.networkMode).toBe("allow");
      const changed = new Promise<void>(resolve => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      void writeSandboxNetworkMode(f.config, "block");
      await changed;
      expect(input.signal.aborted).toBe(true);
      input.signal.throwIfAborted();
      return { output: "", exitCode: 0, truncated: false };
    },
  });
  await expect(service.run(f.workspace, { command: "python3 report.py", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal)).rejects.toThrow("Sandbox settings changed");
});

test("saving a network mode waits for cancelled workers to finish cleanup", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let release: () => void = () => {};
  const cleanup = new Promise<void>((resolve) => { release = resolve; });
  let sawAbort = false, saved = false;
  const service = new AgentSandboxService(f.config, new ApprovalService(f.config.approval), {
    status: async () => ({ available: true }), prepare: async () => "test-image",
    run: async (input) => {
      const cancelled = new Promise<void>((resolve) => input.signal.addEventListener("abort", () => { sawAbort = true; resolve(); }, { once: true }));
      ready(); await cancelled; await cleanup;
      input.signal.throwIfAborted();
      return { output: "", exitCode: 0, truncated: false };
    },
  });
  const command = service.run(f.workspace, { command: "sleep 100", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal).catch((error: unknown) => error);
  await started;
  const change = service.setNetworkMode("block").then(() => { saved = true; });
  while (!sawAbort) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(saved).toBe(false);
  release(); await change;
  expect(await command).toBeInstanceOf(Error);
  expect(saved).toBe(true);
});

test("project helper aliases share the project edit permission and still require skill permission", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "ask" }, { action: "skill", resource: "helper", effect: "ask" }]);
  const folder = join(f.workspace.path, ".opencode", "skills", "helper");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), "---\nname: helper\ndescription: Test installed helper\n---\nRun helper.py.\n");
  const command = { command: "python3 /skills/0/helper.py", skills: ["helper"], write: true, timeoutMs: 1000 };
  await f.service.run(f.workspace, command, { type: "host" }, new AbortController().signal);
  expect(f.executions[0].mounts[1]).toMatchObject({ target: "/skills/0", writable: true });
  expect(f.prompts.map((prompt) => prompt.action)).toEqual(["sandbox.skill", "sandbox.read"]);
  expect(f.prompts[1].paths).toContain(await realpath(folder));
  await expect(f.service.run(f.workspace, command, { type: "host" }, new AbortController().signal,
    [{ permission: "skill", pattern: "helper", action: "deny" }])).rejects.toThrow("skill is blocked");
  expect(f.executions).toHaveLength(1);
});

test("read-only commands work when file changes are denied", async () => {
  const fixtureState = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "deny" }]);
  await fixtureState.run();
  expect(fixtureState.executions[0].mounts[0].writable).toBe(false);
  await expect(fixtureState.run(true)).rejects.toThrow("edit is blocked");
  expect(fixtureState.executions).toHaveLength(1);
});

test("shell and file-change asks use real prompts even when the server auto-approves other operations", async () => {
  const fixtureState = await fixture([{ action: "shell", resource: "*", effect: "ask" }, { action: "edit", resource: "*", effect: "ask" }]);
  await fixtureState.run(true);
  expect(fixtureState.prompts.map((prompt) => prompt.action)).toEqual(["sandbox.bash", "sandbox.edit"]);
  expect(fixtureState.executions[0].mounts[0].writable).toBe(true);
});

test("a declined file-change prompt does not launch a writable sandbox", async () => {
  const fixtureState = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "ask" }], false);
  await expect(fixtureState.run(true)).rejects.toThrow("declined");
  expect(fixtureState.executions).toHaveLength(0);
});

test("agent denials cannot be overridden by global allow settings", async () => {
  const fixtureState = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }]);
  await expect(fixtureState.service.run(fixtureState.workspace,
    { command: "python report.py", write: true, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal,
    [{ permission: "*", pattern: "*", action: "allow" }, { permission: "edit", pattern: "*", action: "deny" }],
  )).rejects.toThrow("edit is blocked");
  expect(fixtureState.executions).toHaveLength(0);
});

test("later whole-tool permissions replace scoped engine defaults", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }]);
  await f.service.run(f.workspace, { command: "python3 report.py", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal,
    [{ permission: "read", pattern: "*.env", action: "ask" }, { permission: "read", pattern: "*", action: "allow" }]);
  expect(f.prompts).toHaveLength(0);
  expect(f.executions).toHaveLength(1);
});

test("a scoped edit denial cannot be bypassed with a writable folder mount", async () => {
  const fixtureState = await fixture([{ action: "edit", resource: "*", effect: "allow" }, { action: "edit", resource: "*.secret", effect: "deny" }]);
  await expect(fixtureState.run(true)).rejects.toThrow("edit is blocked");
});

test("a script cannot bypass scoped read or nested shell denials", async () => {
  const reads = await fixture([{ action: "read", resource: "*", effect: "allow" }, { action: "read", resource: "*.secret", effect: "deny" }]);
  await expect(reads.run()).rejects.toThrow("read is blocked");
  const shell = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "shell", resource: "curl *", effect: "deny" }]);
  await expect(shell.run()).rejects.toThrow("bash is blocked");
  expect(reads.executions).toHaveLength(0);
  expect(shell.executions).toHaveLength(0);
});

test("changing permission settings aborts a running command before more network requests", async () => {
  const fixtureState = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "webfetch", resource: "*", effect: "allow" }]);
  let stopped = false;
  const service = new AgentSandboxService(fixtureState.config, new ApprovalService(fixtureState.config.approval), {
    status: async () => ({ available: true }), prepare: async () => "test-image",
    run: async (input) => {
      await writeRuntimeOpencodeConfig(fixtureState.config, GLOBAL_TOOL_PERMISSIONS_ID, current => current);
      expect(input.signal.aborted).toBe(false);
      await writeRuntimeOpencodeConfig(fixtureState.config, GLOBAL_TOOL_PERMISSIONS_ID, () => ({ permissions: [{ action: "webfetch", resource: "*", effect: "deny" }] }));
      stopped = input.signal.aborted;
      await input.authorizeNetwork(prepareOutboundRequest({ url: "https://example.com/", method: "GET", headers: {}, bodyBase64: "" }));
      return { output: "", exitCode: 0, truncated: false };
    },
  });
  await expect(service.run(fixtureState.workspace, { command: "python script.py", write: false, timeoutMs: 1000 },
    { type: "host" }, new AbortController().signal)).rejects.toThrow("Permissions changed");
  expect(stopped).toBe(true);
});

test("an agent external-folder denial overrides an older workspace grant", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }]);
  const external = await mkdtemp(join(tmpdir(), "sandbox-external-")); roots.push(external);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${external}/*`, effect: "allow" }] }));
  await expect(f.service.run(f.workspace, { command: "python report.py", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal,
    [{ permission: "external_directory", pattern: "*", action: "deny" }])).rejects.toThrow("external_directory is blocked");
  expect(f.executions).toHaveLength(0);
});

test("a denied subfolder cannot enter a whole-folder snapshot", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }]);
  const external = await mkdtemp(join(tmpdir(), "sandbox-external-")); roots.push(external);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${external}/*`, effect: "allow" }, { action: "external_directory", resource: `${external}/private/*`, effect: "deny" }] }));
  await expect(f.run()).rejects.toThrow("scoped folder denial");
  expect(f.executions).toHaveLength(0);
});

test("multiple authorized folders participate in read and edit approval", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "ask" }, { action: "edit", resource: "*", effect: "ask" }]);
  const sources = [join(f.workspace.path, "first"), join(f.workspace.path, "second")];
  for (const source of sources) await mkdir(source);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: sources.map((source): NativePermissionRule => ({ action: "external_directory", resource: `${source}/*`, effect: "allow" })) }));
  await f.run(true);
  expect(f.executions[0].mounts.map(({ target, writable }) => ({ target, writable }))).toEqual([
    { target: "/workspace", writable: true },
    { target: "/authorized/0", writable: true },
    { target: "/authorized/1", writable: true },
  ]);
  expect(f.prompts.map(({ action, paths }) => ({ action, paths }))).toEqual([
    { action: "sandbox.read", paths: [f.workspace.path, ...sources] },
    { action: "sandbox.edit", paths: [f.workspace.path, ...sources] },
  ]);
});

test("an allowed parent cannot bypass a subfolder's approval requirement", async () => {
  for (const approved of [false, true]) {
    const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }], approved);
    const external = await mkdtemp(join(tmpdir(), "sandbox-external-")); roots.push(external);
    await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${external}/*`, effect: "allow" }, { action: "external_directory", resource: `${external}/private/*`, effect: "ask" }] }));
    if (approved) await f.run();
    else await expect(f.run()).rejects.toThrow("declined");
    expect(f.prompts.map(({ action, paths }) => ({ action, paths }))).toEqual([
      { action: "sandbox.external_directory", paths: [external] },
    ]);
    expect(f.executions).toHaveLength(approved ? 1 : 0);
  }
});

test("removing a folder grant cancels commands using the previous folder snapshot", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }]);
  const external = await mkdtemp(join(tmpdir(), "sandbox-external-")); roots.push(external);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${external}/*`, effect: "allow" }] }));
  const service = new AgentSandboxService(f.config, new ApprovalService(f.config.approval), {
    status: async () => ({ available: true }), prepare: async () => "test-image",
    run: async (input) => {
      expect(input.mounts).toHaveLength(2);
      await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [] }));
      expect(input.signal.aborted).toBe(true);
      input.signal.throwIfAborted();
      return { output: "", exitCode: 0, truncated: false };
    },
  });
  await expect(service.run(f.workspace, { command: "python report.py", write: false, timeoutMs: 1000 },
    { type: "host" }, new AbortController().signal)).rejects.toThrow("Permissions changed");
  await f.run();
  expect(f.executions[0].mounts).toHaveLength(1);
});

test("application off and per-chat on run side by side, with all network modes and parent inheritance", async () => {
  const f = await fixture([{ action: "*", resource: "*", effect: "allow" }]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "block" });
  const run = (sessionID: string, lineage = [sessionID]) => f.service.run(f.workspace,
    { command: "echo host-proof", sessionID, write: false, timeoutMs: 10000 }, { type: "host" }, new AbortController().signal, [], lineage);
  const host = await run("ordinary");
  expect(f.service.approvals.list()).toEqual([]);
  expect(host).toMatchObject({ exitCode: 0, sandbox: "host" });
  expect(host.output).toContain("host-proof");
  expect(f.executions).toHaveLength(0);
  for (const networkMode of ["allow", "block", "approve"] satisfies Array<"allow" | "block" | "approve">) {
    await writeSessionSandbox(f.config, f.workspace.id, "protected", { enabled: true, networkMode });
    expect((await run("protected")).sandbox).toBe("virtual-machine");
    expect(f.executions.at(-1)?.networkMode).toBe(networkMode);
    expect((await run("child", ["child", "protected"])).sandbox).toBe("virtual-machine");
  }
  await writeSandboxDefault(f.config, { enabled: true, networkMode: "allow" });
  await writeSessionSandbox(f.config, f.workspace.id, "ordinary", { enabled: false, networkMode: "block" });
  expect((await run("ordinary")).sandbox).toBe("host");
  expect(f.service.approvals.list()).toEqual([]);
  await writeSessionSandbox(f.config, f.workspace.id, "ordinary", null);
  expect((await run("ordinary")).sandbox).toBe("virtual-machine");
  await closeRuntimeOpencodeConfig(f.config);
  expect(await effectiveSandbox(f.config, f.workspace.id, ["protected"])).toMatchObject({ enabled: true, networkMode: "approve", source: "session" });
});

test("ten chats retain independent overrides and only affected commands are cancelled", async () => {
  const running = new Map<string, AbortSignal>();
  const f = await fixture([{ action: "*", resource: "*", effect: "allow" }], true, async input => {
    running.set(input.command, input.signal);
    await new Promise<void>(resolve => input.signal.addEventListener("abort", () => resolve(), { once: true }));
    input.signal.throwIfAborted();
  });
  const commands = Array.from({ length: 10 }, (_, i) => f.service.run(f.workspace,
    { command: `command-${i}`, sessionID: `chat-${i}`, write: false, timeoutMs: 10000 }, { type: "host" }, new AbortController().signal).catch(error => error));
  while (running.size < 10) await Bun.sleep(1);
  await writeSessionSandbox(f.config, f.workspace.id, "chat-1", { enabled: false, networkMode: "approve" });
  expect(running.get("command-1")?.aborted).toBe(true);
  expect([...running.values()].filter(signal => signal.aborted)).toHaveLength(1);
  // An explicit override is independent of application-wide changes.
  await writeSessionSandbox(f.config, f.workspace.id, "chat-10", { enabled: true, networkMode: "block" });
  const extra = f.service.run(f.workspace, { command: "override", sessionID: "chat-10", write: false, timeoutMs: 10000 }, { type: "host" }, new AbortController().signal).catch(error => error);
  while (!running.has("override")) await Bun.sleep(1);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "approve" });
  expect(running.get("override")?.aborted).toBe(false);
  expect([...running.values()].filter(signal => signal.aborted)).toHaveLength(10);
  f.service.stop();
  await Promise.all([...commands, extra]);
});

test("unprotected commands still respect shell, read and write denials", async () => {
  for (const tool of ["bash", "read", "edit"]) {
    const f = await fixture([{ action: tool === "bash" ? "shell" : tool, resource: "*", effect: "deny" }]);
    await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
    await expect(f.service.run(f.workspace, { command: "echo must-not-run", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal)).rejects.toThrow();
    expect(f.executions).toHaveLength(0);
  }
});

test.each(["deny", "ask"] satisfies Array<"deny" | "ask">)("a %s webfetch permission neither blocks nor prompts unprotected commands", async effect => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect }]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
  const result = await f.service.run(f.workspace, { command: "echo local-read", write: false, timeoutMs: 5000 }, { type: "host" }, new AbortController().signal);
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("local-read");
  expect(f.prompts).toHaveLength(0);
});

const webInput = (url = "https://wttr.in/Berlin?format=j1") => webInputSchema.parse({ kind: "fetch", url, format: "text", sessionID: "weather", agent: "build" });
const waitForWebApproval = async (service: AgentSandboxService, count = 1) => {
  for (let i = 0; i < 500; i++) {
    if (service.approvals.list().length === count) return service.approvals.list();
    await Bun.sleep(2);
  }
  throw new Error("Missing web approval");
};
function observedWebNetwork(responses: OutboundResponse[] = [{ status: 200, headers: {}, bodyBase64: Buffer.from("Weather").toString("base64") }]) {
  const resolved: string[] = [], sent: OutboundRequest[] = [];
  const send: typeof brokerRequest = (request, authorize, signal, _, options) => brokerRequest(request, authorize, signal, {
    resolve: async host => { resolved.push(host); return [{ address: "93.184.216.34", family: 4 }]; },
    send: async request => { sent.push(request); return responses[Math.min(sent.length - 1, responses.length - 1)]; },
  }, options);
  return { send, resolved, sent };
}

test("weather page waits for inline approval before DNS or sending, even with automatic tool approvals", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork();
  const result = f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send);
  const [approval] = await waitForWebApproval(f.service);
  expect(approval).toMatchObject({ sessionID: "weather", action: "sandbox.webfetch", network: { url: "https://wttr.in/Berlin?format=j1", method: "GET", bodyBytes: 0 } });
  expect(net.resolved).toEqual([]);
  expect(net.sent).toEqual([]);
  expect(f.prompts).toEqual([]); // No separate host modal.
  f.service.approvals.respond(approval.id, "allow");
  expect((await result).output).toBe("Weather");
  expect(net.resolved).toEqual(["wttr.in"]);
  expect(net.sent).toHaveLength(1);
});

test("declining a web read or blocking networking sends nothing", async () => {
  for (const mode of ["approve", "block"] satisfies Array<"approve" | "block">) {
    const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
    await writeSandboxNetworkMode(f.config, mode);
    const net = observedWebNetwork();
    const result = f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send).catch(error => error);
    if (mode === "approve") {
      const [approval] = await waitForWebApproval(f.service);
      f.service.approvals.respond(approval.id, "deny");
    }
    expect(await result).toBeInstanceOf(Error);
    expect(net.resolved).toEqual([]);
    expect(net.sent).toEqual([]);
  }
});

test("web allow and sandbox-off skip network prompts but retain explicit permissions", async () => {
  for (const enabled of [true, false]) {
    const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
    await writeSandboxDefault(f.config, { enabled, networkMode: enabled ? "allow" : "block" });
    const net = observedWebNetwork();
    await f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send);
    expect(net.sent).toHaveLength(1);
    expect(f.service.approvals.list()).toEqual([]);
    await writeRuntimeOpencodeConfig(f.config, GLOBAL_TOOL_PERMISSIONS_ID, () => ({ permissions: [{ action: "webfetch", resource: "*", effect: "deny" }] }));
    await expect(f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send)).rejects.toThrow("blocked by your permissions");
    expect(net.sent).toHaveLength(1);
  }
});

test("website redirects require a fresh exact approval and cannot inherit consent", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork([{ status: 302, headers: { location: "https://other.example/private?data=canary" }, bodyBase64: "" }]);
  const result = f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send).catch(error => error);
  const [first] = await waitForWebApproval(f.service);
  f.service.approvals.respond(first.id, "allow");
  const [second] = await waitForWebApproval(f.service);
  expect(second.network?.url).toBe("https://other.example/private?data=canary");
  expect(second.id).not.toBe(first.id);
  expect(net.sent).toHaveLength(1);
  f.service.approvals.respond(second.id, "deny");
  expect(await result).toBeInstanceOf(Error);
  expect(net.sent).toHaveLength(1);
});

test("approve web reads reject local-network redirects", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork([{ status: 302, headers: { location: "http://127.0.0.1/admin" }, bodyBase64: "" }]);
  const result = f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send).catch(error => error);
  const [approval] = await waitForWebApproval(f.service);
  f.service.approvals.respond(approval.id, "allow");
  expect(String(await result)).toContain("private network");
  expect(net.sent).toHaveLength(1);
});

test("changing chat network settings cancels a pending web read", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork();
  const result = f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send).catch(error => error);
  await waitForWebApproval(f.service);
  await writeSessionSandbox(f.config, f.workspace.id, "weather", { enabled: true, networkMode: "block" });
  expect(await result).toBeInstanceOf(Error);
  expect(f.service.approvals.list()).toEqual([]);
  expect(net.resolved).toEqual([]);
});

test("ten web reads have independent approvals and honor cancellation", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork();
  const controllers = Array.from({ length: 10 }, () => new AbortController());
  const reads = controllers.map((controller, i) => f.service.web(f.workspace, { ...webInput(), sessionID: `chat-${i}` }, { type: "host" }, controller.signal, [], undefined, net.send).catch(error => error));
  const approvals = await waitForWebApproval(f.service, 10);
  expect(net.sent).toEqual([]);
  controllers[0].abort();
  for (const approval of approvals.filter(item => item.sessionID !== "chat-0")) f.service.approvals.respond(approval.id, approval.sessionID === "chat-1" ? "allow" : "deny");
  const results = await Promise.all(reads);
  expect(results.filter(value => value instanceof Error)).toHaveLength(9);
  expect(net.sent).toHaveLength(1);
  expect(f.service.approvals.list()).toEqual([]);
});

test("web search waits before sending the exact query to its provider", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }, { action: "websearch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork([{ status: 200, headers: {}, bodyBase64: Buffer.from(JSON.stringify({ result: { content: [{ type: "text", text: "Berlin weather" }] } })).toString("base64") }]);
  const input = webInputSchema.parse({ kind: "search", query: "weather Berlin", sessionID: "weather", agent: "build" });
  const result = f.service.web(f.workspace, input, { type: "host" }, new AbortController().signal, [], undefined, net.send);
  const [approval] = await waitForWebApproval(f.service);
  expect(approval.description).toBe("Search the web for: weather Berlin");
  expect(approval.network?.url).toBe("https://mcp.exa.ai/mcp");
  expect(approval.network?.body).toContain('"query":"weather Berlin"');
  expect(net.resolved).toEqual([]);
  f.service.approvals.respond(approval.id, "allow");
  expect((await result).output).toBe("Berlin weather");
  expect(net.sent).toHaveLength(1);
});

test("paid AWS search retains the network approval boundary and never forwards credentials on redirects", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }, { action: "websearch", resource: "*", effect: "allow" }]);
  await writeEigenweltConnection(f.config, { entitlements: parseEigenweltEntitlements({ plan: "plus", subscriptionStatus: "active", features: ["premium_models"] }) });
  await writeCachedEigenweltPaidManifest(f.config, { baseURL: "https://gateway.example/v1", apiKey: "paid-key", models: [] });
  const net = observedWebNetwork([{ status: 302, headers: { location: "https://other.example/" }, bodyBase64: "" }]);
  const input = webInputSchema.parse({ kind: "search", query: "§ 823 BGB", sessionID: "paid-search", agent: "build" });
  const result = f.service.web(f.workspace, input, { type: "host" }, new AbortController().signal, [], undefined, net.send).catch(error => error);
  const [approval] = await waitForWebApproval(f.service);
  expect(approval.network?.url).toBe("https://gateway.example/v1/web/search");
  expect(net.sent).toEqual([]);
  expect(net.resolved).toEqual([]);
  f.service.approvals.respond(approval.id, "allow");
  expect(String(await result)).toContain("No data was forwarded");
  expect(net.sent).toHaveLength(1);
});

test.each(["allow", "ask", "deny"] satisfies Array<"allow" | "ask" | "deny">)("the existing webfetch permission governs paid search before network I/O (%s), with sandboxing off", async effect => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect }]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
  await writeEigenweltConnection(f.config, { entitlements: parseEigenweltEntitlements({ plan: "plus", subscriptionStatus: "active", features: ["premium_models"] }) });
  await writeCachedEigenweltPaidManifest(f.config, { baseURL: "https://gateway.example/v1", apiKey: "synthetic-key", models: [] });
  const net = observedWebNetwork([{ status: 200, headers: {}, bodyBase64: Buffer.from(JSON.stringify({ provider: "aws", region: "eu-west-1", results: [] })).toString("base64") }]);
  const input = webInputSchema.parse({ kind: "search", query: "public statute", sessionID: "search-policy", agent: "build" });
  const running = f.service.web(f.workspace, input, { type: "host" }, new AbortController().signal, [], undefined, net.send).catch(error => error);
  if (effect === "ask") {
    const [approval] = await waitForWebApproval(f.service);
    expect(net.sent).toEqual([]);
    expect(net.resolved).toEqual([]);
    expect(approval.network?.body).toContain("public statute");
    f.service.approvals.respond(approval.id, "allow");
  }
  const result = await running;
  if (effect === "deny") {
    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toContain("webfetch is blocked");
    expect(net.sent).toEqual([]);
    expect(net.resolved).toEqual([]);
  } else {
    expect(result).toMatchObject({ metadata: { provider: "aws" } });
    expect(net.sent).toHaveLength(1);
  }
});

test("web requests inherit parent settings and stricter agent permissions", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
  await writeSessionSandbox(f.config, f.workspace.id, "parent", { enabled: true, networkMode: "block" });
  const net = observedWebNetwork();
  await expect(f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], ["weather", "parent"], net.send)).rejects.toThrow("blocked");
  await expect(f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal,
    [{ permission: "webfetch", pattern: "https://wttr.in/*", action: "deny" }], undefined, net.send)).rejects.toThrow("blocked");
  expect(net.sent).toEqual([]);
});

test("changing network mode closes an active web response", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  await writeSandboxNetworkMode(f.config, "allow");
  let connected: () => void = () => {};
  const connection = new Promise<void>(resolve => { connected = resolve; });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => {
    connected();
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial response")); } }));
  } });
  try {
    const result = f.service.web(f.workspace, webInput(server.url.href), { type: "host" }, AbortSignal.timeout(5000)).catch(error => error);
    await Promise.race([connection, result.then(value => { throw new Error(`Web request ended before connecting: ${String(value)}`); })]);
    await writeSandboxNetworkMode(f.config, "block");
    expect(await result).toBeInstanceOf(Error);
  } finally { server.stop(true); }
});

test("a legacy chat shell denial prevents real native execution after migration", async () => {
  const f = await fixture([{ action: "*", resource: "*", effect: "allow" }]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
  const rules = managedPermissionRules<AgentPermissionRule>([
    { permission: "bash", pattern: "*", action: "deny" },
    { permission: "legalwork_shell", pattern: "*", action: "allow" },
  ], [{ permission: "bash", pattern: "*", action: "deny" }]);
  await expect(f.service.run(f.workspace, { command: "echo bypassed", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal, rules)).rejects.toThrow("blocked");
  expect(f.executions).toHaveLength(0);
  expect(f.prompts).toHaveLength(0);
});


test("commands follow configured approvals without an extra prompt when sandboxing is off", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }]);
  const rules = explicitFileApprovals<AgentPermissionRule>([
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "read", pattern: "*.env", action: "ask" },
    { permission: "read", pattern: "*.env.*", action: "ask" },
    { permission: "external_directory", pattern: "*", action: "ask" },
  ], [{ action: "shell", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }]);
  for (const enabled of [true, false]) {
    await writeSandboxDefault(f.config, { enabled, networkMode: "allow" });
    for (let run = 0; run < 2; run++) {
      const running = f.service.run(f.workspace, { command: "printf verified > result.txt; cat result.txt", sessionID: "chat", write: true, timeoutMs: 5000 }, { type: "host" }, new AbortController().signal, rules);
      const result = await running;
      expect(result.exitCode).toBe(0);
    }
  }
  expect(f.prompts).toHaveLength(0);
});

test("removing host consent does not bypass explicit project or agent folder denials", async () => {
  for (const source of ["project", "agent"]) {
    const f = await fixture([{ action: "*", resource: "*", effect: "allow" }]);
    await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
    if (source === "project") await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({
      permissions: [{ action: "external_directory", resource: "*", effect: "deny" }],
    }));
    const rules: AgentPermissionRule[] = source === "agent" ? [{ permission: "external_directory", pattern: "*", action: "deny" }] : [];
    await expect(f.service.run(f.workspace, { command: "echo blocked", sessionID: "chat", write: false, timeoutMs: 5000 },
      { type: "host" }, new AbortController().signal, rules)).rejects.toThrow("external_directory is blocked");
    expect(f.prompts).toHaveLength(0);
    expect(f.service.approvals.list()).toEqual([]);
  }
});

test("configured command approval remains denyable, chat-scoped and revocable with sandboxing off", async () => {
  const f = await fixture([{ action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" }]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
  const run = (sessionID: string, command = "echo consent-proof") => f.service.run(f.workspace,
    { command, sessionID, write: false, timeoutMs: 5000 }, { type: "host" }, new AbortController().signal);
  const declined = run("declined").catch(error => error);
  const [denial] = await waitForWebApproval(f.service);
  expect(denial.action).toBe("sandbox.bash");
  f.service.approvals.respond(denial.id, "deny");
  expect(await declined).toBeInstanceOf(Error);
  const first = run("approved");
  const [approval] = await waitForWebApproval(f.service);
  expect(approval.action).toBe("sandbox.bash");
  expect(approval.canRemember).toBe(true);
  f.service.approvals.respond(approval.id, "always");
  expect((await first).output).toContain("consent-proof");
  expect((await run("approved")).output).toContain("consent-proof");
  const other = run("other").catch(error => error);
  const [otherApproval] = await waitForWebApproval(f.service);
  f.service.approvals.respond(otherApproval.id, "deny");
  expect(await other).toBeInstanceOf(Error);
  expect(f.service.approvals.list()).toEqual([]);
  await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
  const revoked = run("approved").catch(error => error);
  const [again] = await waitForWebApproval(f.service);
  expect(again.sessionID).toBe("approved");
  f.service.approvals.respond(again.id, "deny");
  expect(await revoked).toBeInstanceOf(Error);
});


test("wiki shell requires protected execution and approved project mounts stay read-only and abort on revoke", async () => {
  let revoke = () => {};
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }], true, async run => {
    expect(run.signal.aborted).toBe(false);
    revoke();
    expect(run.signal.aborted).toBe(true);
    await expect(run.beforeCommit?.()).rejects.toMatchObject({ status: 403, code: "wiki_project_access_revoked" });
    run.signal.throwIfAborted();
  });
  const content = join(f.workspace.path, "..", "connected-project-documents");
  await mkdir(content); f.workspace.contentPath = await realpath(content);
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "Wiki project access", template: "blank" });
    const own = f.config.workspaces.find(item => item.id === wiki.workspaceId);
    if (!own) throw new Error("Missing wiki workspace");
    await grantWikiAgentSession(f.config, { sessionId: "wiki-chat", directory: own.path, scope: "owner" });
    const signal = new AbortController().signal;
    const origin = await verifiedWikiSessionOrigin(f.config, own, "wiki-chat", "owner", signal);
    const command = { command: "true", sessionID: "wiki-chat", write: true, timeoutMs: 1000 };
    await writeRuntimeOpencodeConfig(f.config, own.id, () => ({ permissions: [{ action: "external_directory", resource: `${f.workspace.contentPath}/*`, effect: "allow" }] }));
    await expect(f.service.run(own, command, { type: "host" }, signal)).rejects.toMatchObject({ code: "wiki_project_access_required" });
    grantWikiProjectAccess(f.config, "wiki-chat", { wikiId: wiki.id, projectId: f.workspace.id, root: f.workspace.contentPath, scope: "owner", origin: origin.generation }, wikiProjectAccessRevision(f.config, "wiki-chat"));
    revoke = () => revokeWikiProjectAccess(f.config, "wiki-chat", f.workspace.id);
    await expect(f.service.run(own, command, { type: "host" }, signal)).rejects.toMatchObject({
      status: 403, code: "wiki_project_access_revoked", message: "Project access was revoked. This operation was stopped. Request access again before retrying.",
    });
    const run = f.executions[0];
    expect(run.mounts[1]?.source).toBe(f.workspace.contentPath);
    expect(run.mounts.map(mount => [mount.target, mount.writable])).toEqual([["/workspace", true], ["/authorized/0", false]]);
    await writeSandboxDefault(f.config, { enabled: false, networkMode: "allow" });
    await expect(f.service.run(own, command, { type: "host" }, signal)).rejects.toMatchObject({ code: "wiki_sandbox_required" });
    expect(f.executions).toHaveLength(1);
  } finally { await store.close(); }
});


for (const registryChange of ["unregister", "path-change", "missing-folder"]) test(`stale wiki project grants cannot become writable mounts after ${registryChange}`, async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }]);
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "Protected project access", template: "blank" });
    const own = f.config.workspaces.find(item => item.id === wiki.workspaceId);
    if (!own) throw new Error("Missing wiki workspace");
    const root = await realpath(f.workspace.path), signal = new AbortController().signal;
    for (const sessionId of ["wiki-chat", "other-chat"]) {
      await grantWikiAgentSession(f.config, { sessionId, directory: own.path, scope: "owner" });
      const origin = await verifiedWikiSessionOrigin(f.config, own, sessionId, "owner", signal);
      grantWikiProjectAccess(f.config, sessionId, { wikiId: wiki.id, projectId: f.workspace.id, root, scope: "owner", origin: origin.generation }, wikiProjectAccessRevision(f.config, sessionId));
    }
    const command = { command: "true", sessionID: "wiki-chat", write: true, timeoutMs: 1000 };
    await f.service.run(own, command, { type: "host" }, signal);
    expect(f.executions[0].mounts.find(mount => mount.source === root)?.writable).toBe(false);
    const originalSignal = wikiProjectAccessSignal(f.config, "wiki-chat"), otherSignal = wikiProjectAccessSignal(f.config, "other-chat"), unrelatedSignal = wikiProjectAccessSignal(f.config, "unrelated-chat");
    if (registryChange === "unregister") {
      await unregisterWorkspace(f.config, f.workspace);
      expect(originalSignal.aborted).toBe(true); expect(otherSignal.aborted).toBe(true); expect(unrelatedSignal.aborted).toBe(false);
      expect(wikiProjectGrants(f.config, "wiki-chat")).toHaveLength(0);
      expect(wikiProjectGrants(f.config, "other-chat")).toHaveLength(0);
    } else if (registryChange === "path-change") {
      const moved = join(root, "../moved"); await mkdir(moved);
      f.config.workspaces = f.config.workspaces.map(item => item.id === f.workspace.id ? { ...item, path: moved } : item);
    } else await rm(root, { recursive: true });
    await f.service.run(own, command, { type: "host" }, signal);
    expect(f.executions[1].mounts).toHaveLength(1);
    expect(f.executions[1].mounts[0].target).toBe("/workspace");
    if (registryChange !== "missing-folder") {
      // An old generic allow rule must not revive the same read-only project as writable.
      await writeRuntimeOpencodeConfig(f.config, own.id, () => ({ permissions: [{ action: "external_directory", resource: `${root}/*`, effect: "allow" }] }));
      await expect(f.service.run(own, command, { type: "host" }, signal)).rejects.toMatchObject({ code: "wiki_project_access_required" });
      expect(f.executions).toHaveLength(2);
    }
  } finally { await store.close(); }
});

test("nested project registrations honor child-only and parent grants without broadening mounts", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }]);
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "Nested project access", template: "blank" });
    const own = f.config.workspaces.find(item => item.id === wiki.workspaceId);
    if (!own) throw new Error("Missing wiki workspace");
    const childPath = join(f.workspace.path, "child"); await mkdir(childPath);
    const child: WorkspaceInfo = { ...f.workspace, id: "nested-child", path: childPath };
    f.config.workspaces.push(child);
    const signal = new AbortController().signal;
    await grantWikiAgentSession(f.config, { sessionId: "wiki-chat", directory: own.path, scope: "owner" });
    const origin = await verifiedWikiSessionOrigin(f.config, own, "wiki-chat", "owner", signal);
    const grant = async (project: WorkspaceInfo) => grantWikiProjectAccess(f.config, "wiki-chat", { wikiId: wiki.id, projectId: project.id, root: await realpath(project.path), scope: "owner", origin: origin.generation }, wikiProjectAccessRevision(f.config, "wiki-chat"));
    await grant(child);
    const command = { command: "true", sessionID: "wiki-chat", write: true, timeoutMs: 1000 };
    await f.service.run(own, command, { type: "host" }, signal);
    expect(f.executions[0].mounts.map(mount => [mount.source, mount.writable])).toEqual([[await realpath(own.path), true], [await realpath(child.path), false]]);
    const check = (source: string) => wikiProjectSandboxMounts(f.config, wiki.id, new Set([own.id]), "wiki-chat", origin.generation, "owner", [{ source, target: "/authorized/0", writable: true }]);
    await expect(check(f.workspace.path)).rejects.toMatchObject({ code: "wiki_project_access_required" });
    await expect(check(join(f.workspace.path, ".."))).rejects.toMatchObject({ code: "wiki_project_mount_too_broad" });
    revokeWikiProjectAccess(f.config, "wiki-chat", child.id);
    await grant(f.workspace);
    await f.service.run(own, command, { type: "host" }, signal);
    expect(f.executions[1].mounts.map(mount => [mount.source, mount.writable])).toEqual([[await realpath(own.path), true], [await realpath(f.workspace.path), false]]);
    expect((await check(child.path))[0].writable).toBe(false);
  } finally { await store.close(); }
});

test("unregistering a project aborts an active wiki command before it can commit", async () => {
  let removeProject = async () => {};
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }], true, async run => {
    await removeProject();
    expect(run.signal.aborted).toBe(true);
    await expect(run.beforeCommit?.()).rejects.toThrow();
  });
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "Active project access", template: "blank" });
    const own = f.config.workspaces.find(item => item.id === wiki.workspaceId);
    if (!own) throw new Error("Missing wiki workspace");
    const signal = new AbortController().signal;
    await grantWikiAgentSession(f.config, { sessionId: "wiki-chat", directory: own.path, scope: "owner" });
    const origin = await verifiedWikiSessionOrigin(f.config, own, "wiki-chat", "owner", signal);
    grantWikiProjectAccess(f.config, "wiki-chat", { wikiId: wiki.id, projectId: f.workspace.id, root: await realpath(f.workspace.path), scope: "owner", origin: origin.generation }, wikiProjectAccessRevision(f.config, "wiki-chat"));
    removeProject = async () => { await unregisterWorkspace(f.config, f.workspace); };
    await f.service.run(own, { command: "true", sessionID: "wiki-chat", write: true, timeoutMs: 1000 }, { type: "host" }, signal);
  } finally { await store.close(); }
});


test("a new read-only project boundary cannot commit an older writable mount", async () => {
  let addProject = async () => {};
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }], true, async run => {
    expect(run.mounts.find(mount => mount.target === "/authorized/0")?.writable).toBe(true);
    await addProject();
    await expect(run.beforeCommit?.()).rejects.toMatchObject({ code: "wiki_project_access_changed" });
  });
  const store = new WikiStore(f.config);
  try {
    const wiki = await store.create({ name: "Changing project boundaries", template: "blank" });
    const own = f.config.workspaces.find(item => item.id === wiki.workspaceId);
    if (!own) throw new Error("Missing wiki workspace");
    const external = join(f.workspace.path, "../external"); await mkdir(external);
    await writeRuntimeOpencodeConfig(f.config, own.id, () => ({ permissions: [{ action: "external_directory", resource: `${external}/*`, effect: "allow" }] }));
    const signal = new AbortController().signal;
    await grantWikiAgentSession(f.config, { sessionId: "wiki-chat", directory: own.path, scope: "owner" });
    const origin = await verifiedWikiSessionOrigin(f.config, own, "wiki-chat", "owner", signal);
    addProject = async () => {
      f.config.workspaces.push({ ...f.workspace, id: "new-project", path: external });
      grantWikiProjectAccess(f.config, "wiki-chat", { wikiId: wiki.id, projectId: "new-project", root: await realpath(external), scope: "owner", origin: origin.generation }, wikiProjectAccessRevision(f.config, "wiki-chat"));
    };
    await f.service.run(own, { command: "true", sessionID: "wiki-chat", write: true, timeoutMs: 1000 }, { type: "host" }, signal);
  } finally { await store.close(); }
});

test("remembered network approval covers identical requests in the chat and its subtasks", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork();
  const input = webInput("https://example.com/document");
  const run = (request = input, lineage = [request.sessionID]) => f.service.web(f.workspace, request,
    { type: "host" }, new AbortController().signal, [], lineage, net.send);
  const first = run();
  const [approval] = await waitForWebApproval(f.service);
  expect(approval.canRemember).toBe(true);
  f.service.approvals.respond(approval.id, "always");
  await first;
  await run();
  expect(f.service.approvals.list()).toEqual([]);
  expect(net.sent).toHaveLength(2);

  await run({ ...input, sessionID: "child" }, ["child", input.sessionID]);
  expect(f.service.approvals.list()).toEqual([]);
  expect(net.sent).toHaveLength(3);
  for (const request of [{ ...input, sessionID: "unrelated" }, { ...input, url: "https://example.com/other-document" }]) {
    const result = run(request).catch(error => error);
    const [changed] = await waitForWebApproval(f.service);
    f.service.approvals.respond(changed.id, "deny");
    expect(await result).toBeInstanceOf(Error);
  }
  expect(net.sent).toHaveLength(3);
  await writeRuntimeOpencodeConfig(f.config, GLOBAL_TOOL_PERMISSIONS_ID, () => ({ permissions: [{ action: "webfetch", resource: "*", effect: "deny" }] }));
  await expect(run()).rejects.toThrow("blocked by your permissions");
  expect(net.sent).toHaveLength(3);
});

test("remembered shell approval settles queued subtasks and checks each helper's restrictions", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "ask" }]);
  await writeSandboxDefault(f.config, { enabled: true, networkMode: "allow" });
  const run = (sessionID: string, rules: AgentPermissionRule[] = [], command = "extract same-document.pdf", workdir?: string) => f.service.run(f.workspace,
    { command, workdir, sessionID, description: "extract same-document.pdf", write: false, timeoutMs: 5000 }, { type: "host" },
    new AbortController().signal, rules, sessionID === "parent" ? [sessionID] : [sessionID, "parent"]);
  const first = run("child-a");
  const second = run("child-b", [{ permission: "bash", pattern: "*", action: "ask" }]);
  for (let attempt = 0; attempt < 100 && f.service.approvals.list().length < 2; attempt++) await Bun.sleep(10);
  expect(f.service.approvals.list()).toHaveLength(2);
  f.service.approvals.respond(f.service.approvals.list()[0].id, "always");
  expect((await Promise.all([first, second])).every(result => result.exitCode === 0)).toBe(true);
  expect(f.service.approvals.list()).toEqual([]);
  await run("parent");
  await run("late-helper", [{ permission: "bash", pattern: "extract *", action: "ask" }]);
  expect(f.service.approvals.list()).toEqual([]);
  await expect(run("denied-helper", [{ permission: "bash", pattern: "*", action: "deny" }])).rejects.toThrow("bash is blocked");
  const changed = run("changed", [], "extract another-document.pdf").catch(error => error);
  const [request] = await waitForWebApproval(f.service);
  f.service.approvals.respond(request.id, "deny");
  expect(await changed).toBeInstanceOf(Error);
  const changedDirectory = run("changed-directory", [], "extract same-document.pdf", "/workspace/another-folder").catch(error => error);
  const [directoryRequest] = await waitForWebApproval(f.service);
  f.service.approvals.respond(directoryRequest.id, "deny");
  expect(await changedDirectory).toBeInstanceOf(Error);
});

test("unchanged config writes retain remembered network approval but permission changes revoke it", async () => {
  const f = await fixture([{ action: "webfetch", resource: "*", effect: "allow" }]);
  const net = observedWebNetwork();
  const run = () => f.service.web(f.workspace, webInput("https://example.com/document"),
    { type: "host" }, new AbortController().signal, [], undefined, net.send);
  const first = run();
  const [approval] = await waitForWebApproval(f.service);
  f.service.approvals.respond(approval.id, "always");
  await first;
  await run();
  expect(f.service.approvals.list()).toEqual([]);

  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, current => current);
  await writeRuntimeOpencodeConfig(f.config, GLOBAL_TOOL_PERMISSIONS_ID, current => current);
  await run();
  expect(f.service.approvals.list()).toEqual([]);
  expect(net.sent).toHaveLength(3);

  await writeRuntimeOpencodeConfig(f.config, GLOBAL_TOOL_PERMISSIONS_ID, () => ({ permissions: [{ action: "webfetch", resource: "*", effect: "ask" }] }));
  const repeated = run().catch(error => error);
  const [again] = await waitForWebApproval(f.service);
  expect(again.network).toEqual(approval.network);
  expect(again.sessionID).toBe(approval.sessionID);
  f.service.approvals.respond(again.id, "deny");
  expect(await repeated).toBeInstanceOf(Error);
  expect(net.sent).toHaveLength(3);
});


test("corrupt execution settings block commands and web before runtime, DNS or prompts, and allow explicit repair", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "webfetch", resource: "*", effect: "allow" }]);
  const db = new Database(join(runtimeStorageDir(f.config), "runtime.sqlite"));
  const net = observedWebNetwork();
  try {
    for (const malformed of ["{", "[]", JSON.stringify({ sandbox: { enabled: true, networkMode: "typo" } }), JSON.stringify({ sandbox: { enabled: "false", networkMode: "allow" } })]) {
      db.run("UPDATE native_runtime_configs SET config_json = ? WHERE workspace_id = ?", [malformed, SANDBOX_DEFAULT_ID]);
      await expect(f.run()).rejects.toThrow("Saved native settings could not be loaded safely");
      await expect(effectiveSandbox(f.config, f.workspace.id, [])).rejects.toMatchObject({ details: { settingsScope: "application" } });
      await expect(f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send)).rejects.toThrow("Saved native settings could not be loaded safely");
      expect(f.executions).toHaveLength(0);
      expect(f.prompts).toHaveLength(0);
      expect(net.resolved).toHaveLength(0);
      expect(net.sent).toHaveLength(0);
    }
    await writeSandboxDefault(f.config, { enabled: true, networkMode: "block" });
    expect(await effectiveSandbox(f.config, f.workspace.id, [])).toMatchObject({ enabled: true, networkMode: "block" });
    await f.run();
    expect(f.executions).toHaveLength(1);
    await writeSessionSandbox(f.config, f.workspace.id, "weather", { enabled: true, networkMode: "block" });
    db.run("UPDATE native_runtime_configs SET config_json = ? WHERE workspace_id = ?", ["{", sandboxSessionId(f.workspace.id, "weather")]);
    await expect(f.service.web(f.workspace, webInput(), { type: "host" }, new AbortController().signal, [], undefined, net.send)).rejects.toThrow("Saved native settings could not be loaded safely");
    await expect(effectiveSandbox(f.config, f.workspace.id, ["weather"])).rejects.toMatchObject({ details: { settingsScope: "session" } });
    await writeSessionSandbox(f.config, f.workspace.id, "weather", null);
    expect(await effectiveSandbox(f.config, f.workspace.id, ["weather"])).toMatchObject({ enabled: true, networkMode: "block" });
  } finally { db.close(); }
});


test("chat folder approvals mount only for that chat and keep narrower denials effective", async () => {
  const f = await fixture([]);
  const external = await mkdtemp(join(tmpdir(), "sandbox-chat-folder-")); roots.push(external);
  const rules: AgentPermissionRule[] = [{ permission: "external_directory", pattern: `${external}/*`, action: "allow", session: true }];
  await f.service.run(f.workspace, { command: "true", write: false, timeoutMs: 1000, sessionID: "approved-chat" }, { type: "host" }, new AbortController().signal, rules);
  expect(f.executions[0].mounts.map(mount => mount.source)).toEqual([await realpath(f.workspace.path), await realpath(external)]);
  await f.service.run(f.workspace, { command: "true", write: false, timeoutMs: 1000, sessionID: "another-chat" }, { type: "host" }, new AbortController().signal, []);
  expect(f.executions[1].mounts.map(mount => mount.source)).toEqual([await realpath(f.workspace.path)]);
  await expect(f.service.run(f.workspace, { command: "true", write: false, timeoutMs: 1000, sessionID: "approved-chat" }, { type: "host" }, new AbortController().signal,
    [...rules, { permission: "external_directory", pattern: `${external}/private/*`, action: "deny", session: true }])).rejects.toThrow("blocked by your permissions");
  expect(f.executions).toHaveLength(2);
});

test("native remembered folder approvals feed project sandbox mounts and are revocable without native config copies", async () => {
  const f = await fixture([]);
  const external = await mkdtemp(join(tmpdir(), "sandbox-native-folder-")); roots.push(external);
  const siblingPath = await mkdtemp(join(tmpdir(), "sandbox-native-sibling-")); roots.push(siblingPath);
  const sibling: WorkspaceInfo = { ...f.workspace, id: "ws_sibling", path: siblingPath };
  f.config.workspaces.push(sibling); f.config.authorizedRoots.push(siblingPath);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, current => ({ ...current,
    projectPermissionApprovals: [{ id: "psv_folder", action: "external_directory", resources: [`${external}/*`], createdAt: 1 }],
  }));
  await f.run();
  expect(f.executions[0].mounts.map(mount => mount.source)).toEqual([await realpath(f.workspace.path), await realpath(external)]);
  expect((await readRuntimeOpencodeConfig(f.config, f.workspace.id)).permissions).toBeUndefined();
  await f.service.run(sibling, { command: "true", write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal);
  expect(f.executions[1].mounts.map(mount => mount.source)).toEqual([await realpath(siblingPath)]);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, current => ({ ...current,
    permissions: [{ action: "external_directory", resource: `${external}/private/*`, effect: "deny" }],
  }));
  await expect(f.run()).rejects.toThrow("scoped folder denial");
  expect(f.executions).toHaveLength(2);
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, current => ({ ...current, permissions: [], projectPermissionApprovals: [] }));
  await f.run();
  expect(f.executions[2].mounts.map(mount => mount.source)).toEqual([await realpath(f.workspace.path)]);
});

test("local project home and connected documents share existing sandbox permissions and separate mounts", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }, { action: "read", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }]);
  const content = await realpath(await mkdtemp(join(tmpdir(), "sandbox-content-"))); roots.push(content);
  const additional = await realpath(await mkdtemp(join(tmpdir(), "sandbox-additional-"))); roots.push(additional);
  f.workspace.path = await realpath(f.workspace.path);
  f.workspace.contentPath = content;
  await writeRuntimeOpencodeConfig(f.config, f.workspace.id, () => ({ permissions: [{ action: "external_directory", resource: `${additional}/*`, effect: "allow" }] }));
  await f.service.run(f.workspace, { command: `cat "${content}/contract.txt"`, workdir: content, write: true, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal);
  expect(f.executions[0].mounts).toEqual([
    { source: f.workspace.path, target: "/workspace", writable: true },
    { source: content, target: "/authorized/0", writable: true },
    { source: additional, target: "/authorized/1", writable: true },
  ]);
  expect(f.executions[0].cwd).toBe("/authorized/0");
  expect(f.executions[0].command).toBe('cat "/authorized/0/contract.txt"');
  await rm(content, { recursive: true });
  await f.run();
  expect(f.executions[1].mounts.map(mount => mount.source)).toEqual([f.workspace.path, additional]);
  const nested = join(f.workspace.path, "files");
  await mkdir(nested);
  f.workspace.contentPath = nested;
  await f.service.run(f.workspace, { command: "true", workdir: nested, write: false, timeoutMs: 1000 }, { type: "host" }, new AbortController().signal);
  expect(f.executions[2].cwd).toBe("/workspace/files");
  expect(f.executions[2].mounts.map(mount => mount.source)).toEqual([f.workspace.path, additional]);
});
