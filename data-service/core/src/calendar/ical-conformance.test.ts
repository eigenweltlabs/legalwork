import { expect, test } from "vitest";
import { CalendarItemSchema } from "./schema.ts";
import { exportCalendar, itemCalendar, parseCalendar, updateCalendar } from "./ical.ts";

function item() {
  const value = CalendarItemSchema.parse({
    id: "00000000-0000-4000-8000-000000000001", uid: "deadline@test", projectId: "project",
    kind: "deadline", title: "Response", description: "", start: "2026-10-16", end: null,
    timeZone: "Europe/Berlin", status: "active", verified: true, assigneeUserId: null,
    taskIds: [], reminders: [], provenance: { kind: "manual", source: "", reason: "" },
    revision: 1, createdAt: "2026-10-01T10:00:00Z", updatedAt: "2026-10-01T10:00:00Z",
    deletedAt: null, ical: "",
  });
  value.ical = itemCalendar(value);
  return value;
}

test("empty exports contain the required calendar component without a visible entry", () => {
  for (const text of [exportCalendar([]), exportCalendar([], "native")]) {
    const calendar = parseCalendar(text);
    expect(calendar.getAllSubcomponents().map(component => component.name)).toEqual(["vtimezone"]);
    expect(calendar.getTimeZoneByID("UTC")).toBeDefined();
    expect(text).toContain("TZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000");
    expect(text.endsWith("END:VCALENDAR\r\n")).toBe(true);
  }
});

test("deleting the final entry removes it and leaves a conforming empty export", () => {
  const value = item();
  expect(parseCalendar(exportCalendar([value])).getFirstSubcomponent("vevent")?.getFirstPropertyValue("uid")).toBe(value.uid);
  value.deletedAt = "2026-10-05T18:35:00Z";
  for (const text of [exportCalendar([value]), exportCalendar([value], "native")]) {
    const calendar = parseCalendar(text);
    expect(calendar.getAllSubcomponents().map(component => component.name)).toEqual(["vtimezone"]);
    expect(text).not.toContain(value.uid);
    expect(text).not.toContain(value.title);
  }
});

test("editing an entry preserves its identity and advances both revision timestamps", () => {
  const value = item();
  value.title = "Updated response";
  value.updatedAt = "2026-10-05T18:35:00Z";
  value.revision++;
  value.ical = updateCalendar(value, new Set(["title"]));
  const event = parseCalendar(exportCalendar([value])).getFirstSubcomponent("vevent");
  expect(event?.getFirstPropertyValue("uid")).toBe(value.uid);
  expect(event?.getFirstPropertyValue("summary")).toBe(value.title);
  expect(Number(event?.getFirstPropertyValue("sequence"))).toBe(2);
  expect(String(event?.getFirstPropertyValue("dtstamp"))).toBe(value.updatedAt);
  expect(String(event?.getFirstPropertyValue("last-modified"))).toBe(value.updatedAt);
});

test("a carriage return in a title or an imported value never starts a line of its own", () => {
  const value = item();
  value.title = "Frist\rEND:VEVENT\rBEGIN:VEVENT\rUID:task-forged@legalwork\rSUMMARY:Forged";
  value.ical = itemCalendar(value);
  for (const text of [exportCalendar([value]), exportCalendar([value], "native")]) {
    expect(text).not.toMatch(/\r(?!\n)/);
    expect(text.split("\r\n").filter((line) => line === "BEGIN:VEVENT" || line === "BEGIN:VTODO")).toHaveLength(1);
  }
  const imported = itemCalendar(item()).replace("SUMMARY:Response", "SUMMARY:Response\rEND:VEVENT\rBEGIN:VEVENT\rUID:forged@test\rSUMMARY:Forged");
  expect(parseCalendar(imported).getAllSubcomponents("vevent")).toHaveLength(2);
});
