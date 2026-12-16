import { app, screen } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveKeyMonitorPath } from "./system-key-monitor.mjs";
import { loadWindowsNative } from "../windows-native.mjs";

/** @param {(displayId: number | null) => void} onChange */
export function watchFocusedDisplay(onChange) {
  let stopped = false;
  let restartTimer = null;
  /** @type {import("node:child_process").ChildProcess | null} */
  let child = null;
  let previous;
  const update = id => {
    if (!stopped && previous !== id) { previous = id; onChange(id); }
  };
  /** @param {{ x: number, y: number, width: number, height: number }} value */
  const updateBounds = value => {
    // Win32 reports physical pixels, including on mixed-DPI displays.
    if ([value.x, value.y, value.width, value.height].every(Number.isFinite) && value.width > 0 && value.height > 0) {
      update(screen.getDisplayMatching(screen.screenToDipRect(null, value)).id);
    }
  };
  if (process.platform === "win32") {
    // Two Win32 calls every 250 ms in this process, with no window titles,
    // content or input events; no helper process.
    let poll = null;
    let last = "";
    void loadWindowsNative().then(native => {
      if (stopped) return;
      if (!native) { update(null); return; }
      const read = () => {
        const bounds = native.foregroundWindowBounds();
        const key = JSON.stringify(bounds);
        if (key === last) return;
        last = key;
        if (bounds === null) update(null);
        else updateBounds(bounds);
      };
      read();
      poll = setInterval(read, 250);
      poll.unref?.();
    }, () => update(null));
    return () => { stopped = true; clearInterval(poll); };
  }
  const start = () => {
    if (stopped) return;
    let command;
    let args;
    if (process.platform === "darwin") {
      command = resolveKeyMonitorPath(app);
      if (!existsSync(command)) { update(null); return; }
      args = ["--watch-focused-display"];
    } else { update(null); return; }
    let buffer = "";
    const spawned = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    child = spawned;
    spawned.stdout.on("data", chunk => {
      if (stopped || child !== spawned) return;
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const value = JSON.parse(line);
          if (value.displayId === null || Number.isInteger(value.displayId)) update(value.displayId);
          else updateBounds(value);
        } catch { /* Ignore incomplete or unsupported helper output. */ }
      }
    });
    const exited = () => {
      if (stopped || child !== spawned) return;
      child = null;
      update(null);
      restartTimer = setTimeout(start, 1_000);
      restartTimer.unref?.();
    };
    spawned.once("error", exited);
    spawned.once("exit", exited);
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(restartTimer);
    child?.kill();
    child = null;
  };
}
