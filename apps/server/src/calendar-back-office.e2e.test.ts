import { expect, test } from "bun:test";
import { projectLinkFields } from "./project-schema.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { CalendarItemSchema } from "@legalwork/types/calendar";
import { BackOfficeModelSchema, BackOfficeRecordSchema } from "./back-office/schema.js";
import { startServer } from "./server.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { calendarStore } from "./calendar/store.js";
import { parseCalendar } from "./calendar/ical.js";
import { calculateDeadline } from "./calendar/deadline-rules.js";

const stateSchema = z.object({ directoryId: z.string(), model: BackOfficeModelSchema, permissions: z.object({ userId: z.string() }) });
const codeOf = async (response: Response) => z.object({ code: z.string() }).parse(await response.json()).code;
const summary = (ical: string) => String(parseCalendar(ical).getFirstSubcomponent("vevent")?.getFirstPropertyValue("summary") ?? parseCalendar(ical).getFirstSubcomponent("vtodo")?.getFirstPropertyValue("summary"));

test("deadlines in Back Office are the calendarEntries records: written through the calendar, linked by their fields, listed on a record's page", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-calendar-back-office-e2e-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`, { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(300); return response.json(); };
  const save = async (body: Record<string, unknown>) => BackOfficeRecordSchema.parse(z.object({ record: z.unknown() }).parse(await json(await request("/back-office/records", body))).record);
  try {
    const record = (objectId: string, name: string) => save({ objectId, revision: 0, values: { name } });
    const matter = await record("matters", "Acme ./. Beta"), client = await record("clients", "Acme AG");
    const person = await record("people", "Erika Muster");
    const state = stateSchema.parse(await json(await request("/back-office")));
    expect(state.model.objects.some(object => object.id === "calendarEntries")).toBe(true);
    const guard = { directoryId: state.directoryId, userId: state.permissions.userId };
    const workspace = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/projects", { name: "Kündigung", projectFields: projectLinkFields() }))).activeId;
    const calendar = `/workspace/${workspace}/calendar`;
    const item = async (response: Response) => CalendarItemSchema.parse(z.object({ item: z.unknown() }).parse(await json(response)).item);

    // Link records of a new deadline: the fields of its record.
    const deadline = await item(await request(calendar, { title: "Klageerwiderung", start: "2026-12-20", backOfficeLinks: { ...guard, add: [matter.id, person.id], remove: [] } }));
    const store = await calendarStore(config);
    const entry = () => store.records.raw("local", deadline.id);
    // The record holds the options as users read them: the calendar's own values are its store's.
    expect(entry()?.values).toMatchObject({ matters: [matter.id], people: [person.id], day: "2026-12-20", kind: "Deadline", status: "Active", provenance: "Manual" });
    expect(deadline).toMatchObject({ kind: "deadline", status: "active", provenance: { kind: "manual" } });
    const links = async () => z.object({ ids: z.array(z.string()) }).parse(await json(await request(`/back-office/native-links?${new URLSearchParams({ kind: "deadline", projectKey: workspace, sourceId: deadline.id, ...guard })}`))).ids.sort();
    expect(await links()).toEqual([matter.id, person.id].sort());
    // A change of its links alone goes whatever its revision; one with fields at an old revision is refused.
    const renamed = await item(await request(`${calendar}/${deadline.id}`, { revision: deadline.revision, title: "Klageerwiderung einreichen" }, "PATCH"));
    await item(await request(`${calendar}/${deadline.id}`, { revision: deadline.revision, backOfficeLinks: { ...guard, add: [client.id], remove: [person.id] } }, "PATCH"));
    expect(entry()?.values).toMatchObject({ name: "Klageerwiderung einreichen", matters: [matter.id], clients: [client.id], people: [] });
    expect(renamed.revision).toBeLessThan(entry()?.revision ?? 0);
    await json(await request("/back-office/native-links", { kind: "deadline", projectKey: workspace, sourceId: deadline.id, ...guard, add: [person.id], remove: [client.id] }));
    expect(await links()).toEqual([matter.id, person.id].sort());

    // The record page of each lists the deadline, from the record index; a type without a link field is refused.
    for (const target of [matter, person]) {
      const linked = z.object({ links: z.array(z.object({ kind: z.string(), sourceId: z.string(), title: z.string() })) }).parse(await json(await request(`/back-office/native-linked/${target.id}`)));
      expect(linked.links, target.objectId).toEqual([{ kind: "deadline", sourceId: deadline.id, title: "Klageerwiderung einreichen" }]);
    }
    const fee = await record("feeAgreements", "Pauschale");
    expect(await codeOf(await request("/back-office/native-links", { kind: "deadline", projectKey: workspace, sourceId: deadline.id, ...guard, add: [fee.id], remove: [] }))).toBe("task_link_type");

    // Its record changed in Back Office: through the calendar, so its iCal and day follow.
    const before = entry()!;
    const moved = await save({ id: deadline.id, objectId: "calendarEntries", revision: before.revision, values: { name: "Frist Erwiderung", start: "2027-01-08", reminders: ["60"] } });
    expect(moved.values).toMatchObject({ name: "Frist Erwiderung", start: "2027-01-08", day: "2027-01-08", reminders: ["60"], matters: [matter.id] });
    expect(summary(String(moved.values.ical))).toBe("Frist Erwiderung");
    expect(store.get(workspace, deadline.id)).toMatchObject({ title: "Frist Erwiderung", start: "2027-01-08", reminders: [60] });
    // A colleague's older change of another field still goes; of the same field it is refused.
    const old = await save({ id: deadline.id, objectId: "calendarEntries", revision: before.revision, values: { status: "Completed" }, expectedValues: { status: "Active" } });
    expect(old.values.status).toBe("Completed");
    expect(store.get(workspace, deadline.id).status).toBe("completed");
    expect(await codeOf(await request("/back-office/records", { id: deadline.id, objectId: "calendarEntries", revision: before.revision, values: { name: "Mine" }, expectedValues: { name: "Klageerwiderung" } })))
      .toBe("back_office_conflict");

    // What the Calendar writes, a new entry, sharing, batches and CSV import are refused.
    for (const values of [{ day: "2027-02-01" }, { kind: "Event" }, { ical: "BEGIN:VCALENDAR" }, { project: null }, { calculation: "{}" }])
      expect(await codeOf(await request("/back-office/records", { id: deadline.id, objectId: "calendarEntries", revision: old.revision, values })), JSON.stringify(values)).toBe("back_office_calendar_record");
    expect(await codeOf(await request("/back-office/records", { id: crypto.randomUUID(), create: true, objectId: "calendarEntries", revision: 0, values: { name: "Neu" } }))).toBe("back_office_calendar_record");
    expect(await codeOf(await request("/back-office/records", { id: deadline.id, objectId: "calendarEntries", revision: old.revision, values: { assignee: person.id } }))).toBe("task_assignee");
    expect(await codeOf(await request(`/back-office/records/${deadline.id}/sharing`, { revision: old.revision, sharing: { entries: [], follows: false } }, "PUT"))).toBe("back_office_task_record");
    expect(await codeOf(await request("/back-office/records/batch", { directoryId: state.directoryId, records: [{ id: crypto.randomUUID(), objectId: "calendarEntries", values: { name: "Imported" } }] })))
      .toBe("back_office_calendar_record");
    expect((await request("/back-office/import/preview", { objectId: "calendarEntries", csv: "name\nA", mapping: { name: "name" } })).status).toBe(403);

    // A calculated deadline's date is changed in the Calendar, with the reason.
    const receipt = store.recordCalculation(workspace, calculateDeadline({ rule: "de-zpo-period", region: "NW", triggerDate: "2026-01-31", duration: 1, unit: "months", source: "Test order" }), "fixture");
    const calculated = store.create(workspace, { title: "Berufung", start: receipt.deadlineDay, timeZone: receipt.timeZone }, receipt.id);
    expect(await codeOf(await request("/back-office/records", { id: calculated.id, objectId: "calendarEntries", revision: calculated.revision, values: { start: "2026-03-09" } }))).toBe("back_office_calendar_record");

    // Archived and restored there: the entry goes to the Calendar's trash and back. Open in calendar finds its project.
    const archived = await save({ id: deadline.id, objectId: "calendarEntries", revision: old.revision, values: {}, archived: true });
    expect(store.get(workspace, deadline.id).deletedAt).not.toBeNull();
    await save({ id: deadline.id, objectId: "calendarEntries", revision: archived.revision, values: {}, archived: false });
    expect(store.get(workspace, deadline.id).deletedAt).toBeNull();
    expect(await json(await request(`/back-office/calendar-entries/${deadline.id}/project`))).toEqual({ workspaceId: workspace });
    // Its table reads it like any type.
    const page = z.object({ records: z.array(z.object({ id: z.string() })) }).parse(await json(await request("/back-office/query", { objectId: "calendarEntries" })));
    expect(page.records.map(row => row.id).sort()).toEqual([deadline.id, calculated.id].sort());
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
