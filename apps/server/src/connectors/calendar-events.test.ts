import { expect, test } from "bun:test";
import { connectedEventChangeInput, connectedEventCreateInput, connectedEventDeleteInput, createEvent, deleteEvent, updateEvent } from "./calendar-events.js";
import type { ConnectorRequest, ConnectorRequestOptions } from "./request.js";

type Call = { path: string; method: string; headers?: Record<string, string>; body?: unknown };

/** Answers like the provider API would; records every request the operation makes. */
function provider(answer: (path: string, method: string) => unknown) {
  const calls: Call[] = [];
  const request: ConnectorRequest = async (path: string, options: ConnectorRequestOptions = {}) => {
    const method = options.method ?? "GET";
    calls.push({ path, method, headers: options.headers, body: options.body });
    return answer(path, method);
  };
  return { request, calls, writes: () => calls.filter(call => call.method !== "GET") };
}

const googleCalendar = (accessRole = "owner") => ({ accessRole, timeZone: "Europe/Berlin", conferenceProperties: { allowedConferenceSolutionTypes: ["hangoutsMeet"] } });
const googleEvent = { id: "event_1", etag: "\"v1\"", summary: "Hearing prep", start: { dateTime: "2026-11-10T10:00:00+01:00", timeZone: "Europe/Berlin" }, end: { dateTime: "2026-11-10T11:00:00+01:00", timeZone: "Europe/Berlin" }, organizer: { email: "me@example.invalid", self: true } };
const change = (changes: Record<string, unknown>, extra: Record<string, unknown> = {}) => connectedEventChangeInput.parse({ calendarId: "primary", eventId: "event_1", etag: "\"v1\"", changes, ...extra });

test("Google: an edit is sent once, guarded by the version the user saw, without notifying guests", async () => {
  const google = provider((path, method) => path.includes("calendarList") ? googleCalendar() : method === "PATCH" ? { ...googleEvent, etag: "\"v2\"", summary: "Hearing preparation" } : googleEvent);
  const result = await updateEvent("google-calendar", google.request, change({ title: "Hearing preparation" }));
  expect(result).toMatchObject({ title: "Hearing preparation", etag: "\"v2\"" });
  expect(google.writes()).toEqual([{ path: "/calendar/v3/calendars/primary/events/event_1?sendUpdates=none&conferenceDataVersion=1", method: "PATCH", headers: { "If-Match": "\"v1\"" }, body: { summary: "Hearing preparation" } }]);
});

test("an event changed at the provider since it was opened is not overwritten", async () => {
  const google = provider(path => path.includes("calendarList") ? googleCalendar() : { ...googleEvent, etag: "\"v9\"" });
  await expect(updateEvent("google-calendar", google.request, change({ title: "Stale" }))).rejects.toMatchObject({ code: "connector_calendar_changed" });
  await expect(deleteEvent("google-calendar", google.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "event_1", etag: "\"v1\"" }))).rejects.toMatchObject({ code: "connector_calendar_changed" });
  expect(google.writes()).toEqual([]);
});

test("a read-only calendar is refused before its events are read or written", async () => {
  const google = provider(path => path.includes("calendarList") ? googleCalendar("reader") : googleEvent);
  await expect(updateEvent("google-calendar", google.request, change({ title: "x" }))).rejects.toMatchObject({ code: "connector_calendar_read_only" });
  await expect(createEvent("google-calendar", google.request, connectedEventCreateInput.parse({ calendarId: "primary", title: "x", start: "2026-11-10T09:00:00Z", end: "2026-11-10T10:00:00Z" }))).rejects.toMatchObject({ code: "connector_calendar_read_only" });
  const outlook = provider(path => path.endsWith("?$select=canEdit,allowedOnlineMeetingProviders") ? { canEdit: false } : {});
  await expect(deleteEvent("outlook-calendar", outlook.request, connectedEventDeleteInput.parse({ calendarId: "shared", eventId: "e", etag: "W/\"1\"" }))).rejects.toMatchObject({ code: "connector_calendar_read_only" });
  expect(google.calls.filter(call => call.path.includes("/events"))).toEqual([]);
  expect(outlook.calls).toHaveLength(1);
});

test("Google: moving one occurrence of a series moves the whole series by the same amount", async () => {
  const occurrence = { ...googleEvent, id: "event_1_20261110T090000Z", recurringEventId: "event_1" };
  const master = { ...googleEvent, etag: "\"m1\"", start: { dateTime: "2026-11-03T10:00:00+01:00", timeZone: "Europe/Berlin" }, end: { dateTime: "2026-11-03T11:00:00+01:00", timeZone: "Europe/Berlin" }, recurrence: ["RRULE:FREQ=WEEKLY"] };
  const google = provider((path, method) => path.includes("calendarList") ? googleCalendar() : method === "PATCH" ? master : path.includes("event_1_2026") ? occurrence : master);
  await updateEvent("google-calendar", google.request, change({ start: "2026-11-10T11:30:00+01:00", end: "2026-11-10T13:00:00+01:00" }, { eventId: occurrence.id, scope: "series" }));
  expect(google.writes()).toEqual([{ path: "/calendar/v3/calendars/primary/events/event_1?sendUpdates=none&conferenceDataVersion=1", method: "PATCH", headers: { "If-Match": "\"m1\"" },
    body: { start: { date: null, dateTime: "2026-11-03T10:30:00.000Z", timeZone: "Europe/Berlin" }, end: { date: null, dateTime: "2026-11-03T12:00:00.000Z", timeZone: "Europe/Berlin" } } }]);
});

test("switching a whole series between all-day and timed is refused with an explanation", async () => {
  const occurrence = { ...googleEvent, recurringEventId: "series" };
  const google = provider(path => path.includes("calendarList") ? googleCalendar() : path.endsWith("/series") ? { ...googleEvent, id: "series", etag: "\"m\"" } : occurrence);
  await expect(updateEvent("google-calendar", google.request, change({ allDay: true, start: "2026-11-10", end: "2026-11-11" }, { scope: "series" }))).rejects.toMatchObject({ code: "connector_calendar_series_mode" });
  expect(google.writes()).toEqual([]);
});

test("an attendee's copy cannot be edited, and deleting it never cancels the meeting for others", async () => {
  const invited = { ...googleEvent, organizer: { email: "partner@example.invalid", self: false }, attendees: [{ email: "me@example.invalid", responseStatus: "accepted" }] };
  const google = provider(path => path.includes("calendarList") ? googleCalendar() : invited);
  await expect(updateEvent("google-calendar", google.request, change({ title: "Mine" }))).rejects.toMatchObject({ code: "connector_calendar_organizer_only" });
  await deleteEvent("google-calendar", google.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "event_1", etag: "\"v1\"", notify: true }));
  expect(google.writes()).toEqual([{ path: "/calendar/v3/calendars/primary/events/event_1?sendUpdates=none", method: "DELETE", headers: { "If-Match": "\"v1\"" }, body: undefined }]);
});

test("Google: the organizer chooses whether guests hear about a deleted meeting", async () => {
  const meeting = { ...googleEvent, attendees: [{ email: "client@example.invalid" }] };
  for (const notify of [true, false]) {
    const google = provider(path => path.includes("calendarList") ? googleCalendar() : meeting);
    await deleteEvent("google-calendar", google.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "event_1", etag: "\"v1\"", notify }));
    expect(google.writes()[0]?.path).toBe(`/calendar/v3/calendars/primary/events/event_1?sendUpdates=${notify ? "all" : "none"}`);
  }
});

const outlookEvent = { id: "AAMk=", "@odata.etag": "W/\"1\"", subject: "Call", isOrganizer: true, start: { dateTime: "2026-11-10T09:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-11-10T10:00:00.0000000", timeZone: "UTC" } };
const outlook = (event: Record<string, unknown>, master?: Record<string, unknown>) => provider((path, method) => {
  if (path.endsWith("?$select=canEdit,allowedOnlineMeetingProviders")) return { canEdit: true };
  if (method === "PATCH") return { ...event, "@odata.etag": "W/\"2\"" };
  if (method !== "GET") return null;
  return master && path.endsWith(encodeURIComponent(String(master.id))) ? master : event;
});

test("Outlook: edits are written as Graph fields and guarded by the event's version", async () => {
  const graph = outlook(outlookEvent);
  const result = await updateEvent("outlook-calendar", graph.request, connectedEventChangeInput.parse({ calendarId: "primary", eventId: "AAMk=", etag: "W/\"1\"",
    changes: { title: "Client call", location: "Room 2", start: "2026-11-10T10:00:00Z", end: "2026-11-10T11:30:00Z", reminders: [15] } }));
  expect(result).toMatchObject({ etag: "W/\"2\"" });
  expect(graph.writes()).toEqual([{ path: "/v1.0/me/calendar/events/AAMk%3D", method: "PATCH", headers: { "If-Match": "W/\"1\"", Prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"' },
    body: { subject: "Client call", location: { displayName: "Room 2" }, start: { dateTime: "2026-11-10T10:00:00.000", timeZone: "UTC" }, end: { dateTime: "2026-11-10T11:30:00.000", timeZone: "UTC" }, isAllDay: false, isReminderOn: true, reminderMinutesBeforeStart: 15 } }]);
  await expect(updateEvent("outlook-calendar", outlook(outlookEvent).request, connectedEventChangeInput.parse({ calendarId: "primary", eventId: "AAMk=", etag: "W/\"1\"", changes: { reminders: [10, 60] } }))).rejects.toMatchObject({ code: "connector_calendar_reminders" });
});

test("Outlook: an organizer's meeting is cancelled with a notice to guests, never deleted silently", async () => {
  const meeting = { ...outlookEvent, attendees: [{ emailAddress: { address: "client@example.invalid" } }] };
  const silent = outlook(meeting);
  await expect(deleteEvent("outlook-calendar", silent.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "AAMk=", etag: "W/\"1\"" }))).rejects.toMatchObject({ code: "connector_calendar_cancel_notifies" });
  expect(silent.writes()).toEqual([]);
  const graph = outlook(meeting);
  await deleteEvent("outlook-calendar", graph.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "AAMk=", etag: "W/\"1\"", notify: true }));
  expect(graph.writes()).toEqual([{ path: "/v1.0/me/calendar/events/AAMk%3D/cancel", method: "POST", headers: undefined, body: {} }]);
  const own = outlook(outlookEvent);
  await deleteEvent("outlook-calendar", own.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "AAMk=", etag: "W/\"1\"" }));
  expect(own.writes()).toEqual([{ path: "/v1.0/me/calendar/events/AAMk%3D", method: "DELETE", headers: { "If-Match": "W/\"1\"" }, body: undefined }]);
});

test("Outlook: deleting the whole series removes its series master", async () => {
  const occurrence = { ...outlookEvent, id: "occ", type: "occurrence", seriesMasterId: "master" };
  const graph = outlook(occurrence, { ...outlookEvent, id: "master", "@odata.etag": "W/\"m\"", type: "seriesMaster" });
  await deleteEvent("outlook-calendar", graph.request, connectedEventDeleteInput.parse({ calendarId: "primary", eventId: "occ", etag: "W/\"1\"", scope: "series" }));
  expect(graph.writes()).toEqual([{ path: "/v1.0/me/calendar/events/master", method: "DELETE", headers: { "If-Match": "W/\"m\"" }, body: undefined }]);
});

test("Outlook: moving an all-day occurrence shifts the series by whole days", async () => {
  const day = (date: string) => ({ dateTime: `${date}T00:00:00.0000000`, timeZone: "UTC" });
  const occurrence = { ...outlookEvent, id: "occ", isAllDay: true, type: "occurrence", seriesMasterId: "master", start: day("2026-11-12"), end: day("2026-11-13") };
  const graph = outlook(occurrence, { ...occurrence, id: "master", "@odata.etag": "W/\"m\"", type: "seriesMaster", seriesMasterId: null, start: day("2026-11-05"), end: day("2026-11-06") });
  await updateEvent("outlook-calendar", graph.request, connectedEventChangeInput.parse({ calendarId: "primary", eventId: "occ", etag: "W/\"1\"", scope: "series", changes: { allDay: true, start: "2026-11-13", end: "2026-11-15" } }));
  expect(graph.writes()[0]).toMatchObject({ path: "/v1.0/me/calendar/events/master", body: { start: { dateTime: "2026-11-06T00:00:00", timeZone: "UTC" }, end: { dateTime: "2026-11-08T00:00:00", timeZone: "UTC" }, isAllDay: true } });
});

test("Outlook creates a Teams meeting only on request and where supported", async () => {
  const input = { calendarId: "primary", title: "Call", start: "2026-11-10T09:00:00Z", end: "2026-11-10T10:00:00Z" };
  for (const teams of [true, false]) {
    const graph = provider((path, method) => {
      if (method === "POST") return outlookEvent;
      expect(path).toContain("allowedOnlineMeetingProviders");
      return { canEdit: true, allowedOnlineMeetingProviders: ["teamsForBusiness"] };
    });
    await createEvent("outlook-calendar", graph.request, connectedEventCreateInput.parse({ ...input, teams }));
    expect(graph.writes()).toHaveLength(1);
    const body = graph.writes()[0]?.body;
    if (teams) expect(body).toMatchObject({ isOnlineMeeting: true, onlineMeetingProvider: "teamsForBusiness" });
    else expect(body).not.toHaveProperty("isOnlineMeeting");
  }
  const graph = provider(() => ({ canEdit: true, allowedOnlineMeetingProviders: ["skypeForBusiness"] }));
  await expect(createEvent("outlook-calendar", graph.request, connectedEventCreateInput.parse({ ...input, teams: true }))).rejects.toMatchObject({ code: "connector_teams_unavailable" });
  expect(graph.writes()).toEqual([]);
});

test("Google Meet is only added where the calendar offers it", async () => {
  const google = provider(path => path.includes("calendarList") ? { accessRole: "writer" } : googleEvent);
  await expect(createEvent("google-calendar", google.request, connectedEventCreateInput.parse({ calendarId: "primary", title: "Call", start: "2026-11-10T09:00:00Z", end: "2026-11-10T10:00:00Z", googleMeet: true }))).rejects.toMatchObject({ code: "connector_meet_unavailable" });
  expect(google.writes()).toEqual([]);
});
