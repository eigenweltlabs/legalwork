import { expect, test } from "vitest";
import { CalendarItemSchema } from "./schema.ts";
import { occurrences } from "./ical.ts";

function series(dtstart: string, rule: string) {
  return CalendarItemSchema.parse({
    id: "00000000-0000-4000-8000-000000000001", uid: "series@test", projectId: "project",
    kind: "deadline", title: "Series", description: "", start: "2026-10-16", end: null,
    timeZone: "UTC", status: "active", verified: true, assigneeUserId: null,
    taskIds: [], reminders: [60], provenance: { kind: "manual", source: "", reason: "" },
    revision: 1, createdAt: "2026-10-01T10:00:00Z", updatedAt: "2026-10-01T10:00:00Z", deletedAt: null,
    ical: ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", "UID:series@test", "DTSTAMP:20261001T100000Z",
      `DTSTART:${dtstart}`, `RRULE:${rule}`, "SUMMARY:Series", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n"),
  });
}

test("a series that would hold the server is refused within about a second", () => {
  const started = performance.now();
  expect(() => occurrences(series("20200101T000000Z", "FREQ=SECONDLY"), "Project", "2026-11-02", "2027-12-03"))
    .toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "calendar_expansion_limit" }) }));
  expect(performance.now() - started).toBeLessThan(3000);
});

test("a daily series begun decades ago still expands into the reminder window", () => {
  const found = occurrences(series("19800101T090000Z", "FREQ=DAILY"), "Project", "2026-11-02", "2026-11-09");
  expect(found.map((occurrence) => occurrence.start.slice(0, 10))).toEqual(
    ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08"]);
});
