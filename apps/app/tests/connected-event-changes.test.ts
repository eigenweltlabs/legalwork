import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { connectorCalendarListSchema, type ConnectorCalendarEvent } from "@legalwork/types/connectors";
import { createLegalworkServerClient, LegalworkServerError } from "../src/app/lib/legalwork-server";
import { connectedEventOptions } from "../src/react-app/domains/calendar/calendar-cache";
import { connectedEventChanges, connectedEventError, calendarWritable } from "../src/react-app/domains/calendar/connected-event-changes";
import { canMoveEvent, moveCalendarEvent } from "../src/react-app/domains/calendar/calendar-event-move";
import { connectedOccurrence, type ConnectedCalendar } from "../src/react-app/domains/calendar/connected-calendars";

const calendar: ConnectedCalendar = { key: "google:account:work", id: "work", name: "Work", connectionId: "account", connectorId: "google-calendar", providerName: "Google Calendar", canWrite: true };
const base = { allDay: false, status: "confirmed", webUrl: null, description: "", location: "", recurrence: [], attendees: [], attachments: [], isOrganizer: true, canEdit: true };
const event = (id: string, start: string, extra: Partial<ConnectorCalendarEvent> = {}): ConnectorCalendarEvent =>
  ({ ...base, id, title: id, start, end: start.replace("T09", "T10"), etag: `"${id}-1"`, ...extra });

/** The server as the Calendar page sees it: list results, plus answers to its writes. */
function setup(initial: ConnectorCalendarEvent[]) {
  let events = initial;
  const writes: { action: string; input: unknown }[] = [];
  let fail = false;
  const server = createLegalworkServerClient({ baseUrl: "https://calendar.invalid", token: "account" });
  const client = { ...server,
    callExtensionAction: async () => ({ ok: true, extensionId: "google-calendar", action: "list_events", result: { events } }),
    createConnectedCalendarEvent: async (_: string, input: Parameters<typeof server.createConnectedCalendarEvent>[1]) => {
      writes.push({ action: "create", input });
      const created = event("new", input.start, { title: input.title });
      events = [...events, created];
      return created;
    },
    updateConnectedCalendarEvent: async (_: string, input: Parameters<typeof server.updateConnectedCalendarEvent>[1]) => {
      writes.push({ action: "update", input });
      const saved = { ...events.find(entry => entry.id === input.eventId)!, ...input.changes, etag: "\"v2\"" };
      events = events.map(entry => entry.id === saved.id ? saved : entry);
      return saved;
    },
    deleteConnectedCalendarEvent: async (_: string, input: Parameters<typeof server.deleteConnectedCalendarEvent>[1]) => {
      writes.push({ action: "delete", input });
      if (fail) throw new LegalworkServerError(409, "connector_calendar_changed", "changed");
      events = events.filter(entry => entry.id !== input.eventId);
      return { ok: true as const, eventId: input.eventId };
    },
  };
  return { client, writes, failDeletes: () => { fail = true; } };
}

async function loaded(cache: QueryClient, client: ReturnType<typeof setup>["client"]) {
  const observer = new QueryObserver(cache, connectedEventOptions(client, calendar, "2026-11-09", "2026-11-16", "UTC"));
  const stop = observer.subscribe(() => {});
  await observer.refetch();
  return { titles: () => (observer.getCurrentResult().data ?? []).map(item => item.title), items: () => observer.getCurrentResult().data ?? [], stop };
}

test("a new event appears in the loaded week as soon as the provider confirms it", async () => {
  const cache = new QueryClient(), fixture = setup([event("hearing", "2026-11-10T09:00:00Z")]);
  try {
    const week = await loaded(cache, fixture.client);
    await connectedEventChanges(cache, fixture.client).create(calendar, { title: "Client call", start: "2026-11-11T09:00:00Z", end: "2026-11-11T10:00:00Z", allDay: false }, false);
    expect(week.titles()).toEqual(["hearing", "Client call"]);
    expect(fixture.writes[0]).toEqual({ action: "create", input: { title: "Client call", start: "2026-11-11T09:00:00Z", end: "2026-11-11T10:00:00Z", allDay: false, connectionId: "account", calendarId: "work" } });
    week.stop();
  } finally { cache.clear(); }
});

test("an edit is sent with the version that was on screen, and the week shows the saved event", async () => {
  const cache = new QueryClient(), fixture = setup([event("hearing", "2026-11-10T09:00:00Z")]);
  try {
    const week = await loaded(cache, fixture.client);
    await connectedEventChanges(cache, fixture.client).update(week.items()[0], { scope: "occurrence", notify: false, googleMeet: false, changes: { title: "Hearing prep" } });
    expect(fixture.writes[0]?.input).toMatchObject({ eventId: "hearing", etag: "\"hearing-1\"", scope: "occurrence", changes: { title: "Hearing prep" } });
    expect(week.titles()).toEqual(["Hearing prep"]);
    expect(week.items()[0].connectedEvent?.etag).toBe("\"v2\"");
    week.stop();
  } finally { cache.clear(); }
});

test("deleting a series hides every loaded occurrence at once", async () => {
  const cache = new QueryClient(), fixture = setup([
    event("standup_1", "2026-11-10T09:00:00Z", { seriesId: "standup" }), event("standup_2", "2026-11-11T09:00:00Z", { seriesId: "standup" }), event("hearing", "2026-11-12T09:00:00Z"),
  ]);
  try {
    const week = await loaded(cache, fixture.client);
    const pending = connectedEventChanges(cache, fixture.client).remove(week.items()[0], "series", false);
    expect(week.titles()).toEqual(["hearing"]);
    await pending;
    expect(fixture.writes[0]?.input).toMatchObject({ eventId: "standup_1", scope: "series", notify: false });
    week.stop();
  } finally { cache.clear(); }
});

test("a delete the provider refuses puts the event back", async () => {
  const cache = new QueryClient(), fixture = setup([event("hearing", "2026-11-10T09:00:00Z")]);
  fixture.failDeletes();
  try {
    const week = await loaded(cache, fixture.client);
    await expect(connectedEventChanges(cache, fixture.client).remove(week.items()[0], "occurrence", false)).rejects.toMatchObject({ code: "connector_calendar_changed" });
    expect(week.titles()).toEqual(["hearing"]);
    week.stop();
  } finally { cache.clear(); }
});

test("calendars are writable only where the provider says so", () => {
  const page = connectorCalendarListSchema.parse({ calendars: [{ id: "a", name: "Mine", canWrite: true, canAddMeet: true }, { id: "b", name: "Holidays" }] });
  expect(page.calendars.map(entry => calendarWritable({ ...calendar, ...entry }))).toEqual([true, false]);
});

test("an Outlook write without recurrence or attachments is placed with the same defaults as a list response", async () => {
  const cache = new QueryClient(), fixture = setup([]);
  const outlook: ConnectedCalendar = { ...calendar, connectorId: "outlook-calendar", key: "outlook:work", canAddTeams: true };
  const page = connectedEventOptions(fixture.client, outlook, "2026-11-09", "2026-11-16", "UTC");
  cache.setQueryData(page.queryKey, []);
  const client = { ...fixture.client, createConnectedCalendarEvent: async () => {
    const saved = event("call", "2026-11-10T09:00:00Z");
    Reflect.deleteProperty(saved, "recurrence");
    Reflect.deleteProperty(saved, "attachments");
    return saved;
  } };
  try {
    await connectedEventChanges(cache, client).create(outlook, { title: "Call", start: "2026-11-10T09:00:00Z", end: "2026-11-10T10:00:00Z", allDay: false }, true);
    expect(cache.getQueryData(page.queryKey)?.[0]?.connectedEvent).toMatchObject({ recurrence: [], attachments: [] });
  } finally { cache.clear(); }
});

test("only the chosen calendar's supported meeting link is requested, and it can be switched off", async () => {
  const cache = new QueryClient(), fixture = setup([]);
  const fields = { title: "Call", start: "2026-11-11T09:00:00Z", end: "2026-11-11T10:00:00Z", allDay: false };
  const create = connectedEventChanges(cache, fixture.client).create;
  try {
    await create({ ...calendar, canAddMeet: true }, fields, true);
    await create({ ...calendar, connectorId: "outlook-calendar", canAddTeams: true }, fields, true);
    await create({ ...calendar, canAddMeet: true }, fields, false);
    await create(calendar, fields, true);
    const common = { ...fields, connectionId: calendar.connectionId, calendarId: calendar.id };
    expect(fixture.writes.map(write => write.input)).toEqual([{ ...common, googleMeet: true }, { ...common, teams: true }, common, common]);
  } finally { cache.clear(); }
});

test("moving an event snaps to a quarter hour, preserves its duration and skips no-op drops", () => {
  const local = (day: string, time: string) => new Date(day + "T" + time).toISOString();
  const item = connectedOccurrence(calendar, event("test", local("2026-10-24", "09:00"), { end: local("2026-10-24", "10:20") }), Intl.DateTimeFormat().resolvedOptions().timeZone)!;
  expect(moveCalendarEvent(item, "2026-10-24", "2026-10-24", 3)).toBeUndefined();
  expect(moveCalendarEvent(item, "2026-10-24", "2026-10-25", -33)).toMatchObject({ start: local("2026-10-25", "08:30"), end: local("2026-10-25", "09:50") });
  expect(moveCalendarEvent(item, "2026-10-24", "2026-10-25", 870)).toMatchObject({ start: local("2026-10-25", "23:30"), end: local("2026-10-26", "00:50") });
});

test("multi-day events keep exclusive end dates and protected entries cannot be dragged", () => {
  const source = event("holiday", "2026-12-30", { allDay: true, end: "2027-01-02" });
  const item = connectedOccurrence(calendar, source, "UTC")!;
  expect(moveCalendarEvent(item, "2026-12-31", "2027-01-01", 0)).toMatchObject({ start: "2026-12-31", end: "2027-01-03" });
  for (const override of [{ canEdit: false }, { status: "cancelled" }, { etag: null }, { end: null }]) {
    expect(canMoveEvent(connectedOccurrence(calendar, { ...source, ...override }, "UTC")!)).toBe(false);
  }
  expect(canMoveEvent(connectedOccurrence({ ...calendar, canWrite: false }, source, "UTC")!)).toBe(false);
  expect(canMoveEvent({ ...item, connectedEvent: undefined })).toBe(false);
});

test("provider refusals are explained in the user's words", () => {
  expect(connectedEventError(new LegalworkServerError(409, "connector_calendar_changed", "This event changed in Google Calendar."))).toContain("changed in the meantime");
  expect(connectedEventError(new LegalworkServerError(400, "connector_calendar_cancel_notifies", "x"))).toContain("Outlook informs the guests");
  expect(connectedEventError(new Error("Offline"))).toBe("Offline");
});
