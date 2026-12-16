import { afterEach, expect, it } from "vitest";
import { TaskDueDateSchema, taskDueDateWire } from "./dates.ts";

const originalZone = process.env.TZ;
afterEach(() => { if (originalZone === undefined) delete process.env.TZ; else process.env.TZ = originalZone; });

it.each(["Europe/Berlin", "America/New_York", "Pacific/Honolulu", "Pacific/Kiritimati"])(
  "keeps legacy desktop parsing on the correct day in %s, including DST boundaries", zone => {
    process.env.TZ = zone;
    for (const day of ["2026-10-07", "2026-10-25", "2026-03-29", "2028-02-29"]) {
      const wire = taskDueDateWire(day, null);
      expect(wire).not.toBeNull();
      const date = new Date(wire!);
      expect(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`).toBe(day);
      expect(date.getHours()).toBe(0);
      expect(date.getMinutes()).toBe(0);
      expect(TaskDueDateSchema.parse(wire)).toBe(day);
    }
  },
);

it("preserves existing timestamp and null semantics", () => {
  const timestamp = "2026-10-07T14:30:00.000Z";
  expect(taskDueDateWire(null, new Date(timestamp))).toBe(timestamp);
  expect(taskDueDateWire(null, null)).toBeNull();
  expect(TaskDueDateSchema.parse(timestamp)).toBe(timestamp);
  expect(TaskDueDateSchema.parse("2026-10-07")).toBe("2026-10-07");
});

it.each(["2026-02-30T00:00:00", "2026-10-07T12:00:00", "2026-13-01", "not-a-date"])("rejects invalid or ambiguous date %s", value => {
  expect(TaskDueDateSchema.safeParse(value).success).toBe(false);
});
