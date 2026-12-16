import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dueWindow, reminderTimes } from "./reminder-watch.js";
import { CalendarStore, onCalendarItemsChange } from "./store.js";

describe("calendar reminder watch", () => {
  test("a reminder that came due since the last look is announced, and the next one sets the wake-up", () => {
    const hour = 3_600_000;
    expect(dueWindow([10 * hour, 12 * hour, 14 * hour], 9 * hour, 11 * hour)).toEqual({ due: true, next: 12 * hour });
    expect(dueWindow([10 * hour, 14 * hour], 11 * hour, 12 * hour)).toEqual({ due: false, next: 14 * hour });
    expect(dueWindow([10 * hour], 11 * hour, 12 * hour)).toEqual({ due: false, next: null });
  });

  test("each reminder offset of each occurrence gives one instant; inactive items none", () => {
    const item = { id: "i", status: "active" as const, reminders: [0, 60], provenance: { kind: "manual" as const, source: "", reason: "" } };
    const times = reminderTimes(item, [{ start: "2026-12-05T10:00:00", timeZone: "UTC" }]);
    expect(times).toEqual([Date.parse("2026-12-05T10:00:00Z"), Date.parse("2026-12-05T09:00:00Z")]);
    expect(reminderTimes({ ...item, status: "completed" as const }, [{ start: "2026-12-05T10:00:00", timeZone: "UTC" }])).toEqual([]);
  });

  test("a saved entry wakes the watch, so its reminder is not left to the 10-minute look", async () => {
    const store = await CalendarStore.open(join(await mkdtemp(join(tmpdir(), "reminder-watch-")), "runtime.sqlite"));
    let heard = 0;
    const stop = onCalendarItemsChange(() => { heard += 1; });
    const item = store.create("project", { title: "Call back", start: "2026-12-05T10:00:00Z", timeZone: "UTC", reminders: [0] });
    expect(heard).toBe(1);
    store.remove("project", item.id, item.revision);
    expect(heard).toBe(2);
    stop();
    store.create("project", { title: "Unheard", start: "2026-12-06" });
    expect(heard).toBe(2);
  });
});
