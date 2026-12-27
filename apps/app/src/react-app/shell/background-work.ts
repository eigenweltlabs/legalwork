import { useEffect } from "react";
import { create } from "zustand";
import { useSessionActivityStore } from "../domains/session/status/session-activity-store";
import { useRecorderStore } from "../domains/recorder/recorder-store";

/**
 * Work that must go on while the window is hidden or minimised. A hidden
 * window is throttled and its page knows it is hidden, so screens pause their
 * reads; while any of this runs, the window asks the desktop app not to
 * throttle it (and the page then stays "visible" to itself).
 */
export const useBackgroundWorkFlags = create<{ flags: Record<string, boolean>; set: (name: string, active: boolean) => void }>((set) => ({
  flags: {},
  set: (name, active) => set(state => state.flags[name] === active ? state : { flags: { ...state.flags, [name]: active } }),
}));

/** Whether anything needs the window to keep running in the background. */
export function backgroundWorkActive(input: { runActive: boolean; recording: boolean; flags: Record<string, boolean> }): boolean {
  return input.runActive || input.recording || Object.values(input.flags).some(Boolean);
}

/** Whether a chat, a recording, dictation or other background work runs right now. */
export function useBackgroundWorkActive(): boolean {
  const runActive = useSessionActivityStore(state => Object.values(state.recordsByWorkspaceId).some(records => Object.values(records).some(record => record.runActive)));
  const recording = useRecorderStore(state => state.recording !== null || state.importing !== null || state.dictationState !== "idle" || state.composerDictation !== null);
  const flags = useBackgroundWorkFlags(state => state.flags);
  return backgroundWorkActive({ runActive, recording, flags });
}

/** Mounted once per window. */
export function BackgroundWorkListener() {
  const keep = useBackgroundWorkActive();
  useEffect(() => {
    const keepRunning = window.__LEGALWORK_ELECTRON__?.system?.keepRunningInBackground;
    if (keepRunning) void keepRunning(keep).catch(() => undefined);
  }, [keep]);
  return null;
}
