import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { windowsNativeModulePath } from "../windows-native.mjs";
import { ReusableMeetingProbe } from "./meeting-probe.mjs";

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

/** One reusable metadata worker; no process or compiler is launched per poll. */
export class WindowsMeetingProbe extends ReusableMeetingProbe {
  /** @param {{createWorker?: () => import("./meeting-probe.mjs").MeetingWorker, now?: () => number, startupTimeoutMs?: number, pollTimeoutMs?: number, retryDelayMs?: number}} [options] */
  constructor(options = {}) {
    super({ createWorker: startWorker, ...options, normalize: windowsMeetingProcesses });
  }
}
