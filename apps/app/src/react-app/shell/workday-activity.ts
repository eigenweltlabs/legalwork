import { create } from "zustand";
import { useEffect, useRef } from "react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";

import { openWorkdaySurfaces, workdaySurfaceChange, type WorkdaySurface } from "./workday-surfaces";

type Sample = Parameters<LegalworkServerClient["observeActivity"]>[1][number];
type Stream = Omit<Sample, "start" | "end">;

export type AgentRun = { projectId: string; stream: string; title: string };

export const useWorkdayRoute = create<{ mounted: boolean; workspace: string | null; agents: AgentRun[] }>(() => ({
  mounted: false, workspace: null, agents: [],
}));

export function workdayStreams(windowId: string, workspace: string | null, resources: WorkdaySurface[], agents: AgentRun[], focused: boolean, active: boolean): Stream[] {
  const selected = resources.find(resource => resource.focused);
  const rows: Stream[] = resources.map(resource => ({
    projectId: resource.projectId, title: resource.title, surface: resource.type,
    ...(resource.type === "chat" ? { sessionId: resource.id, watching: resource === selected && focused } : {}),
    stream: JSON.stringify([windowId, resource.type, resource.id]),
    kind: resource === selected && active ? "foreground" : "passive",
  }));
  if (!selected && workspace) rows.push({ projectId: workspace, stream: windowId, kind: active ? "foreground" : "passive" });
  for (const run of agents) {
    const watching = focused && selected?.type === "chat" && selected.id === run.stream && selected.projectId === run.projectId;
    rows.push({ ...run, surface: "chat", kind: "agent", agentVisibility: watching ? "foreground" : "background" });
  }
  // This coverage lets the server recover short background runs between busy notifications.
  rows.push({ projectId: null, stream: windowId, kind: "window" });
  return rows;
}

/** A renderer observes its own focus. Busy sessions are independent of the selected project. */
/** Samples held while the window is hidden are sent when it is shown, or once the oldest is 15 minutes old. */
export function sendHeld(held: { start: number }[], now: number, hidden: boolean): boolean {
  if (!hidden) return true;
  return held.length > 0 && now - Math.min(...held.map(row => row.start)) >= 15 * 60_000;
}

export function useWorkdayActivity(
  client: LegalworkServerClient | null | undefined,
  profileId: string | null,
  refreshProfile: () => void,
  workspace: string | null,
  agents: AgentRun[],
) {
  const latest = useRef({ workspace, agents });
  const tick = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const prev = latest.current;
    if (
      prev.workspace === workspace &&
      prev.agents.length === agents.length &&
      prev.agents.every(
        (item, i) =>
          item.projectId === agents[i].projectId &&
          item.stream === agents[i].stream && item.title === agents[i].title,
      )
    )
      return;
    latest.current = { workspace, agents };
    tick.current?.();
  }, [workspace, agents]);
  useEffect(() => {
    if (!client || !profileId) return;
    const windowId = crypto.randomUUID();
    let lastInput = Date.now(), last = Date.now();
    let previous: Stream[] = [];
    const streams = (): Stream[] => {
      const focused = document.visibilityState === "visible" && document.hasFocus();
      return workdayStreams(windowId, latest.current.workspace, openWorkdaySurfaces(), latest.current.agents,
        focused, focused && Date.now() - lastInput < 90_000);
    };
    // While the window is hidden, samples are kept here and sent together when it is shown
    // again (or after 15 minutes), so a hidden window sends nothing for minutes at a time.
    let held: Sample[] = [];
    const send = (rows: Sample[]) => {
      for (let i = 0; i < rows.length; i += 16) void client.observeActivity(profileId, rows.slice(i, i + 16)).catch(refreshProfile);
    };
    const release = () => { const rows = held; held = []; if (rows.length) send(rows); };
    const sample = () => {
      const now = Date.now(),
        start = last;
      const observed = previous;
      last = now;
      previous = streams();
      const hidden = document.visibilityState === "hidden";
      // A sleeping host cannot attest elapsed time while suspended. A hidden window's timer is
      // throttled and can come back after more than 90 s: what it held still waits for the window.
      if (now <= start || now - start > 90_000 || !observed.length) { if (sendHeld(held, now, hidden)) release(); return; }
      held.push(...observed.map(row => ({ ...row, start, end: now })));
      if (sendHeld(held, now, hidden)) release();
    };
    // React layouts may replace a pane and its chat together in one commit.
    const layoutChange = () => queueMicrotask(() => {
      if (tick.current === sample && JSON.stringify(previous) !== JSON.stringify(streams())) sample();
    });
    tick.current = sample;
    window.addEventListener(workdaySurfaceChange, layoutChange);
    const input = () => {
      const wasIdle = Date.now() - lastInput >= 90_000;
      lastInput = Date.now();
      if (wasIdle) sample();
    };
    const focus = () => {
      lastInput = Date.now();
      sample();
    };
    previous = streams();
    // Every 60 s (the server joins samples up to 90 s apart); focus, blur, input after a pause, layout
    // and visibility changes sample at once.
    const timer = window.setInterval(sample, 60_000);
    const leave = () => { sample(); release(); };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", sample);
    document.addEventListener("visibilitychange", sample);
    window.addEventListener("pagehide", leave);
    for (const name of ["pointerdown", "pointermove", "keydown", "wheel"])
      window.addEventListener(name, input, { passive: true });
    return () => {
      window.removeEventListener(workdaySurfaceChange, layoutChange);
      previous = [];
      tick.current = undefined;
      clearInterval(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", sample);
      document.removeEventListener("visibilitychange", sample);
      window.removeEventListener("pagehide", leave);
      release();
      for (const name of ["pointerdown", "pointermove", "keydown", "wheel"])
        window.removeEventListener(name, input);
    };
  }, [client, profileId, refreshProfile]);
}
