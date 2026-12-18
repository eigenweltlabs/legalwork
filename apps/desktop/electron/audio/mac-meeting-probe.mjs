import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { ReusableMeetingProbe } from "./meeting-probe.mjs";

/**
 * Run the key monitor's meeting mode once and speak its line protocol: it
 * prints "ready", then one JSON line per newline it reads on stdin.
 * @param {string} executable
 * @returns {import("./meeting-probe.mjs").MeetingWorker}
 */
export function startMacMeetingHelper(executable) {
  const events = new EventEmitter();
  const child = spawn(executable, ["--watch-meeting-activity"], { stdio: ["pipe", "pipe", "ignore"] });
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      let value = null;
      try { value = JSON.parse(line); } catch { /* A malformed line fails the poll. */ }
      events.emit("message", value);
    }
  });
  // A request written just as the helper exits raises EPIPE here; the exit
  // event settles the poll.
  child.stdin.on("error", () => {});
  child.once("error", error => events.emit("error", error));
  child.once("exit", code => events.emit("exit", code));
  return {
    on: (name, listener) => events.on(name, listener),
    once: (name, listener) => events.once(name, listener),
    postMessage: () => { child.stdin.write("\n"); },
    terminate: async () => { child.kill(); return 0; },
  };
}

/**
 * One helper process for the app's whole run instead of one per poll. Every
 * launch made macOS check microphone, screen and Accessibility permission and
 * re-evaluate Bluetooth audio routing.
 */
export class MacMeetingProbe extends ReusableMeetingProbe {
  /** @param {{executable: () => string, now?: () => number, startupTimeoutMs?: number, pollTimeoutMs?: number, retryDelayMs?: number}} options */
  constructor({ executable, ...options }) {
    // Browser window metadata may take up to 0.8 s per browser, as before.
    super({ createWorker: () => startMacMeetingHelper(executable()), pollTimeoutMs: 2500, ...options });
  }
}
