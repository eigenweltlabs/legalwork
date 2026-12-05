import path from "node:path";
import { pathToFileURL } from "node:url";
import { locateEmbeddedServerPath } from "./embedded-server-path.mjs";

/** @typedef {import("../../server/src/windows-native/index.js").WindowsNative} WindowsNative */

/** @type {Promise<WindowsNative | null> | undefined} */
let loading;

/**
 * Direct Windows API calls, shared with the embedded server (one Koffi
 * instance per process). Null off Windows or when the native module is
 * unavailable; callers then keep their non-Windows behaviour.
 * @returns {Promise<WindowsNative | null>}
 */
export function loadWindowsNative() {
  if (process.platform !== "win32") return Promise.resolve(null);
  loading ??= import(pathToFileURL(windowsNativeModulePath()).href)
    .then((/** @type {typeof import("../../server/src/windows-native/index.js")} */ module) => module.windowsNative())
    .catch(() => null);
  return loading;
}

/** Path of a module of the server's Windows API layer (also for worker threads). */
export function windowsNativeModulePath(name = "index.js") {
  return path.join(path.dirname(locateEmbeddedServerPath()), "windows-native", name);
}
