/**
 * Windows 11 EcoQoS / power-throttling opt-out.
 *
 * A window-owning process drops to Low QoS (E-cores, minimum frequency) when
 * minimized or fully occluded on battery, users can force Efficiency mode on
 * any process from Task Manager, and Windows stops honoring high-resolution
 * timers for invisible processes. All of that lands on hotkey-to-capture
 * latency and transcription speed exactly in the background scenario
 * dictation lives in. Electron has no API for the opt-out
 * (SetProcessInformation ProcessPowerThrottling), so the given PIDs are
 * pinned to HighQoS with high-resolution timers kept through the Windows API.
 *
 * Best-effort by design: where Windows refuses the request (before Windows 10
 * 1709, or on Server editions without power throttling) this silently does
 * nothing, and the app keeps working with OS-managed QoS.
 */

import { loadWindowsNative } from "./windows-native.mjs";

/**
 * Fire-and-forget HighQoS pin for the given process ids (win32 only).
 * @param {number[]} pids
 * @param {() => Promise<import("./windows-native.mjs").WindowsNative | null>} [load]
 */
export function pinWindowsProcessQoS(pids, load = loadWindowsNative) {
  if (process.platform !== "win32") return;
  const valid = pids.filter((pid) => Number.isInteger(pid) && pid > 0);
  if (valid.length === 0) return;
  // QoS pinning is an optimization, never a startup dependency.
  void load().then((native) => { for (const pid of valid) native?.keepProcessAtFullSpeed(pid); }).catch(() => {});
}
