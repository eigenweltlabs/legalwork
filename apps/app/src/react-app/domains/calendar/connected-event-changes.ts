import { useMemo } from "react";
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { connectorCalendarEventSchema, type ConnectorCalendarEvent, type ConnectorCalendarEventFields, type ConnectorCalendarEventScope } from "@legalwork/types/connectors";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { calendarClientScope } from "./calendar-cache";
import { calendarError, occursInRange } from "./calendar-format";
import { connectedOccurrence, type CalendarDisplayOccurrence, type ConnectedCalendar } from "./connected-calendars";

type Pages = CalendarDisplayOccurrence[] | undefined;
export type ConnectedEventUpdate = { scope: ConnectorCalendarEventScope; notify: boolean; googleMeet: boolean; changes: Partial<ConnectorCalendarEventFields> };

/** Whether this calendar's events can be added, changed and deleted here. */
export const calendarWritable = (calendar: ConnectedCalendar) => calendar.canWrite === true;

export function meetingProvider(calendar: ConnectedCalendar) {
  if (calendar.connectorId === "google-calendar" && calendar.canAddMeet) return "googleMeet";
  if (calendar.connectorId === "outlook-calendar" && calendar.canAddTeams) return "teams";
  return undefined;
}

const messages: Record<string, () => string> = {
  connector_calendar_changed: () => t("calendar.connected_changed"),
  connector_calendar_read_only: () => t("calendar.connected_read_only"),
  connector_calendar_organizer_only: () => t("calendar.connected_organizer_only"),
  connector_calendar_series_mode: () => t("calendar.connected_series_mode"),
  connector_calendar_reminders: () => t("calendar.connected_one_reminder"),
  connector_calendar_cancel_notifies: () => t("calendar.connected_cancel_notifies"),
  connector_writes_disabled: () => t("calendar.connected_writes_disabled"),
  connector_permission_required: () => t("calendar.connected_permission"),
  connector_reconnect_required: () => t("calendar.connected_reconnect"),
  connector_teams_unavailable: () => t("calendar.connected_teams_unavailable"),
  connector_meet_unavailable: () => t("calendar.connected_meet_unavailable"),
  read_only: () => t("calendar.connected_server_read_only"),
};
export function connectedEventError(error: unknown) {
  const message = error instanceof LegalworkServerError ? messages[error.code] : undefined;
  return message ? message() : calendarError(error);
}

/**
 * Adds, changes and deletes events in Google or Outlook from the Calendar page. The
 * visible weeks change at once and are then read again from the provider, so a
 * recurring series or a provider-side adjustment never leaves a stale entry behind.
 */
export function useConnectedEventChanges(client: LegalworkServerClient | null) {
  const cache = useQueryClient();
  return useMemo(() => connectedEventChanges(cache, client), [cache, client]);
}

export function connectedEventChanges(cache: QueryClient, client: Pick<LegalworkServerClient, "baseUrl" | "token" | "createConnectedCalendarEvent" | "updateConnectedCalendarEvent" | "deleteConnectedCalendarEvent"> | null) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const prefix = (calendar: ConnectedCalendar): QueryKey => ["calendar", ...calendarClientScope(client), "connected-events", calendar.key];
  const pages = (calendar: ConnectedCalendar) => cache.getQueriesData<CalendarDisplayOccurrence[]>({ queryKey: prefix(calendar) });
  const reread = (calendar: ConnectedCalendar) => cache.invalidateQueries({ queryKey: prefix(calendar) });
  const place = (calendar: ConnectedCalendar, response: unknown) => {
    // Outlook can omit recurrence and attachments. Use the same defaults as
    // list_events. A partial write response must not invite a second POST.
    const parsed = connectorCalendarEventSchema.safeParse(response);
    if (!parsed.success) return;
    const entry = connectedOccurrence(calendar, parsed.data, timeZone);
    for (const [key, data] of pages(calendar)) {
      // Keys end with the page's [from, to, timeZone].
      const from = key.at(-3), to = key.at(-2);
      if (!data || typeof from !== "string" || typeof to !== "string") continue;
      const others = data.filter(item => item.id !== entry?.id);
      cache.setQueryData<CalendarDisplayOccurrence[]>(key, entry && occursInRange(entry, from, to) ? [...others, entry].sort((a, b) => a.start.localeCompare(b.start)) : others);
    }
  };
  const required = () => {
    if (!client) throw new Error(t("calendar.connected_unavailable_short"));
    return client;
  };
  return {
    async create(calendar: ConnectedCalendar, fields: ConnectorCalendarEventFields, addMeeting: boolean) {
      const provider = addMeeting && meetingProvider(calendar);
      const event = await required().createConnectedCalendarEvent(calendar.connectorId, { ...fields, connectionId: calendar.connectionId, calendarId: calendar.id, ...(provider ? { [provider]: true } : {}) });
      place(calendar, event);
      void reread(calendar);
      return event;
    },
    async update(item: CalendarDisplayOccurrence, update: ConnectedEventUpdate) {
      const event = item.connectedEvent;
      if (!event?.etag) throw new LegalworkServerError(409, "connector_calendar_changed", t("calendar.connected_changed"));
      const saved = await required().updateConnectedCalendarEvent(event.calendar.connectorId, {
        connectionId: event.calendar.connectionId, calendarId: event.calendar.id, eventId: event.id, etag: event.etag, ...update,
      });
      if (update.scope === "occurrence") place(event.calendar, saved);
      void reread(event.calendar);
      return saved;
    },
    async remove(item: CalendarDisplayOccurrence, scope: ConnectorCalendarEventScope, notify: boolean) {
      const event = item.connectedEvent;
      if (!event?.etag) throw new LegalworkServerError(409, "connector_calendar_changed", t("calendar.connected_changed"));
      const before = pages(event.calendar);
      const gone = (entry: CalendarDisplayOccurrence) => entry.id === item.id ||
        (scope === "series" && Boolean(event.seriesId) && entry.connectedEvent?.seriesId === event.seriesId);
      for (const [key, data] of before) if (data) cache.setQueryData<Pages>(key, data.filter(entry => !gone(entry)));
      try {
        await required().deleteConnectedCalendarEvent(event.calendar.connectorId, { connectionId: event.calendar.connectionId, calendarId: event.calendar.id, eventId: event.id, etag: event.etag, scope, notify });
      } catch (error) {
        for (const [key, data] of before) cache.setQueryData<Pages>(key, data);
        throw error;
      } finally { void reread(event.calendar); }
    },
  };
}
