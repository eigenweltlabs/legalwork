// Entry of the LegalWork server process (an Electron utility process started by
// server-process-host.mjs). It owns the local HTTP server and the agent engine;
// the main process keeps windows and OS integration. The first message names the
// built server and the logs folder; everything else is host-channel.ts.
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installMainErrorLog } from "./main-error-log.mjs";
import { readChatSupportLog } from "./support-bundle.mjs";

const parentPort = process.parentPort;
if (!parentPort) throw new Error("server-process.mjs must run in an Electron utility process.");

parentPort.once("message", async (event) => {
  const { type, serverDistDirectory, logsDirectory } = event.data ?? {};
  if (type !== "boot" || typeof serverDistDirectory !== "string" || typeof logsDirectory !== "string") {
    throw new Error("The server process expected a boot message first.");
  }
  // Server warnings and errors keep going to main.log, where support and the
  // chat diagnostics (readChatLog) look for them.
  installMainErrorLog(() => logsDirectory);
  const { net } = createRequire(import.meta.url)("electron");
  const { runServerHost } = await import(pathToFileURL(path.join(serverDistDirectory, "host-process.js")).href);
  runServerHost(parentPort, {
    // Chromium networking of the default session (set at fork): system/PAC proxy and enterprise certificates.
    modelDownloadFetch: (url, init) => net.fetch(url, { ...init, credentials: "omit" }),
    readChatLog: (sessionId) => readChatSupportLog({ getPath: () => logsDirectory }, sessionId),
    exit: () => process.exit(0),
  });
});
