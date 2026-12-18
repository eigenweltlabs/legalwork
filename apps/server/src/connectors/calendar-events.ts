import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ServerConfig } from "../types.js";
import { ApiError } from "../errors.js";
import { connectorDefinition } from "./definition.js";
import { createConnectorRequest, type ConnectorRequest } from "./request.js";
import { calendarCreateInput, calendarEventFields, calendarEventInput, googleCalendarAdapter, outlookCalendarAdapter } from "./calendar.js";
import { connectedAccount } from "./drafts.js";

// Direct event changes for the Calendar page. They are reachable only through
// host routes the desktop app calls after the user confirms in the UI; agents
// keep using reviewed draft cards.
export const calendarConnectorIds = ["google-calendar", "outlook-calendar"] as const;
export type CalendarConnectorId = typeof calendarConnectorIds[number];

const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const version = z.string().min(1).max(1000);
const scope = z.enum(["occurrence", "series"]).default("occurrence");

export const connectedEventCreateInput = calendarCreateInput.safeExtend({ googleMeet: z.boolean().default(false), teams: z.boolean().default(false) });
export const connectedEventChangeInput = calendarEventInput.extend({
  etag: version, scope, notify: z.boolean().default(false), googleMeet: z.boolean().default(false),
  changes: z.object({ ...calendarEventFields, allDay: z.boolean() }).partial().strict(),
}).strict();
export const connectedEventDeleteInput = calendarEventInput.extend({ etag: version, scope, notify: z.boolean().default(false) }).strict();

type Event = Awaited<ReturnType<typeof googleCalendarAdapter.get>> | Awaited<ReturnType<typeof outlookCalendarAdapter.get>>;
type Changes = z.infer<typeof connectedEventChangeInput>["changes"];

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "Check the event details and try again.");
  return parsed.data;
}

function calendarConnector(id: string): CalendarConnectorId {
  const match = calendarConnectorIds.find(entry => entry === id);
  if (!match) throw new ApiError(404, "connector_not_found", "Choose a connected Google or Outlook calendar.");
  return match;
}

async function open(config: ServerConfig, id: CalendarConnectorId, connectionId: string | undefined) {
  return createConnectorRequest(config, id, await connectedAccount(config, id, connectionId));
}
function writable(id: CalendarConnectorId, request: ConnectorRequest, calendarId: string) {
  return (id === "google-calendar" ? googleCalendarAdapter : outlookCalendarAdapter).capabilities(request, { calendarId });
}

function read(id: CalendarConnectorId, request: ConnectorRequest, calendarId: string, eventId: string): Promise<Event> {
  return (id === "google-calendar" ? googleCalendarAdapter : outlookCalendarAdapter).get(request, { calendarId, eventId });
}

/** Reads the event the user is looking at and rejects it if the provider holds a newer version. */
async function current(id: CalendarConnectorId, request: ConnectorRequest, input: { calendarId: string; eventId: string; etag: string; scope: "occurrence" | "series" }) {
  const event = await read(id, request, input.calendarId, input.eventId);
  if (event.etag !== input.etag || event.status === "cancelled") throw new ApiError(409, "connector_calendar_changed", `This event changed in ${connectorDefinition(id).name}. Open it again to see the latest version.`);
  if (input.scope === "occurrence") return { event, target: event };
  if (!event.seriesId) throw new ApiError(400, "connector_calendar_not_recurring", "This event does not repeat.");
  return { event, target: await read(id, request, input.calendarId, event.seriesId) };
}

// Outlook reports UTC without a zone designator; Google includes an offset.
function instant(id: CalendarConnectorId, value: string) {
  return Date.parse(id === "outlook-calendar" && !/(Z|[+-]\d\d:\d\d)$/i.test(value) ? `${value}Z` : value);
}
const addDays = (day: string, days: number) => new Date(Date.parse(`${day.slice(0, 10)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const dayDifference = (from: string, to: string) => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

/** Moving an occurrence of a series moves every occurrence by the same amount, as provider calendars do. */
function seriesChanges(id: CalendarConnectorId, occurrence: Event, master: Event, changes: Changes): Changes {
  if (changes.start === undefined && changes.end === undefined && changes.allDay === undefined) return changes;
  if ((changes.allDay ?? occurrence.allDay) !== master.allDay) throw new ApiError(400, "connector_calendar_series_mode", `Switch between all-day and timed for one event at a time, or change the whole series in ${connectorDefinition(id).name}.`);
  if (!occurrence.start || !occurrence.end || !master.start || !master.end) throw new ApiError(409, "connector_calendar_version", "Open this event again before changing its series.");
  const start = changes.start ?? occurrence.start, end = changes.end ?? occurrence.end;
  if (master.allDay) {
    const first = addDays(master.start, dayDifference(occurrence.start, start));
    return { ...changes, start: first, end: addDays(first, dayDifference(start, end)) };
  }
  const first = instant(id, master.start) + instant(id, start) - instant(id, occurrence.start);
  return { ...changes, start: new Date(first).toISOString(), end: new Date(first + instant(id, end) - instant(id, start)).toISOString(), timeZone: changes.timeZone ?? master.timeZone ?? undefined };
}

function checkTimes(id: CalendarConnectorId, target: Event, changes: Changes) {
  if (changes.start === undefined && changes.end === undefined && changes.allDay === undefined) return;
  const allDay = changes.allDay ?? target.allDay, start = changes.start ?? target.start, end = changes.end ?? target.end;
  if (!start || !end || dateOnly.test(start) !== allDay || dateOnly.test(end) !== allDay || instant(id, end) <= instant(id, start)) {
    throw new ApiError(400, "invalid_payload", "Use dates for all-day events, times for timed events, and an end after the start.");
  }
}

function googleChanges(target: Event, changes: Changes) {
  const body: Record<string, unknown> = {};
  if (changes.title !== undefined) body.summary = changes.title;
  if (changes.description !== undefined) body.description = changes.description;
  if (changes.location !== undefined) body.location = changes.location;
  if (changes.start !== undefined || changes.end !== undefined || changes.allDay !== undefined || changes.timeZone !== undefined) {
    const allDay = changes.allDay ?? target.allDay, timeZone = changes.timeZone ?? target.timeZone ?? undefined;
    const value = (date: string | null | undefined) => allDay ? { date: date?.slice(0, 10), dateTime: null, timeZone: null } : { date: null, dateTime: date, timeZone };
    body.start = value(changes.start ?? target.start);
    body.end = value(changes.end ?? target.end);
  }
  if (changes.reminders !== undefined) body.reminders = { useDefault: false, overrides: changes.reminders.map(minutes => ({ method: "popup", minutes })) };
  return body;
}

function outlookChanges(target: Event, changes: Changes) {
  const body: Record<string, unknown> = {};
  if (changes.title !== undefined) body.subject = changes.title;
  if (changes.description !== undefined) body.body = { contentType: "Text", content: changes.description };
  if (changes.location !== undefined) body.location = { displayName: changes.location };
  if (changes.start !== undefined || changes.end !== undefined || changes.allDay !== undefined || changes.timeZone !== undefined) {
    const allDay = changes.allDay ?? target.allDay;
    const zone = changes.timeZone ?? target.timeZone ?? "UTC";
    const value = (date: string) => allDay ? { dateTime: `${date.slice(0, 10)}T00:00:00`, timeZone: zone } : { dateTime: new Date(instant("outlook-calendar", date)).toISOString().replace(/Z$/, ""), timeZone: "UTC" };
    const start = changes.start ?? target.start, end = changes.end ?? target.end;
    if (!start || !end) throw new ApiError(409, "connector_calendar_version", "Open this event again before changing its time.");
    Object.assign(body, { start: value(start), end: value(end), isAllDay: allDay });
  }
  if (changes.reminders !== undefined) {
    if (changes.reminders.length > 1) throw new ApiError(400, "connector_calendar_reminders", "Outlook supports one reminder per event.");
    Object.assign(body, { isReminderOn: changes.reminders.length > 0, ...(changes.reminders.length ? { reminderMinutesBeforeStart: changes.reminders[0] } : {}) });
  }
  return body;
}

export async function createConnectedCalendarEvent(config: ServerConfig, connectorId: string, args: unknown) {
  const id = calendarConnector(connectorId);
  const input = parse(connectedEventCreateInput, args);
  return createEvent(id, await open(config, id, input.connectionId), input);
}
export async function updateConnectedCalendarEvent(config: ServerConfig, connectorId: string, args: unknown) {
  const id = calendarConnector(connectorId);
  const input = parse(connectedEventChangeInput, args);
  return updateEvent(id, await open(config, id, input.connectionId), input);
}
export async function deleteConnectedCalendarEvent(config: ServerConfig, connectorId: string, args: unknown) {
  const id = calendarConnector(connectorId);
  const input = parse(connectedEventDeleteInput, args);
  return deleteEvent(id, await open(config, id, input.connectionId), input);
}

export async function createEvent(id: CalendarConnectorId, request: ConnectorRequest, input: z.infer<typeof connectedEventCreateInput>) {
  const capabilities = await writable(id, request, input.calendarId);
  if (input.googleMeet && !capabilities.canAddMeet) throw new ApiError(400, "connector_meet_unavailable", "Google Meet is not available for this calendar.");
  if (id === "outlook-calendar" && input.reminders && input.reminders.length > 1) throw new ApiError(400, "connector_calendar_reminders", "Outlook supports one reminder per event.");
  if (input.teams && (id !== "outlook-calendar" || !("canAddTeams" in capabilities && capabilities.canAddTeams))) {
    throw new ApiError(400, "connector_teams_unavailable", "Microsoft Teams is not available for this calendar.");
  }
  const { googleMeet, teams, ...event } = input;
  return id === "google-calendar" ? googleCalendarAdapter.create(request, event, googleMeet ? randomUUID() : undefined) : outlookCalendarAdapter.create(request, event, teams);
}

export async function updateEvent(id: CalendarConnectorId, request: ConnectorRequest, input: z.infer<typeof connectedEventChangeInput>) {
  const capabilities = await writable(id, request, input.calendarId);
  const { event, target } = await current(id, request, input);
  if (!event.canEdit) throw new ApiError(403, "connector_calendar_organizer_only", `Only the organizer can change this event. Open it in ${connectorDefinition(id).name} to change your own copy.`);
  const changes = input.scope === "series" ? seriesChanges(id, event, target, input.changes) : input.changes;
  checkTimes(id, target, changes);
  const addMeet = id === "google-calendar" && input.googleMeet && !event.conference?.url;
  if (addMeet && !capabilities.canAddMeet) throw new ApiError(400, "connector_meet_unavailable", "Google Meet is not available for this calendar.");
  if (!target.etag) throw new ApiError(409, "connector_calendar_version", "Open this event again before changing it.");
  const reference = { calendarId: input.calendarId, eventId: target.id };
  if (id === "google-calendar") {
    const body = googleChanges(target, changes);
    if (!Object.keys(body).length && !addMeet) throw new ApiError(400, "connector_calendar_no_changes", "Make a change before saving this event.");
    return googleCalendarAdapter.update(request, reference, target.etag, body, addMeet ? randomUUID() : undefined, input.notify && event.isOrganizer ? "all" : "none");
  }
  if (input.googleMeet) throw new ApiError(400, "connector_meet_unavailable", "Google Meet is only available with Google Calendar.");
  const body = outlookChanges(target, changes);
  if (!Object.keys(body).length) throw new ApiError(400, "connector_calendar_no_changes", "Make a change before saving this event.");
  return outlookCalendarAdapter.update(request, reference, target.etag, body);
}

export async function deleteEvent(id: CalendarConnectorId, request: ConnectorRequest, input: z.infer<typeof connectedEventDeleteInput>) {
  await writable(id, request, input.calendarId);
  const { event, target } = await current(id, request, input);
  if (!target.etag) throw new ApiError(409, "connector_calendar_version", "Open this event again before deleting it.");
  const reference = { calendarId: input.calendarId, eventId: target.id };
  const meeting = event.isOrganizer && target.attendees.length > 0;
  if (id === "google-calendar") await googleCalendarAdapter.remove(request, reference, target.etag, meeting && input.notify ? "all" : "none");
  else {
    // Graph always sends a cancellation when an organizer removes a meeting.
    if (meeting && !input.notify) throw new ApiError(400, "connector_calendar_cancel_notifies", "Outlook informs the guests when the organizer deletes a meeting. Confirm that the guests are notified.");
    await outlookCalendarAdapter.remove(request, reference, target.etag, meeting);
  }
  return { ok: true, eventId: target.id, scope: input.scope };
}
