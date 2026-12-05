import { describe, expect, test } from "bun:test";

import { dueWindow, reminderTimes } from "./reminder-watch.js";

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
});
