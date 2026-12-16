// Runs the LegalWork server in its own Electron utility process instead of the
// main process, so server work cannot freeze the window and window work cannot
// delay requests. The window still reaches the server over the local HTTP API;
// this module supervises the process (start early, restart with back-off, stop
// on quit or update) and answers the host capabilities the server asks for over
// the parent port (apps/server/src/host-channel.ts).
//
// Switch: LEGALWORK_SERVER_PROCESS=in-process (old mode) | utility (default), or
// {"mode": "in-process" | "utility"} in <userData>/legalwork-server-process.json.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { remoteBackgroundWork } from "./background-work.mjs";

/** @typedef {import("../../server/src/host-channel.js").HostCalls} HostCalls */
/** @typedef {import("../../server/src/host-channel.js").HostStartOptions} HostStartOptions */
/** @typedef {import("../../server/src/host-channel.js").ServerCalls} ServerCalls */
/** @typedef {import("../../server/src/host-channel.js").ServerProcessView} ServerProcessView */
/** @typedef {import("../../server/src/host-channel.js").SerializedError} SerializedError */
/** @typedef {import("../../server/src/host-channel.js").ChannelMessage} ChannelMessage */
/**
 * The options runtime.mjs passes to startEmbeddedServer (apps/server/src/embedded.ts); typed loosely here so the
 * Electron type check does not pull in the whole server.
 * @typedef {Record<string, any>} EmbeddedServerOptions
 */
/** @typedef {"starting" | "ready" | "restarting" | "error" | "stopped"} ServerProcessState */
/**
 * @typedef {{
 *   postMessage(message: unknown): void,
 *   on(event: "message", listener: (data: unknown) => void): unknown,
 *   on(event: "exit", listener: (code: number) => void): unknown,
 *   once(event: "exit", listener: (code: number) => void): unknown,
 *   kill(): boolean,
 *   pid?: number,
 * }} ServerChild
 */

export const SERVER_PROCESS_SETTING_FILE = "legalwork-server-process.json";

/**
 * @param {{ env?: NodeJS.ProcessEnv, userDataDirectory?: string }} [options]
 * @returns {"utility" | "in-process"}
 */
export function serverProcessMode({ env = process.env, userDataDirectory } = {}) {
  const fromEnv = env.LEGALWORK_SERVER_PROCESS?.trim().toLowerCase();
  if (fromEnv === "in-process" || fromEnv === "utility") return fromEnv;
  if (userDataDirectory) {
    try {
      const saved = JSON.parse(readFileSync(path.join(userDataDirectory, SERVER_PROCESS_SETTING_FILE), "utf8"))?.mode;
      if (saved === "in-process" || saved === "utility") return saved;
    } catch {
      // No setting: default.
    }
  }
  return "utility";
}

/** Main → window event with the server process status the window shows (preload: serverProcess.onStatus). */
export const SERVER_PROCESS_STATUS_EVENT = "legalwork:server-process:status";

/**
 * What the windows learn about the server process. Only one state is a notice: the supervisor
 * gave up restarting it ("error"), so LegalWork has to be restarted. Restarts in progress stay
 * silent (one exit recovers in about 3 s). Only the supervisor reports here, so in-process mode
 * (no server process) is never stopped.
 * @param {(status: { stopped: boolean }) => void} publish called when `stopped` changes
 */
export function createServerProcessStatus(publish) {
  let stopped = false;
  const status = () => ({ stopped });
  return {
    status,
    /** @param {{ state: ServerProcessState }} change the supervisor's onStateChange report */
    onStateChange(change) {
      if ((change.state === "error") === stopped) return;
      stopped = change.state === "error";
      publish(status());
    },
  };
}

/** @template T @param {(() => T) | undefined} read @returns {{ value: T } | { error: string } | undefined} */
function hostValue(read) {
  if (!read) return undefined;
  try { return { value: read() }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

/**
 * Plain values for the start message. Host callbacks stay here and become flags.
 * @param {EmbeddedServerOptions} options
 * @returns {HostStartOptions}
 */
export function serverStartOptions(options) {
  if (options.opencodeCandidateBuild) throw new Error("A verified candidate engine build is a process-local capability; use the in-process server for candidate validation.");
  return {
    server: {
      configPath: options.configPath, host: options.host, port: options.port, token: options.token, hostToken: options.hostToken,
      workspaces: options.workspaces, corsOrigins: options.corsOrigins, defaultApprovalMode: options.defaultApprovalMode,
      opencodeBaseUrl: options.opencodeBaseUrl, opencodeUsername: options.opencodeUsername, opencodePassword: options.opencodePassword,
      opencodeDirectory: options.opencodeDirectory, manageOpencode: options.manageOpencode, opencodeBin: options.opencodeBin,
      opencodeCwd: options.opencodeCwd, opencodeSdkDirectory: options.opencodeSdkDirectory, projectsDirectory: options.projectsDirectory,
      wordAddin: options.wordAddin, wordAddinPort: options.wordAddinPort, wordAddinCert: options.wordAddinCert,
      wordAddinKey: options.wordAddinKey, wordAddinDist: options.wordAddinDist,
    },
    rawHttpNodeExecutable: hostValue(options.rawHttpNodeExecutable),
    toolImageRasterRuntime: hostValue(options.toolImageRasterRuntime),
    hooks: {
      approval: Boolean(options.requestHostApproval),
      support: Boolean(options.desktopSupport),
      pickDirectory: Boolean(options.pickDirectory),
      renderHtmlPdf: Boolean(options.renderHtmlPdf),
      decryptLegacySecrets: Boolean(options.decryptLegacyConnectorSecrets),
      recorder: Boolean(options.recorder?.library),
    },
  };
}

/**
 * Host side of every server → host call.
 * @param {EmbeddedServerOptions} options
 * @returns {{ [K in keyof HostCalls]: (signal: AbortSignal, ...input: HostCalls[K]["input"]) => Promise<HostCalls[K]["output"]> }}
 */
export function hostCallHandlers(options) {
  const recorder = options.recorder;
  const done = async (/** @type {Promise<unknown>} */ work) => { await work; return null; };
  return {
    approval: async (signal, request) => options.requestHostApproval(request, signal),
    supportConfirm: async (signal) => options.desktopSupport.confirm(signal),
    supportCollectLogs: async (signal, days) => options.desktopSupport.collectLogs(days, signal),
    pickDirectory: async (_signal, pick) => options.pickDirectory(pick),
    renderHtmlPdf: async (signal, document) => options.renderHtmlPdf(document, signal),
    decryptLegacySecret: async (_signal, value) => options.decryptLegacyConnectorSecrets(value),
    recorderLibraryList: async () => recorder.library.list(),
    recorderLibraryRead: async (_signal, id) => recorder.library.read(id),
    recorderLibraryRename: async (_signal, id, title) => done(recorder.library.rename(id, title)),
    recorderLibraryLink: async (_signal, id, projectId, linked) => done(recorder.library.link(id, projectId, linked)),
    recorderLibraryTrash: async (_signal, id) => done(recorder.library.trash(id)),
    recorderLibraryControl: async (_signal, input) => recorder.library.control(input),
    recorderListRecordings: async () => recorder.listRecordings(),
    recorderReadRecording: async (_signal, id) => recorder.readRecording(id),
    recorderListProjectRecordings: async (_signal, projectId) => recorder.listProjectRecordings(projectId),
    recorderReadProjectRecording: async (_signal, projectId, id) => recorder.readProjectRecording(projectId, id),
    recorderExportProjectRecording: async (_signal, projectId, id, root) => recorder.exportProjectRecording(projectId, id, root),
    recorderShareProjectRecordings: async (_signal, projectId, folder, known, by) => recorder.shareProjectRecordings(projectId, folder, known, by),
    recorderStatus: async (_signal, workspacePath) => recorder.status(workspacePath),
    recorderSetLiveTranscript: async (_signal, enabled, workspacePath) => recorder.setLiveTranscript(enabled, workspacePath),
  };
}

/** @param {unknown} error @returns {SerializedError} */
function serializeError(error) {
  if (!(error instanceof Error)) return { message: String(error) };
  const status = Reflect.get(error, "status"), code = Reflect.get(error, "code");
  return { message: error.message, name: error.name, ...(typeof status === "number" ? { status } : {}), ...(typeof code === "string" ? { code } : {}) };
}

/** @param {SerializedError} value */
function errorFrom(value) {
  return Object.assign(new Error(value?.message ?? "The LegalWork server process failed."), {
    ...(value?.name ? { name: value.name } : {}), ...(value?.status !== undefined ? { status: value.status } : {}), ...(value?.code ? { code: value.code } : {}),
  });
}

/** Messages come from our own server process; the server checks the full schema on its side. @param {unknown} value @returns {value is ChannelMessage} */
function isChannelMessage(value) {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string";
}

const delay = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{
 *   fork: (modulePath: string) => ServerChild,
 *   entryPath: string,
 *   logsDirectory: () => string,
 *   onStateChange?: (state: { mode: "utility", state: ServerProcessState, pid: number | null, restarts: number, lastExitCode: number | null }) => void,
 *   restartDelaysMs?: number[],
 *   maxCrashes?: number,
 *   crashWindowMs?: number,
 *   stopTimeoutMs?: number,
 *   backgroundWork?: Pick<ReturnType<typeof import("./background-work.mjs").createRemoteBackgroundWork>, "receive" | "disconnect">,
 * }} host
 */
export function createServerProcessHost(host) {
  // The server process's background-work scheduler, for the recorder and window input here (background-work.mjs).
  const work = host.backgroundWork ?? remoteBackgroundWork;
  const restartDelaysMs = host.restartDelaysMs ?? [500, 1000, 2000, 5000];
  const maxCrashes = host.maxCrashes ?? 5;
  const crashWindowMs = host.crashWindowMs ?? 10 * 60_000;
  const stopTimeoutMs = host.stopTimeoutMs ?? 8000;

  /**
   * Starts one supervised server process.
   * @param {EmbeddedServerOptions} options
   * @param {{ serverDistDirectory: string, onRestarted?: (handle: ReturnType<typeof makeHandle>) => void | Promise<void> }} lifecycle
   */
  async function start(options, lifecycle) {
    const startOptions = serverStartOptions(options);
    const handlers = hostCallHandlers(options);
    /** @type {ServerChild | null} */
    let child = null;
    /** @type {ServerProcessState} */
    let state = "starting";
    let stopping = false;
    let lastExitCode = null;
    /** @type {number[]} */
    let crashes = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    let restartTimer = null;
    let nextId = 1;
    /** @type {Map<number, { resolve: (value: unknown) => void, reject: (error: Error) => void }>} */
    const pending = new Map();
    /** @type {Map<number, AbortController>} */
    const inbound = new Map();
    /** @type {ServerProcessView | null} */
    let lastView = null;
    const locks = new Map();

    const report = () => host.onStateChange?.({ mode: "utility", state, pid: child?.pid ?? null, restarts: crashes.length, lastExitCode });
    const setState = (/** @type {ServerProcessState} */ next) => { state = next; report(); };

    /**
     * @template {keyof ServerCalls} K
     * @param {K} kind
     * @param {ServerCalls[K]["input"]} input
     * @returns {Promise<ServerCalls[K]["output"]>}
     */
    function callServer(kind, ...input) {
      const current = child;
      if (!current || state === "error" || state === "stopped") return Promise.reject(new Error("The LegalWork server is not running."));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        current.postMessage({ type: "call", id, kind, input });
      });
    }

    /** @param {ServerChild} current @param {Extract<ChannelMessage, { type: "call" }>} message */
    function answerCall(current, message) {
      const { id, kind, input } = message;
      const handler = handlers[kind];
      const controller = new AbortController();
      inbound.set(id, controller);
      Promise.resolve()
        .then(() => {
          if (!handler) throw new Error(`Unknown host call: ${kind}`);
          return handler(controller.signal, ...(Array.isArray(input) ? input : []));
        })
        .then(
          (value) => current.postMessage({ type: "result", id, ok: true, value: value === undefined ? null : value }),
          (error) => current.postMessage({ type: "result", id, ok: false, error: serializeError(error) }),
        )
        .finally(() => inbound.delete(id));
    }

    /** Spawns a child and resolves when its server listens and its engine started. */
    function launch(/** @type {HostStartOptions} */ launchOptions) {
      return new Promise((resolve, reject) => {
        const current = host.fork(host.entryPath);
        child = current;
        let settled = false;
        let running = false;
        current.on("message", (message) => {
          if (child !== current || !isChannelMessage(message)) return;
          switch (message.type) {
            case "listening":
              options.onListening?.({ port: message.port, url: message.url });
              return;
            case "started":
              settled = running = true;
              resolve(message);
              return;
            case "startFailed":
              settled = true;
              reject(errorFrom(message.error));
              return;
            case "call":
              answerCall(current, message);
              return;
            case "abort":
              inbound.get(message.id)?.abort();
              return;
            case "result": {
              const waiting = pending.get(message.id);
              if (!waiting) return;
              pending.delete(message.id);
              if ("error" in message) waiting.reject(errorFrom(message.error)); else waiting.resolve(message.value);
              return;
            }
            case "workState":
            case "workCancel":
              work.receive(message, (reply) => { if (child === current) current.postMessage(reply); });
              return;
            default:
              return;
          }
        });
        current.once("exit", (code) => {
          if (child !== current) return;
          child = null;
          lastExitCode = code;
          // Main's jobs (imports) run on without the governor; the next server process starts empty.
          work.disconnect();
          for (const waiting of pending.values()) waiting.reject(new Error("The LegalWork server process exited."));
          pending.clear();
          for (const controller of inbound.values()) controller.abort();
          inbound.clear();
          if (!settled) { settled = true; reject(new Error(`The LegalWork server process exited during start (code ${code}).`)); return; }
          // A start that failed is reported by launch(); only a running server counts as a crash here.
          if (running && !stopping) crashed();
        });
        current.postMessage({ type: "boot", serverDistDirectory: lifecycle.serverDistDirectory, logsDirectory: host.logsDirectory() });
        current.postMessage({ type: "start", options: launchOptions });
        report();
      });
    }

    function crashed() {
      const now = Date.now();
      crashes = [...crashes.filter((at) => now - at < crashWindowMs), now];
      if (crashes.length > maxCrashes) {
        console.error(`[server-process] stopped restarting after ${crashes.length} exits in ${Math.round(crashWindowMs / 60_000)} minutes (last code ${lastExitCode})`);
        setState("error");
        return;
      }
      const wait = restartDelaysMs[Math.min(crashes.length - 1, restartDelaysMs.length - 1)];
      console.warn(`[server-process] exited unexpectedly (code ${lastExitCode}); restarting in ${wait} ms`);
      setState("restarting");
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (stopping) return;
        // Same port and tokens: the window keeps its connection settings.
        launch({ ...startOptions, server: { ...startOptions.server, port: handle.port } }).then(async (info) => {
          Object.assign(handle, { port: info.port, url: info.url, wordAddinPort: info.wordAddinPort, selectedWorkspaceId: info.selectedWorkspaceId });
          setState("ready");
          await lifecycle.onRestarted?.(handle);
        }, (error) => {
          console.warn(`[server-process] restart failed: ${error instanceof Error ? error.message : String(error)}`);
          if (!stopping && !child) crashed();
        });
      }, wait);
    }

    function makeHandle(/** @type {{ port: number, url: string, wordAddinPort: number | null, selectedWorkspaceId: string | null }} */ info) {
      return {
        port: info.port,
        url: info.url,
        wordAddinPort: info.wordAddinPort,
        selectedWorkspaceId: info.selectedWorkspaceId,
        get managedOpencodeExecution() { return lastView?.execution ?? null; },
        /** Last known engine state; refreshed by configView(). */
        managedOpencodeStatus: () => lastView?.engine ?? null,
        /** The config fields the host reads to reach the engine (live; credentials rotate on engine recovery). */
        async configView() {
          lastView = await callServer("view");
          return lastView.config;
        },
        processState: () => ({ mode: "utility", state, pid: child?.pid ?? null, restarts: crashes.length, lastExitCode }),
        invalidateRawHttpTrust() { void callServer("invalidateRawHttpTrust").catch(() => undefined); },
        /** @param {import("../../server/src/types.js").WordAddinConfig} wordAddin */
        setWordAddin: (wordAddin) => callServer("setWordAddin", wordAddin),
        networkMayBeBack() { void callServer("networkMayBeBack").catch(() => undefined); },
        /** @param {boolean} includeContact */
        startupSupport: (includeContact) => callServer("startupSupport", includeContact),
        /** The signed-in account when the firm has turned Requests on, else null. */
        startupRequestsAccount: () => callServer("startupRequestsAccount"),
        /** The server process owns every vault write; main reads and writes through it. */
        async credentialVault() {
          const vault = {
            path: "legalwork-server-process-vault",
            ready: async () => { await callServer("vaultReady"); },
            /** @template T @param {string} id @param {{ parse(input: unknown): T }} schema @returns {Promise<T | undefined>} */
            getEntry: async (id, schema) => {
              const value = await callServer("vaultGetEntry", id);
              return value === undefined ? undefined : schema.parse(value);
            },
            /** @template T @param {string} id @param {{ parse(input: unknown): T }} schema @param {T} [value] */
            setEntry: async (id, schema, value) => callServer("vaultSetEntry", id, value === undefined ? undefined : schema.parse(value)),
          };
          /** Serialises main's own read-modify-write sequences (Actaport); the server serialises the writes. */
          /** @template T @param {string} key @param {() => Promise<T>} operation @returns {Promise<T>} */
          const lock = async (key, operation) => {
            const run = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
            locks.set(key, run);
            try { return await run; } finally { if (locks.get(key) === run) locks.delete(key); }
          };
          return { vault, lock };
        },
        /** Saved browser passwords live in the vault; reads go through the server process. */
        async browserPasswords() {
          const { BrowserPasswordStore } = await import(pathToFileURL(path.join(lifecycle.serverDistDirectory, "browser-passwords.js")).href);
          const matcher = new BrowserPasswordStore(null);
          return {
            list: (/** @type {string | undefined} */ origin) => callServer("browserPasswordsList", origin),
            get: (/** @type {string} */ id) => callServer("browserPasswordsGet", id),
            matchesEntryWebsite: (saved, current) => matcher.matchesEntryWebsite(saved, current),
          };
        },
        async stop() {
          stopping = true;
          if (restartTimer) clearTimeout(restartTimer);
          restartTimer = null;
          const current = child;
          if (!current) { setState("stopped"); return; }
          const exited = new Promise((resolve) => current.once("exit", resolve));
          await Promise.race([callServer("stop").catch(() => undefined), delay(stopTimeoutMs)]);
          if (await Promise.race([exited.then(() => true), delay(2000).then(() => false)])) { setState("stopped"); return; }
          current.kill();
          await Promise.race([exited, delay(2000)]);
          setState("stopped");
        },
        /** Last resort on a hung quit: end the server process and its engine at once. */
        forceStop() {
          stopping = true;
          if (restartTimer) clearTimeout(restartTimer);
          const engine = lastView?.engine;
          if (engine?.running && engine.pid) {
            try { process.kill(engine.pid, "SIGKILL"); } catch { /* already gone */ }
          }
          child?.kill();
        },
      };
    }

    const info = await launch(startOptions);
    const handle = makeHandle(info);
    setState("ready");
    return handle;
  }

  return { start };
}
