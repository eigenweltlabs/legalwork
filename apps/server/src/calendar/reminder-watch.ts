import type { CalendarItem } from "@legalwork/types/calendar";

import { announceSyncChange, onSyncChange } from "../app-sync-events.js";
import type { ServerConfig } from "../types.js";
import { addDays } from "./dates.js";
import { occurrences } from "./ical.js";
import { reminderInstant } from "./reminder-dates.js";
import { calendarVisible } from "./service.js";
import { calendarStore, onCalendarItemsChange } from "./store.js";

/** Look again at least this often (the calendar can also change through sync rounds that announce "projects"). */
const MAX_WAIT_MS = 10 * 60_000;
/** Changes close together are looked at once. */
const SETTLE_MS = 1_000;

type Item = Pick<CalendarItem, "id" | "status" | "reminders" | "provenance">;
type Occurrence = { start: string; timeZone: string; recurring?: boolean };

/** Reminder instants (epoch ms) of one item's occurrences. */
export function reminderTimes(item: Item, list: Occurrence[]): number[] {
  if (item.status !== "active") return [];
  const out: number[] = [];
  for (const occurrence of list) {
    const instant = Date.parse(reminderInstant(occurrence.start, occurrence.timeZone, occurrence.recurring === true, item.provenance.kind === "calculated" ? item.provenance.calculation : undefined));
    for (const minutes of item.reminders) {
      const at = instant - minutes * 60_000;
      if (Number.isFinite(at)) out.push(at);
    }
  }
  return out;
}

/** Whether a reminder came due in (since, now], and when the next one is due. */
export function dueWindow(times: number[], since: number, now: number): { due: boolean; next: number | null } {
  let due = false, next: number | null = null;
  for (const at of times) {
    if (at > since && at <= now) due = true;
    else if (at > now && (next === null || at < next)) next = at;
  }
  return { due, next };
}

async function scan(config: ServerConfig, since: number, now: number) {
  const store = await calendarStore(config), today = new Date(now).toISOString().slice(0, 10);
  const times: number[] = [];
  for (const workspace of config.workspaces) {
    if (!(await calendarVisible(config, workspace))) continue;
    for (const item of store.list(workspace.id)) {
      if (item.status !== "active" || !item.reminders.length) continue;
      times.push(...reminderTimes(item, occurrences(item, workspace.name || workspace.id, addDays(today, -1), addDays(today, 366))));
    }
  }
  return dueWindow(times, since, now);
}

/**
 * Tell the windows when a calendar reminder comes due ("reminders"), so they
 * claim it then instead of every minute and on every screen change. The
 * server wakes at the next reminder's time (and at least every 10 minutes),
 * and looks again shortly after a calendar entry is saved or projects or tasks change.
 */
export function watchCalendarReminders(config: ServerConfig, announce: () => void = () => announceSyncChange(config, "reminders")): () => void {
  let stopped = false, running = false, again = false;
  let since = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), Math.max(0, ms));
    timer.unref?.();
  };
  const run = async () => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    let next: number | null = null;
    try {
      const now = Date.now();
      const result = await scan(config, since, now);
      since = now;
      next = result.next;
      if (result.due) announce();
    } catch { /* Calendar not readable now: look again later. */ }
    finally {
      running = false;
      if (!stopped) {
        if (again) { again = false; wait(0); }
        else wait(next === null ? MAX_WAIT_MS : Math.min(next - Date.now() + 50, MAX_WAIT_MS));
      }
    }
  };
  const unsubscribe = onSyncChange(config, change => { if (change === "projects" || change === "tasks") wait(SETTLE_MS); });
  // An entry saved here (in a window, by an agent, by a calendar sync) may bring a reminder before the next wake-up.
  const stopItems = onCalendarItemsChange(() => wait(SETTLE_MS));
  wait(0);
  return () => { stopped = true; clearTimeout(timer); unsubscribe(); stopItems(); };
}
