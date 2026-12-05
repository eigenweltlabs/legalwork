import { describe, test, expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ICAL from "ical.js";
import { CalendarStore } from "./store.js";
import { occurrences, seriesStartBefore } from "./ical.js";
import { dayInZone, zonedInstant } from "./dates.js";
import { reminderHorizon } from "./service.js";

const store = async () => CalendarStore.open(join(await mkdtemp(join(tmpdir(), "calendar-window-test-")), "runtime.sqlite"));
const calendar = (...events: string[]) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n${events.map(e => `BEGIN:VEVENT\r\nUID:series@test\r\nDTSTAMP:20260901T000000Z\r\nSUMMARY:Series\r\n${e}\r\nEND:VEVENT\r\n`).join("")}END:VCALENDAR\r\n`;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// Each series is expanded over many windows: starting at the window must give exactly what walking
// the series from its first occurrence gives (same occurrences, same order, same exceptions).
const series: Record<string, string[]> = {
  "daily UTC": ["DTSTART:20210105T073000Z\r\nDTEND:20210105T080000Z\r\nRRULE:FREQ=DAILY"],
  "every third day": ["DTSTART:20220110T090000Z\r\nDTEND:20220110T100000Z\r\nRRULE:FREQ=DAILY;INTERVAL=3"],
  "daily on weekdays": ["DTSTART;TZID=Europe/Berlin:20230102T090000\r\nDTEND;TZID=Europe/Berlin:20230102T093000\r\nRRULE:FREQ=DAILY;BYDAY=MO,WE,FR"],
  "daily Berlin across DST": ["DTSTART;TZID=Europe/Berlin:20230301T090000\r\nDTEND;TZID=Europe/Berlin:20230301T100000\r\nRRULE:FREQ=DAILY"],
  "daily New York evening": ["DTSTART;TZID=America/New_York:20220315T213000\r\nDTEND;TZID=America/New_York:20220315T223000\r\nRRULE:FREQ=DAILY"],
  "floating local time": ["DTSTART:20230105T080000\r\nDTEND:20230105T090000\r\nRRULE:FREQ=DAILY;INTERVAL=2"],
  "all-day daily": ["DTSTART;VALUE=DATE:20220101\r\nDTEND;VALUE=DATE:20220102\r\nRRULE:FREQ=DAILY"],
  "weekly": ["DTSTART:20210104T100000Z\r\nDTEND:20210104T110000Z\r\nRRULE:FREQ=WEEKLY"],
  "fortnightly two days": ["DTSTART;TZID=Europe/Berlin:20220104T140000\r\nDTEND;TZID=Europe/Berlin:20220104T150000\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH"],
  "fortnightly weekend, week starts Sunday": ["DTSTART;VALUE=DATE:20220108\r\nDTEND;VALUE=DATE:20220109\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=SA,SU"],
  "weekly start off its BYDAY": ["DTSTART:20220105T120000Z\r\nDTEND:20220105T130000Z\r\nRRULE:FREQ=WEEKLY;BYDAY=MO,FR"],
  "monthly on the 31st": ["DTSTART;TZID=Europe/Berlin:20210131T090000\r\nDTEND;TZID=Europe/Berlin:20210131T100000\r\nRRULE:FREQ=MONTHLY"],
  "every five months on the 29th": ["DTSTART;VALUE=DATE:20200129\r\nDTEND;VALUE=DATE:20200130\r\nRRULE:FREQ=MONTHLY;INTERVAL=5"],
  "last Friday of the month": ["DTSTART:20210129T160000Z\r\nDTEND:20210129T170000Z\r\nRRULE:FREQ=MONTHLY;BYDAY=-1FR"],
  "last day of the month": ["DTSTART;VALUE=DATE:20210131\r\nDTEND;VALUE=DATE:20210201\r\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1"],
  "last working day": ["DTSTART:20210129T090000Z\r\nDTEND:20210129T100000Z\r\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"],
  "leap day yearly": ["DTSTART;VALUE=DATE:20160229\r\nDTEND;VALUE=DATE:20160301\r\nRRULE:FREQ=YEARLY"],
  "last Sunday of March": ["DTSTART;TZID=Europe/Berlin:20200329T120000\r\nDTEND;TZID=Europe/Berlin:20200329T130000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU"],
  "five-day hearing weekly": ["DTSTART;VALUE=DATE:20220103\r\nDTEND;VALUE=DATE:20220108\r\nRRULE:FREQ=WEEKLY"],
  "ends with UNTIL": ["DTSTART:20220101T090000Z\r\nDTEND:20220101T100000Z\r\nRRULE:FREQ=DAILY;UNTIL=20270115T090000Z"],
  "ended before the window": ["DTSTART:20200101T090000Z\r\nDTEND:20200101T100000Z\r\nRRULE:FREQ=DAILY;UNTIL=20210101T090000Z"],
  "counted (expanded from start)": ["DTSTART:20250101T090000Z\r\nDTEND:20250101T100000Z\r\nRRULE:FREQ=DAILY;COUNT=800"],
  "with exclusions": ["DTSTART:20220101T090000Z\r\nDTEND:20220101T100000Z\r\nRRULE:FREQ=DAILY\r\nEXDATE:20220105T090000Z,20261203T090000Z,20261210T090000Z\r\nEXDATE:20270102T090000Z"],
  "with all-day exclusions": ["DTSTART;VALUE=DATE:20220101\r\nDTEND;VALUE=DATE:20220102\r\nRRULE:FREQ=WEEKLY\r\nEXDATE;VALUE=DATE:20261203,20261210"],
  "with extra dates (expanded from start)": ["DTSTART:20220101T090000Z\r\nDTEND:20220101T100000Z\r\nRRULE:FREQ=WEEKLY\r\nRDATE:20261205T090000Z"],
  "moved and cancelled occurrences": [
    "DTSTART:20220103T090000Z\r\nDTEND:20220103T100000Z\r\nRRULE:FREQ=DAILY",
    // From before most windows far into them, from after them back into them, and one cancelled.
    "RECURRENCE-ID:20261110T090000Z\r\nDTSTART:20261205T150000Z\r\nDTEND:20261205T160000Z\r\nSUMMARY:Moved later",
    "RECURRENCE-ID:20270301T090000Z\r\nDTSTART:20261204T080000Z\r\nDTEND:20261204T083000Z\r\nSUMMARY:Moved earlier",
    "RECURRENCE-ID:20261206T090000Z\r\nDTSTART:20261206T090000Z\r\nDTEND:20261206T100000Z\r\nSTATUS:CANCELLED",
    "RECURRENCE-ID:20261130T090000Z\r\nDTSTART:20261130T090000Z\r\nDTEND:20261212T100000Z\r\nSUMMARY:Stretched",
  ],
};
const windows: [string, number][] = [];
for (const from of ["2021-01-01", "2024-02-26", "2024-12-29", "2026-03-27", "2026-10-23", "2026-11-28", "2026-12-04", "2027-01-31", "2028-02-27"])
  for (const days of [1, 7, 35, 366]) windows.push([from, days]);

describe("calendar expansion starts at the requested window", () => {
  for (const [name, events] of Object.entries(series)) test(name, async () => {
    const db = await store(), [item] = db.import("project", calendar(...events), "source.ics");
    for (const [from, days] of windows) {
      const to = addDays(from, days);
      const fast = occurrences(item, "P", from, to), full = occurrences(item, "P", from, to, undefined, { fromSeriesStart: true });
      expect({ from, to, occurrences: fast }).toEqual({ from, to, occurrences: full });
    }
  });

  test("DST changes keep the local time of a Berlin series in a window years later", async () => {
    const db = await store(), [item] = db.import("project", calendar(series["daily Berlin across DST"][0]), "dst.ics");
    // 2028-03-26 and 2028-10-29 are the DST changes in Berlin.
    expect(occurrences(item, "P", "2028-03-25", "2028-03-28").map(o => o.start)).toEqual(["2028-03-25T08:00:00.000Z", "2028-03-26T07:00:00.000Z", "2028-03-27T07:00:00.000Z"]);
    expect(occurrences(item, "P", "2028-10-28", "2028-10-31").map(o => o.start)).toEqual(["2028-10-28T07:00:00.000Z", "2028-10-29T08:00:00.000Z", "2028-10-30T08:00:00.000Z"]);
  });

  test("month ends and leap days are kept, not shifted, when the window is far from the start", async () => {
    const db = await store();
    const [monthly] = db.import("monthly", calendar(series["monthly on the 31st"][0]), "m.ics");
    expect(occurrences(monthly, "P", "2027-01-01", "2027-06-01").map(o => dayInZone(o.start, "Europe/Berlin"))).toEqual(["2027-01-31", "2027-03-31", "2027-05-31"]);
    const [leap] = db.import("leap", calendar(series["leap day yearly"][0]), "l.ics");
    // ical.js moves the 29 February of a yearly series to 1 March in other years; the window keeps that.
    expect(occurrences(leap, "P", "2025-01-01", "2029-01-01").map(o => o.start)).toEqual(["2025-03-01", "2026-03-01", "2027-03-01", "2028-02-29"]);
  });

  test("a later start keeps the series lattice and is never after the window", () => {
    const parse = (text: string) => ICAL.Component.fromString(calendar(text)).getFirstSubcomponent("vevent")!;
    const start = (c: ICAL.Component) => c.getFirstPropertyValue("dtstart") as ICAL.Time;
    const weekly = parse("DTSTART:20210104T100000Z\r\nRRULE:FREQ=WEEKLY;INTERVAL=2");
    const moved = seriesStartBefore(weekly, start(weekly), "2026-12-01")!;
    expect(moved.toString()).toBe("2026-11-30T10:00:00Z");
    const berlin = parse("DTSTART;TZID=Europe/Berlin:20230301T090000\r\nRRULE:FREQ=DAILY");
    expect(seriesStartBefore(berlin, start(berlin), "2026-07-01")!.toString()).toBe("2026-07-01T09:00:00");
    const leap = parse("DTSTART;VALUE=DATE:20160229\r\nRRULE:FREQ=YEARLY");
    expect(seriesStartBefore(leap, start(leap), "2027-03-01")!.toString()).toBe("2024-02-29");
    const counted = parse("DTSTART:20210104T100000Z\r\nRRULE:FREQ=DAILY;COUNT=5000");
    expect(seriesStartBefore(counted, start(counted), "2026-12-01")).toBeNull();
    expect(seriesStartBefore(weekly, start(weekly), "2021-01-10")).toBeNull();
  });

  test("an open-ended daily series since 2021 costs the same as one that started last week", async () => {
    const db = await store(), [item] = db.import("project", calendar(series["daily UTC"][0]), "s.ics");
    occurrences(item, "P", "2026-12-04", "2026-12-11");
    const started = performance.now();
    for (let i = 0; i < 50; i++) occurrences(item, "P", "2026-12-04", "2026-12-11");
    // Walking from 2021 took about 2 ms per occurrence on the test VM (2,100 occurrences per call).
    expect((performance.now() - started) / 50).toBeLessThan(20);
  });

  test("an edited entry is expanded from its new text, not from the cache", async () => {
    const db = await store(), [item] = db.import("project", calendar("DTSTART;VALUE=DATE:20261201\r\nDTEND;VALUE=DATE:20261202\r\nRRULE:FREQ=DAILY"), "e.ics");
    expect(occurrences(item, "P", "2026-12-01", "2026-12-03")).toHaveLength(2);
    const edited = db.patch("project", item.id, { revision: item.revision, title: "Renamed" });
    expect(occurrences(edited, "P", "2026-12-01", "2026-12-03").map(o => o.title)).toEqual(["Renamed", "Renamed"]);
  });
});

describe("time zone conversion", () => {
  test("gaps and folds are still rejected and offsets resolved with the shared formatter", () => {
    expect(() => zonedInstant("2026-03-29T02:30:00", "Europe/Berlin")).toThrow("missing or ambiguous");
    expect(() => zonedInstant("2026-10-25T02:30:00", "Europe/Berlin")).toThrow("missing or ambiguous");
    expect(zonedInstant("2026-10-25T02:30:00+01:00", "Europe/Berlin")).toBe("2026-10-25T01:30:00.000Z");
    expect(zonedInstant("2026-07-01T09:00:00", "Europe/Berlin")).toBe("2026-07-01T07:00:00.000Z");
    expect(zonedInstant("2026-01-01T09:00:00", "America/New_York")).toBe("2026-01-01T14:00:00.000Z");
    expect(() => zonedInstant("2026-01-01T09:00:00", "Mars/Olympus")).toThrow("valid IANA");
  });
});

describe("reminder claim horizon", () => {
  test("reads only active entries that have reminders", async () => {
    const db = await store();
    const reminded = db.create("project", { title: "Default reminder", start: "2026-12-10" });
    const silent = db.create("project", { title: "No reminder", start: "2026-12-10", reminders: [] });
    const done = db.create("project", { title: "Done", start: "2026-12-10" });
    db.patch("project", done.id, { revision: done.revision, status: "completed" });
    const removed = db.create("project", { title: "Deleted", start: "2026-12-10" });
    db.remove("project", removed.id, removed.revision);
    db.import("project", calendar(series["daily UTC"][0]), "imported.ics");
    db.create("other", { title: "Other project", start: "2026-12-10" });
    expect(db.listWithReminders("project").map(item => item.id)).toEqual([reminded.id]);
    const renamed = db.patch("project", reminded.id, { revision: reminded.revision, title: "Renamed" });
    expect(db.listWithReminders("project").map(item => item.title)).toEqual(["Renamed"]);
    db.patch("project", reminded.id, { revision: renamed.revision, reminders: [] });
    expect(db.listWithReminders("project")).toEqual([]);
    expect(db.list("project").map(item => item.id)).toContain(silent.id);
  });
  test("queued reminders are written once per claim and stay delivered", async () => {
    const db = await store();
    db.enqueueReminders([{ key: "a", data: { title: "A" } }, { key: "b", data: { title: "B" } }]);
    expect(db.claimReminders().map(r => r.title)).toEqual(["A", "B"]);
    db.enqueueReminders([{ key: "a", data: { title: "A" } }, { key: "c", data: { title: "C" } }]);
    db.enqueueReminders([{ key: "c", data: { title: "C again" } }]);
    expect(db.claimReminders().map(r => r.title)).toEqual(["C again"]);
  });
  test("covers the longest reminder lead time, not a year", () => {
    const item = { reminders: [30, 1440], provenance: { kind: "manual" }, ical: "RRULE:FREQ=DAILY" } as Parameters<typeof reminderHorizon>[0];
    expect(reminderHorizon(item, "2026-12-05")).toBe("2026-12-09");
    expect(reminderHorizon({ ...item, reminders: [525600] }, "2026-12-05")).toBe("2027-12-06");
  });
});
