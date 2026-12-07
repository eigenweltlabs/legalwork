import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backgroundWork, createRemoteBackgroundWork, remoteBackgroundWork, watchUserInput } from "./background-work.mjs";
import { createServerProcessHost, createServerProcessStatus, serverProcessMode, serverStartOptions, SERVER_PROCESS_SETTING_FILE } from "./server-process-host.mjs";

/** A fake utility process: records what main sends, lets the test answer as the server would. */
function fakeChild(pid) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    sent: [],
    killed: false,
    postMessage(message) { child.sent.push(message); child.emit("posted", message); },
    kill() { child.killed = true; child.pid = undefined; setImmediate(() => child.emit("exit", 1)); return true; },
    reply(type, fields) { child.emit("message", { type, ...fields }); },
    exit(code) { child.pid = undefined; child.emit("exit", code); },
  });
  return child;
}

function harness(options = {}) {
  const children = [];
  const states = [];
  const host = createServerProcessHost({
    fork: () => {
      const child = fakeChild(1000 + children.length);
      children.push(child);
      // Answer the start like a healthy server process, unless the test drives it.
      child.on("posted", (message) => {
        if (message.type === "start" && !options.manualStart) {
          setImmediate(() => child.reply("started", { port: message.options.server.port || 4100, url: `http://127.0.0.1:${message.options.server.port || 4100}`, wordAddinPort: null, selectedWorkspaceId: "ws" }));
        }
      });
      return child;
    },
    entryPath: "/app/electron/server-process.mjs",
    logsDirectory: () => "/logs",
    restartDelaysMs: [1, 1, 1],
    maxCrashes: options.maxCrashes ?? 5,
    stopTimeoutMs: 50,
    onStateChange: (state) => states.push(state.state),
    ...(options.backgroundWork ? { backgroundWork: options.backgroundWork } : {}),
  });
  return { host, children, states };
}

const embedded = (extra = {}) => ({
  host: "127.0.0.1", port: 0, token: "client-token", hostToken: "host-token", workspaces: [], configPath: "/cfg/server.json",
  manageOpencode: true, defaultApprovalMode: "auto",
  rawHttpNodeExecutable: () => "/node", toolImageRasterRuntime: () => { throw new Error("no image runtime"); },
  ...extra,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(check()); };

test("the mode switch defaults to the server process and honours the environment and the saved setting", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "server-process-mode-"));
  try {
    assert.equal(serverProcessMode({ env: {} }), "utility");
    assert.equal(serverProcessMode({ env: { LEGALWORK_SERVER_PROCESS: "in-process" } }), "in-process");
    writeFileSync(path.join(directory, SERVER_PROCESS_SETTING_FILE), JSON.stringify({ mode: "in-process" }));
    assert.equal(serverProcessMode({ env: {}, userDataDirectory: directory }), "in-process");
    assert.equal(serverProcessMode({ env: { LEGALWORK_SERVER_PROCESS: "utility" }, userDataDirectory: directory }), "utility");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("start options carry plain values and hook flags, never functions", () => {
  const options = serverStartOptions(embedded({ requestHostApproval: async () => "allow", pickDirectory: async () => null }));
  assert.equal(options.server.token, "client-token");
  assert.deepEqual(options.rawHttpNodeExecutable, { value: "/node" });
  assert.deepEqual(options.toolImageRasterRuntime, { error: "no image runtime" });
  assert.deepEqual(options.hooks, { approval: true, support: false, pickDirectory: true, renderHtmlPdf: false, decryptLegacySecrets: false, recorder: false });
  assert.equal(JSON.stringify(options).includes("function"), false);
  assert.doesNotThrow(() => structuredClone(options));
  assert.throws(() => serverStartOptions(embedded({ opencodeCandidateBuild: {} })), /in-process server/);
});

test("boots the process, reports listening, and answers host calls with abort", async () => {
  const listening = [];
  const { host, children } = harness();
  const approvals = [];
  const handle = await host.start(embedded({
    onListening: (connection) => listening.push(connection),
    requestHostApproval: (request, signal) => new Promise((resolve) => { approvals.push(request.id); signal.addEventListener("abort", () => resolve("deny")); }),
    pickDirectory: async (options) => `/picked/${options.title}`,
  }), { serverDistDirectory: "/app/server/dist" });
  const child = children[0];
  assert.deepEqual(child.sent[0], { type: "boot", serverDistDirectory: "/app/server/dist", logsDirectory: "/logs" });
  assert.equal(child.sent[1].type, "start");
  assert.equal(handle.port, 4100);
  child.reply("listening", { port: 4100, url: "http://127.0.0.1:4100" });
  assert.deepEqual(listening, [{ port: 4100, url: "http://127.0.0.1:4100" }]);

  child.reply("call", { id: 7, kind: "pickDirectory", input: [{ title: "Docs" }] });
  await until(() => child.sent.some((message) => message.type === "result" && message.id === 7));
  assert.deepEqual(child.sent.find((message) => message.id === 7), { type: "result", id: 7, ok: true, value: "/picked/Docs" });

  child.reply("call", { id: 8, kind: "approval", input: [{ id: "approval-1" }] });
  await until(() => approvals.length === 1);
  child.reply("abort", { id: 8 });
  await until(() => child.sent.some((message) => message.id === 8));
  assert.deepEqual(child.sent.find((message) => message.id === 8), { type: "result", id: 8, ok: true, value: "deny" });

  child.reply("call", { id: 9, kind: "nope", input: [] });
  await until(() => child.sent.some((message) => message.id === 9));
  assert.equal(child.sent.find((message) => message.id === 9).ok, false);
});

test("server calls resolve with the result and reject when the process exits", async () => {
  const { host, children } = harness();
  const handle = await host.start(embedded(), { serverDistDirectory: "/dist" });
  const child = children[0];
  const support = handle.startupSupport(true);
  const call = child.sent.at(-1);
  assert.deepEqual({ type: call.type, kind: call.kind, input: call.input }, { type: "call", kind: "startupSupport", input: [true] });
  child.reply("result", { id: call.id, ok: true, value: { authenticated: false, contact: null } });
  assert.deepEqual(await support, { authenticated: false, contact: null });

  const requests = handle.startupRequestsAccount();
  const requestsCall = child.sent.at(-1);
  assert.deepEqual({ type: requestsCall.type, kind: requestsCall.kind, input: requestsCall.input }, { type: "call", kind: "startupRequestsAccount", input: [] });
  child.reply("result", { id: requestsCall.id, ok: true, value: null });
  assert.equal(await requests, null);

  const failing = handle.configView();
  const view = child.sent.at(-1);
  child.reply("result", { id: view.id, ok: false, error: { message: "boom", status: 503, code: "server_starting" } });
  await assert.rejects(failing, { message: "boom", status: 503, code: "server_starting" });

  const lost = handle.configView();
  child.exit(1);
  await assert.rejects(lost, /exited/);
});

test("the engine view refreshes the cached engine state used by synchronous callers", async () => {
  const { host, children } = harness();
  const handle = await host.start(embedded(), { serverDistDirectory: "/dist" });
  const child = children[0];
  assert.equal(handle.managedOpencodeStatus(), null);
  const pending = handle.configView();
  const call = child.sent.at(-1);
  child.reply("result", { id: call.id, ok: true, value: { config: { workspaces: [], opencodeBaseUrl: "http://127.0.0.1:5000" }, engine: { running: true, pid: 55 }, execution: null } });
  assert.equal((await pending).opencodeBaseUrl, "http://127.0.0.1:5000");
  assert.deepEqual(handle.managedOpencodeStatus(), { running: true, pid: 55 });
});

test("a crashed server process is restarted on the same port and the host is told", async () => {
  const { host, children, states } = harness();
  const restarted = [];
  const handle = await host.start(embedded({ port: 4321 }), { serverDistDirectory: "/dist", onRestarted: (value) => { restarted.push(value.port); } });
  children[0].exit(3);
  await until(() => restarted.length === 1);
  assert.equal(children.length, 2);
  assert.equal(children[1].sent[1].options.server.port, 4321);
  assert.equal(children[1].sent[1].options.server.token, "client-token");
  assert.deepEqual(restarted, [4321]);
  assert.deepEqual(handle.processState(), { mode: "utility", state: "ready", pid: 1001, restarts: 1, lastExitCode: 3 });
  assert.ok(states.includes("restarting"));
});

test("gives up after too many exits and reports the error state", async () => {
  const { host, children } = harness({ maxCrashes: 2 });
  const handle = await host.start(embedded({ port: 4321 }), { serverDistDirectory: "/dist" });
  for (let crash = 0; crash < 3; crash++) {
    await until(() => children.length === crash + 1 && handle.processState().state === "ready");
    children[crash].exit(9);
  }
  await until(() => handle.processState().state === "error");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(children.length, 3);
  await assert.rejects(handle.configView(), /not running/);
});

test("the window status says stopped only once the supervisor gives up, with the default limits", async () => {
  const published = [];
  const status = createServerProcessStatus((value) => published.push(value));
  // Default maxCrashes: the 6th exit within 10 minutes stops the restarts (as on the release candidate).
  const children = [];
  const host = createServerProcessHost({
    fork: () => {
      const child = fakeChild(2000 + children.length);
      children.push(child);
      child.on("posted", (message) => {
        if (message.type === "start") setImmediate(() => child.reply("started", { port: 4321, url: "http://127.0.0.1:4321", wordAddinPort: null, selectedWorkspaceId: "ws" }));
      });
      return child;
    },
    entryPath: "/app/electron/server-process.mjs",
    logsDirectory: () => "/logs",
    restartDelaysMs: [1],
    onStateChange: status.onStateChange,
  });
  const handle = await host.start(embedded({ port: 4321 }), { serverDistDirectory: "/dist" });
  assert.deepEqual(status.status(), { stopped: false });
  for (let exit = 0; exit < 5; exit++) {
    await until(() => children.length === exit + 1 && handle.processState().state === "ready");
    children[exit].exit(1);
    // Restarting (exits 1 to 5): nothing for the window.
    assert.equal(handle.processState().state, "restarting");
    assert.deepEqual(status.status(), { stopped: false });
  }
  await until(() => children.length === 6 && handle.processState().state === "ready");
  assert.deepEqual(published, []);
  children[5].exit(1);
  assert.equal(handle.processState().state, "error");
  assert.deepEqual(status.status(), { stopped: true });
  assert.deepEqual(published, [{ stopped: true }]);
  // Read later (a window opened after the stop) it is still stopped, and no restart follows.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(children.length, 6);
  assert.deepEqual(status.status(), { stopped: true });
});

test("the window status clears when a new start brings the server back; restarts alone never stop it", () => {
  const published = [];
  const status = createServerProcessStatus((value) => published.push(value));
  for (const state of /** @type {const} */ (["starting", "ready", "restarting", "restarting", "ready", "stopped"])) status.onStateChange({ state });
  assert.deepEqual(published, []);
  status.onStateChange({ state: "error" });
  status.onStateChange({ state: "error" });
  status.onStateChange({ state: "starting" });
  assert.deepEqual(published, [{ stopped: true }, { stopped: false }]);
});

test("in-process mode has no supervisor, so the window status is never stopped", () => {
  // main.mjs wires onStateChange only into createServerProcessHost, which exists only in "utility" mode.
  const status = createServerProcessStatus(() => assert.fail("nothing reports in-process"));
  assert.deepEqual(status.status(), { stopped: false });
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /serverProcess: [^\n]*=== "utility" \? createServerProcessHost\(\{[\s\S]*?onStateChange: serverProcessStatus\.onStateChange,\n {2}\}\) : null,/);
  assert.equal(main.match(/serverProcessStatus\.onStateChange/g)?.length, 1);
});

test("a failed start rejects without restarting", async () => {
  const { host, children } = harness({ manualStart: true });
  const starting = host.start(embedded(), { serverDistDirectory: "/dist" });
  await tick();
  children[0].reply("startFailed", { error: { message: "port in use" } });
  await assert.rejects(starting, /port in use/);
  children[0].exit(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(children.length, 1);
});

test("stop asks the server to stop, then ends the process; no restart after stop", async () => {
  const { host, children } = harness();
  const handle = await host.start(embedded(), { serverDistDirectory: "/dist" });
  const child = children[0];
  child.on("posted", (message) => {
    if (message.type === "call" && message.kind === "stop") setImmediate(() => { child.reply("result", { id: message.id, ok: true, value: null }); child.exit(0); });
  });
  await handle.stop();
  assert.equal(child.killed, false);
  assert.equal(handle.processState().state, "stopped");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(children.length, 1);
});

test("stop kills a server process that does not answer", async () => {
  const { host, children } = harness();
  const handle = await host.start(embedded(), { serverDistDirectory: "/dist" });
  await handle.stop();
  assert.equal(children[0].killed, true);
  assert.equal(children.length, 1);
});

test("vault access goes through the server process; schemas are applied in main", async () => {
  const { host, children } = harness();
  const directory = mkdtempSync(path.join(os.tmpdir(), "server-dist-"));
  writeFileSync(path.join(directory, "browser-passwords.js"), "export class BrowserPasswordStore { constructor(vault) { this.vault = vault; } matchesEntryWebsite(saved, url) { return saved.origin === new URL(url).origin; } }");
  try {
    const handle = await host.start(embedded(), { serverDistDirectory: directory });
    const child = children[0];
    child.on("posted", (message) => {
      if (message.type !== "call") return;
      const answers = { vaultGetEntry: { token: "t" }, vaultSetEntry: true, vaultReady: null, browserPasswordsList: [{ id: "p" }] };
      setImmediate(() => child.reply("result", { id: message.id, ok: true, value: answers[message.kind] }));
    });
    const { vault, lock } = await handle.credentialVault();
    const browserPasswords = await handle.browserPasswords();
    const schema = { parse: (value) => ({ ...value, parsed: true }) };
    await vault.ready();
    assert.deepEqual(await vault.getEntry("k", schema), { token: "t", parsed: true });
    assert.equal(await vault.setEntry("k", schema, { token: "u" }), true);
    assert.deepEqual(child.sent.find((message) => message.kind === "vaultSetEntry").input, ["k", { token: "u", parsed: true }]);
    assert.deepEqual(await browserPasswords.list("https://example.com"), [{ id: "p" }]);
    assert.equal(browserPasswords.matchesEntryWebsite({ origin: "https://example.com" }, "https://example.com/login"), true);
    const order = [];
    await Promise.all([
      lock("key", async () => { order.push("a1"); await tick(); order.push("a2"); }),
      lock("key", async () => { order.push("b"); }),
    ]);
    assert.deepEqual(order, ["a1", "a2", "b"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const workState = (jobs = []) => ({ limits: { transcription: { threads: 3, idleUnloadMs: 1000, stallMs: 2000 } }, jobs });

test("the server process's scheduler reaches main over the parent port; an exit releases main's jobs until the restart", async () => {
  const priorities = [];
  const work = createRemoteBackgroundWork({ setProcessPriority: (pid, priority) => priorities.push([pid, priority]) });
  const { host, children } = harness({ backgroundWork: work });
  await host.start(embedded(), { serverDistDirectory: "/dist" });
  const first = children[0];
  assert.equal(work.connected, false, "nothing before the server process reports");

  first.reply("workState", workState([{ id: "prep", kind: "document-preparation", origin: "user", label: "2 documents", state: "running", cancellable: true, queuedAt: 1 }]));
  assert.equal(work.connected, true);
  assert.equal(work.limits.transcription.threads, 3, "limits arrive with the first state");

  let cancelled = 0;
  const job = work.start({ kind: "transcription", origin: "user", label: "call.m4a", cancel: () => { cancelled++; } });
  job.bindProcess(77, os.constants.priority.PRIORITY_NORMAL);
  assert.deepEqual(first.sent.at(-1), { type: "workStart", id: job.id, kind: "transcription", origin: "user", label: "call.m4a", cancellable: true });
  first.reply("workState", workState([
    { id: "prep", kind: "document-preparation", origin: "user", label: "2 documents", state: "running", cancellable: true, queuedAt: 1 },
    { id: job.id, kind: "transcription", origin: "user", label: "call.m4a", state: "queued", position: 1, waitingFor: "2 documents", cancellable: true, queuedAt: 2 },
  ]));
  assert.equal(job.state, "queued");
  assert.equal(work.snapshot().find((item) => item.id === job.id).waitingFor, "2 documents");
  first.reply("workCancel", { id: job.id });
  assert.equal(cancelled, 1);

  // The process dies while the import waits: it runs on without the governor instead of waiting for ever.
  let started = false;
  void job.started.then(() => { started = true; });
  first.exit(9);
  await tick();
  assert.equal(work.connected, false);
  assert.equal(started, true);
  assert.equal(job.state, "running");
  assert.equal(job.pace, "run");
  assert.deepEqual(priorities.at(-1), [77, os.constants.priority.PRIORITY_BELOW_NORMAL]);

  await until(() => children.length === 2);
  const second = children[1];
  second.reply("workState", workState());
  assert.equal(work.connected, true);
  const sentBefore = second.sent.length;
  job.finish();
  work.noteInput();
  assert.deepEqual(second.sent.slice(sentBefore), [{ type: "workInput" }], "the released job is not reported to the new server");
  assert.ok(!first.sent.some((message) => message.type === "workFinish"));
});

test("in-process mode: main uses the scheduler registered in its own process, and nothing without one", () => {
  const key = Symbol.for("legalwork.backgroundWork");
  assert.equal(remoteBackgroundWork.connected, false);
  assert.equal(backgroundWork(), null, "no server loaded yet");
  let inputs = 0;
  const local = { start() {}, noteInput() { inputs++; }, snapshot: () => [], subscribe: () => () => {}, limits: { transcription: { threads: 2 } } };
  globalThis[key] = local;
  try {
    assert.equal(backgroundWork(), local);
    const app = new EventEmitter();
    watchUserInput(/** @type {any} */ (app));
    const contents = new EventEmitter();
    app.emit("web-contents-created", {}, contents);
    contents.emit("input-event", {}, { type: "keyDown" });
    contents.emit("input-event", {}, { type: "mouseMove" });
    assert.equal(inputs, 1);
  } finally {
    delete globalThis[key];
  }
});
