import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { windowsNativeModulePath } from "../windows-native.mjs";

const NATIVE_APPS = {
  "zoom.exe": "us.zoom.xos",
  "teams.exe": "com.microsoft.teams",
  "ms-teams.exe": "com.microsoft.teams2",
  "slack.exe": "com.tinyspeck.slackmacgap",
  "webex.exe": "com.cisco.webex",
  "ciscocollabhost.exe": "com.cisco.webex",
  "webexmta.exe": "com.cisco.webex",
  "atmgr.exe": "com.cisco.webexmeetingsapp",
};
const BROWSERS = {
  "chrome.exe": "com.google.Chrome",
  "msedge.exe": "com.microsoft.edgemac",
  "firefox.exe": "org.mozilla.firefox",
};

/** Normalize OS metadata into the existing cross-platform meeting matcher. */
export function windowsMeetingProcesses(processes) {
  if (!Array.isArray(processes)) return [];
  return processes.slice(0, 64).flatMap(process => {
    if (!process || process.inputActive !== true || typeof process.executable !== "string") return [];
    const executable = path.win32.basename(process.executable).toLowerCase();
    const bundleId = NATIVE_APPS[executable] ?? BROWSERS[executable];
    if (typeof bundleId !== "string") return [];
    const documents = Array.isArray(process.documents) ? process.documents.slice(0, 8).flatMap(document => {
      if (!document || typeof document.title !== "string" || typeof document.url !== "string") return [];
      return [{ title: document.title.slice(0, 1024), url: document.url.slice(0, 4096) }];
    }) : [];
    return [{ bundleId, inputActive: true, documents }];
  });
}

// Runs in a worker thread: Core Audio and UI Automation (COM, multithreaded
// apartment) are read through the Windows API layer shared with the server,
// so a slow browser UI can only block this thread, never the app.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
import(workerData.moduleUrl).then(({ createMeetingActivityReader }) => {
  const read = createMeetingActivityReader();
  if (!read) throw new Error("unsupported");
  parentPort.on("message", () => parentPort.postMessage(read(workerData.nativeApps, workerData.browsers)));
  parentPort.postMessage("ready");
}).catch(() => process.exit(1));
`;

function startWorker() {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { moduleUrl: pathToFileURL(windowsNativeModulePath("meeting-activity.js")).href, nativeApps: Object.keys(NATIVE_APPS), browsers: Object.keys(BROWSERS) },
  });
  worker.unref();
  return worker;
}

const unavailable = () => ({ supported: false, processes: [] });

/** @typedef {{ on: (event: string, listener: (value: any) => void) => unknown, once: (event: string, listener: (value: any) => void) => unknown, postMessage: (value: string) => void, terminate: () => Promise<number> }} MeetingWorker */

/** One reusable metadata worker; no process or compiler is launched per poll. */
export class WindowsMeetingProbe {
  /** @param {{createWorker?: () => MeetingWorker, now?: () => number, startupTimeoutMs?: number, pollTimeoutMs?: number, retryDelayMs?: number}} [options] */
  constructor({ createWorker = startWorker, now = Date.now, startupTimeoutMs = 8000, pollTimeoutMs = 2000, retryDelayMs = 30000 } = {}) {
    this.createWorker = createWorker;
    this.now = now;
    this.startupTimeoutMs = startupTimeoutMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.retryDelayMs = retryDelayMs;
    this.child = null;
    this.pending = null;
    this.ready = false;
    this.retryAt = 0;
  }

  poll() {
    if (this.pending) return this.pending.promise;
    if (this.now() < this.retryAt) return Promise.resolve(unavailable());
    let resolveResult = (_value) => {};
    const promise = new Promise(resolve => { resolveResult = resolve; });
    this.pending = { promise, resolve: resolveResult, sent: false, timer: setTimeout(() => this.fail(), this.ready ? this.pollTimeoutMs : this.startupTimeoutMs) };
    try {
      if (!this.child) this.start();
      this.request();
    } catch { this.fail(); }
    return promise;
  }

  start() {
    const child = this.createWorker();
    this.child = child;
    child.on("message", value => {
      if (this.child !== child) return;
      if (value === "ready" && !this.ready) { this.ready = true; this.request(); return; }
      if (!this.pending?.sent || typeof value?.supported !== "boolean" || !Array.isArray(value.processes)) { this.fail(); return; }
      this.finish({ supported: value.supported, processes: value.supported ? windowsMeetingProcesses(value.processes) : [] });
    });
    child.once("error", () => { if (this.child === child) this.fail(); });
    child.once("exit", () => { if (this.child === child) this.fail(); });
  }

  request() {
    if (!this.ready || !this.pending || this.pending.sent) return;
    this.pending.sent = true;
    clearTimeout(this.pending.timer);
    this.pending.timer = setTimeout(() => this.fail(), this.pollTimeoutMs);
    this.child.postMessage("poll");
  }

  finish(result) {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  fail() { this.retryAt = this.now() + this.retryDelayMs; this.stop(); }
  stop() {
    const child = this.child;
    this.child = null; this.ready = false;
    this.finish(unavailable());
    try { void child?.terminate(); } catch { /* It may already have exited. */ }
  }
  dispose() { this.retryAt = 0; this.stop(); }
}
