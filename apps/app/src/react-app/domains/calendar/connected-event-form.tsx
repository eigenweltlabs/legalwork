import { useEffect, useId, useState, type ReactNode } from "react";
import { Bell, CalendarDays, Loader2, MapPin, Repeat2, Sun, Trash2, Video } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConnectorCalendarEventFields, ConnectorCalendarEventScope } from "@legalwork/types/connectors";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/sonner";
import { ItemDescriptionInput, ItemDetailLabel, ItemTitleInput } from "@/react-app/design-system/item-detail";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { PropertyChip, type PropertyChipItem } from "../tasks/task-property-chip";
import type { CalendarMove } from "./calendar-event-move";
import { calendarClientScope } from "./calendar-cache";
import { calendarDisplayColor } from "./calendar-colors";
import { calendarDay, shiftDay } from "./calendar-format";
import type { CalendarDisplayOccurrence, ConnectedCalendar } from "./connected-calendars";
import { connectedEventError, meetingProvider, type useConnectedEventChanges } from "./connected-event-changes";

/** What a new entry carries over when the user switches between a LegalWork deadline and a provider event. */
export type CalendarEntrySeed = { title: string; description: string; day: string; startMinute?: number; endMinute?: number };
/** The entry's "Calendar" chip: LegalWork projects and writable connected calendars, in one list. */
export type CalendarDestinations = { items: PropertyChipItem[]; onPick: (value: string, seed: CalendarEntrySeed) => void };
type Changes = ReturnType<typeof useConnectedEventChanges>;
type Draft = { title: string; description: string; location: string; allDay: boolean; day: string; endDay: string; startTime: string; endTime: string; reminder: string };

const CHIP = "inline-flex h-8 min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-background px-2.5 text-xs font-medium shadow-xs";
const pad = (value: number) => String(value).padStart(2, "0");
const timeOf = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const timeAt = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;
const addDays = (day: string, days: number) => calendarDay(shiftDay(new Date(`${day}T12:00:00`), days));
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
export const calendarOptionValue = (calendar: ConnectedCalendar) => `calendar:${calendar.key}`;

/** Provider descriptions can be HTML (Google); they are edited as plain text. */
function plainText(value: string, html: boolean) {
  if (!html) return value;
  const document = new DOMParser().parseFromString(value.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h\d)>/gi, "$&\n"), "text/html");
  return (document.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

function reminderValue(item?: CalendarDisplayOccurrence) {
  const reminders = item?.connectedEvent?.reminders;
  if (!reminders || reminders.useDefault) return "default";
  const overrides = reminders.overrides ?? [];
  return overrides.length === 0 ? "none" : overrides.length === 1 ? String(overrides[0].minutes) : "custom";
}

function draftOf(item: CalendarDisplayOccurrence): Draft {
  const event = item.connectedEvent;
  const base = { title: item.title, description: event ? plainText(event.description, event.descriptionType?.toLowerCase() === "html") : "", location: event?.location ?? "", reminder: reminderValue(item) };
  if (item.allDay) {
    const day = item.start.slice(0, 10);
    return { ...base, allDay: true, day, endDay: item.end ? addDays(item.end.slice(0, 10), -1) : day, startTime: "09:00", endTime: "10:00" };
  }
  const start = new Date(item.start), end = item.end ? new Date(item.end) : new Date(start.getTime() + 3_600_000);
  return { ...base, allDay: false, day: calendarDay(start), endDay: calendarDay(end), startTime: timeOf(start), endTime: timeOf(end) };
}

function draftForNew(seed: CalendarEntrySeed): Draft {
  const startMinute = seed.startMinute ?? 9 * 60, endMinute = seed.endMinute ?? startMinute + 60;
  return { title: seed.title, description: seed.description, location: "", allDay: false, day: seed.day, endDay: endMinute >= 24 * 60 ? addDays(seed.day, 1) : seed.day,
    startTime: timeAt(startMinute), endTime: timeAt(endMinute % (24 * 60)), reminder: "default" };
}

function timesOf(draft: Draft, timeZone: string): Pick<ConnectorCalendarEventFields, "start" | "end" | "allDay" | "timeZone"> {
  if (draft.allDay) return { allDay: true, start: draft.day, end: addDays(draft.endDay, 1), timeZone };
  return { allDay: false, start: new Date(`${draft.day}T${draft.startTime}`).toISOString(), end: new Date(`${draft.endDay}T${draft.endTime}`).toISOString(), timeZone };
}

function remindersOf(value: string) { return value === "none" ? [] : [Number(value)]; }

/**
 * Adds or changes an event in a connected Google or Outlook calendar, with the
 * same title, description and property chips as tasks and deadlines.
 */
export function ConnectedEventForm(props: {
  client: LegalworkServerClient | null;
  changes: Changes;
  /** Writable calendars a new event can go to; an edited event stays in its calendar. */
  calendars: ConnectedCalendar[];
  calendar: ConnectedCalendar;
  item?: CalendarDisplayOccurrence;
  move?: CalendarMove;
  seed?: CalendarEntrySeed;
  destinations?: CalendarDestinations;
  onBusy?: (busy: boolean) => void;
  onDone: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const { item, changes } = props;
  const event = item?.connectedEvent;
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [calendar, setCalendar] = useState(props.calendar);
  const [original] = useState(() => item ? draftOf(item) : draftForNew(props.seed ?? { title: "", description: "", day: calendarDay(new Date()) }));
  const [draft, setDraft] = useState(() => props.move && item
    ? draftOf({ ...item, start: props.move.start, end: props.move.end }) : original);
  const [scope, setScope] = useState<ConnectorCalendarEventScope>("occurrence");
  const [notify, setNotify] = useState(false), [addMeeting, setAddMeeting] = useState(!item);
  const [saving, setSaving] = useState(false), [error, setError] = useState<string>();
  const ids = { title: useId(), description: useId(), location: useId(), notify: useId() };
  const onBusy = props.onBusy;
  useEffect(() => onBusy?.(saving), [onBusy, saving]);
  const cache = useQueryClient();
  const writeAccessKey = ["calendar", ...calendarClientScope(props.client), "connector-write-access", calendar.connectorId];
  const writeAccess = useQuery({ queryKey: writeAccessKey, enabled: Boolean(props.client),
    queryFn: () => props.client ? props.client.connectorSettings(calendar.connectorId) : null });
  const writesOff = writeAccess.data?.writeAccess === false && !writeAccess.data.readOnly;
  const serverReadOnly = writeAccess.data?.readOnly === true;
  const update = (patch: Partial<Draft>) => { setDraft(current => ({ ...current, ...patch })); setError(undefined); };
  const outlook = calendar.connectorId === "outlook-calendar";
  const guests = event?.isOrganizer ? event.attendees.length : 0;
  const recurring = Boolean(event?.seriesId);
  const times = timesOf(draft, (item && event?.timeZone) || viewerZone);
  const validTimes = Date.parse(times.end) > Date.parse(times.start);
  const timesChanged = JSON.stringify(timesOf(draft, viewerZone)) !== JSON.stringify(timesOf(original, viewerZone));
  const provider = meetingProvider(calendar);
  const showMeeting = provider && (!item || (provider === "googleMeet" && !event?.conference?.url));
  const includeMeeting = Boolean(showMeeting && addMeeting);
  const busy = saving;

  const reminderItems: PropertyChipItem[] = [
    { value: "default", label: t("calendar.reminder_calendar_default"), leading: <Bell className="size-3.5 text-muted-foreground" /> },
    { value: "none", label: t("calendar.reminder_none"), leading: <Bell className="size-3.5 text-muted-foreground" /> },
    ...[0, 10, 30, 60, 1440].map(minutes => ({ value: String(minutes), label: minutes === 0 ? t("calendar.reminder_at_start") : minutes === 60 ? t("calendar.reminder_hour") : minutes === 1440 ? t("calendar.reminder_day") : t("calendar.minutes_before", { count: minutes }), leading: <Bell className="size-3.5 text-muted-foreground" /> })),
  ];
  if (!reminderItems.some(option => option.value === original.reminder)) reminderItems.push({ value: original.reminder, label: original.reminder === "custom" ? t("calendar.reminder_custom") : t("calendar.minutes_before", { count: Number(original.reminder) }), leading: <Bell className="size-3.5 text-muted-foreground" /> });
  const calendarItems = props.destinations?.items ?? props.calendars.map(entry => calendarChipItem(entry));

  const changeDay = (day: string) => { if (day) update({ day, endDay: addDays(draft.endDay, daysBetween(draft.day, day)) }); };
  const changeStartTime = (time: string) => {
    if (!time) return;
    // Keep the duration, as calendar apps do when the start moves.
    const duration = minutesOf(draft.endTime) + daysBetween(draft.day, draft.endDay) * 1440 - minutesOf(draft.startTime);
    const end = minutesOf(time) + duration;
    update({ startTime: time, endTime: timeAt(end % 1440), endDay: addDays(draft.day, Math.floor(end / 1440)) });
  };
  const changeEndTime = (time: string) => { if (time) update({ endTime: time, endDay: minutesOf(time) <= minutesOf(draft.startTime) ? addDays(draft.day, 1) : draft.day }); };

  const save = async () => {
    if (busy || !draft.title.trim() || !validTimes) return;
    setSaving(true); setError(undefined);
    try {
      if (!item) {
        const fields: ConnectorCalendarEventFields = { title: draft.title.trim(), ...timesOf(draft, viewerZone),
          ...(draft.description ? { description: draft.description } : {}), ...(draft.location ? { location: draft.location } : {}),
          ...(draft.reminder === "default" ? {} : { reminders: remindersOf(draft.reminder) }) };
        await changes.create(calendar, fields, includeMeeting);
        toast.success(t("calendar.connected_created", { calendar: calendar.name || calendar.providerName }));
      } else {
        const patch: Partial<ConnectorCalendarEventFields> = {
          ...(draft.title.trim() !== original.title ? { title: draft.title.trim() } : {}),
          ...(draft.description !== original.description ? { description: draft.description } : {}),
          ...(draft.location !== original.location ? { location: draft.location } : {}),
          ...(timesChanged ? times : {}),
          ...(draft.reminder !== original.reminder && draft.reminder !== "default" && draft.reminder !== "custom" ? { reminders: remindersOf(draft.reminder) } : {}),
        };
        if (!Object.keys(patch).length && !includeMeeting) { props.onCancel(); return; }
        await changes.update(item, { scope, notify, googleMeet: includeMeeting, changes: patch });
        toast.success(t("calendar.connected_saved"));
      }
      props.onDone();
    } catch (cause) { setError(connectedEventError(cause)); } finally { setSaving(false); }
  };
  const allowChanges = async () => {
    if (!props.client) return;
    try {
      await props.client.setConnectorSettings(calendar.connectorId, true);
      await cache.invalidateQueries({ queryKey: writeAccessKey });
      setError(undefined);
    } catch (cause) { setError(connectedEventError(cause)); }
  };

  return <form className="flex max-h-[85dvh] min-h-0 flex-col" onSubmit={submit => { submit.preventDefault(); void save(); }}>
    <DialogHeader className="shrink-0 flex-row items-center justify-between border-b border-border/60 px-6 py-3.5 pe-14">
      <DialogTitle><ItemDetailLabel icon={<CalendarDays />}>{t(item ? "calendar.edit_event" : "calendar.new_event")}</ItemDetailLabel></DialogTitle>
      <DialogDescription className="sr-only">{t("calendar.connected_event_hint", { provider: calendar.providerName })}</DialogDescription>
    </DialogHeader>
    <fieldset disabled={busy} className="min-h-0 min-w-0 space-y-5 overflow-y-auto px-5 py-6 sm:px-8">
      <div className="space-y-4">
        <ItemTitleInput id={ids.title} aria-label={t("calendar.event_title")} autoFocus required maxLength={500} placeholder={t("calendar.event_title_placeholder")} value={draft.title} onChange={change => update({ title: change.target.value })} />
        <ItemDescriptionInput id={ids.description} aria-label={t("calendar.event_description")} rows={2} maxLength={20000} placeholder={t("calendar.event_description_placeholder")} value={draft.description} onChange={change => update({ description: change.target.value })} />
      </div>
      <div className="flex flex-wrap items-center gap-2 [&>[data-slot=select-trigger]]:max-w-72">
        {item ? <span className={cn(CHIP, "text-muted-foreground")} title={calendar.providerName}><CalendarDot calendar={calendar} /><span className="truncate text-foreground">{calendar.name || calendar.providerName}</span></span>
          : <PropertyChip label={t("calendar.destination")} value={calendarOptionValue(calendar)} disabled={busy} items={calendarItems} onChange={value => {
            const next = props.calendars.find(entry => calendarOptionValue(entry) === value);
            if (next) { setCalendar(next); setError(undefined); }
            props.destinations?.onPick(value, { title: draft.title, description: draft.description, day: draft.day, startMinute: minutesOf(draft.startTime), endMinute: minutesOf(draft.startTime) + Math.max(15, minutesOf(draft.endTime) - minutesOf(draft.startTime)) });
          }} />}
        <span className={CHIP}>
          <CalendarDays aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input type="date" aria-label={t("calendar.start_date")} required value={draft.day} disabled={busy} className="h-8 min-w-0 bg-transparent outline-none" onChange={change => changeDay(change.target.value)} />
          {draft.allDay && <><span aria-hidden className="text-muted-foreground">–</span>
            <input type="date" aria-label={t("calendar.end_date")} required min={draft.day} value={draft.endDay} disabled={busy} className="h-8 min-w-0 bg-transparent outline-none" onChange={change => { if (change.target.value) update({ endDay: change.target.value }); }} /></>}
        </span>
        {!draft.allDay && <span className={cn(CHIP, !validTimes && "border-destructive/60 text-destructive")}>
          <input type="time" aria-label={t("calendar.start_time")} required value={draft.startTime} disabled={busy} className="h-8 min-w-0 bg-transparent outline-none" onChange={change => changeStartTime(change.target.value)} />
          <span aria-hidden className="text-muted-foreground">–</span>
          <input type="time" aria-label={t("calendar.end_time")} required value={draft.endTime} disabled={busy} className="h-8 min-w-0 bg-transparent outline-none" onChange={change => changeEndTime(change.target.value)} />
          {draft.endDay !== draft.day && <span className="text-muted-foreground">{t("calendar.later_day", { count: daysBetween(draft.day, draft.endDay) })}</span>}
        </span>}
        <ToggleChip pressed={draft.allDay} disabled={busy} icon={<Sun />} onClick={() => update({ allDay: !draft.allDay, endDay: draft.allDay ? draft.day : draft.endDay })}>{t("calendar.all_day")}</ToggleChip>
        <PropertyChip label={t("calendar.reminder")} value={draft.reminder} disabled={busy} items={reminderItems} onChange={reminder => update({ reminder })} />
        {showMeeting && <ToggleChip pressed={addMeeting} disabled={busy} icon={<Video />} onClick={() => setAddMeeting(value => !value)}>{t(provider === "teams" ? "calendar.teams" : "calendar.google_meet")}</ToggleChip>}
        {recurring && <PropertyChip label={t("calendar.applies_to")} value={scope} disabled={busy} onChange={value => { if (value === "occurrence" || value === "series") setScope(value); }}
          items={[{ value: "occurrence", label: t("calendar.scope_occurrence"), leading: <Repeat2 className="size-3.5 text-muted-foreground" /> }, { value: "series", label: t("calendar.scope_series"), leading: <Repeat2 className="size-3.5 text-muted-foreground" /> }]} />}
      </div>
      <div className="flex items-center gap-3 border-t border-border/60 pt-4">
        <MapPin aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <Label htmlFor={ids.location} className="sr-only">{t("calendar.event_location")}</Label>
        <Input id={ids.location} maxLength={1000} placeholder={t("calendar.location_placeholder")} value={draft.location} onChange={change => update({ location: change.target.value })}
          className="h-8 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0" />
      </div>
      {guests > 0 && (outlook
        ? <p className="text-xs leading-5 text-muted-foreground">{t("calendar.outlook_sends_updates", { count: guests })}</p>
        : <div className="flex items-center gap-2"><Checkbox id={ids.notify} checked={notify} onCheckedChange={setNotify} /><Label htmlFor={ids.notify} className="text-xs font-normal">{t("calendar.notify_guests", { count: guests })}</Label></div>)}
      {(writesOff || serverReadOnly) && <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/30 px-4 py-3 text-xs leading-5">
        <span>{t(serverReadOnly ? "calendar.connected_server_read_only" : "calendar.connected_writes_off", { provider: calendar.providerName })}</span>
        {writesOff && <Button type="button" size="sm" variant="outline" onClick={() => void allowChanges()}>{t("calendar.allow_changes")}</Button>}
      </div>}
      {error && <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-xs leading-5 text-destructive">{error}</p>}
    </fieldset>
    <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end border-border/60 bg-background px-6 py-3.5">
      {props.onDelete && <Button type="button" variant="ghost" className="sm:mr-auto" disabled={busy} onClick={props.onDelete}><Trash2 />{t(event?.isOrganizer === false ? "calendar.remove_from_calendar" : "calendar.delete_event")}</Button>}
      <Button type="button" variant="ghost" disabled={busy} onClick={props.onCancel}>{t("common.cancel")}</Button>
      <Button type="submit" disabled={busy || !draft.title.trim() || !validTimes || writesOff || serverReadOnly} aria-busy={saving}>{saving && <Loader2 className="animate-spin" />}{t(item ? "calendar.save" : "calendar.create")}</Button>
    </DialogFooter>
  </form>;
}

export function CalendarDot({ calendar }: { calendar: ConnectedCalendar }) {
  const color = calendarDisplayColor(calendar.key, calendar.color);
  // A provider color is the dot's own background, so a highlighted menu row cannot recolor it.
  return <span aria-hidden style={color.style && { ...color.style, backgroundColor: "var(--calendar-color)" }} className={cn("size-2 shrink-0 rounded-full ring-1 ring-inset ring-border/50", !color.style && cn("bg-current", color.marker))} />;
}

export function calendarChipItem(calendar: ConnectedCalendar): PropertyChipItem {
  return { value: calendarOptionValue(calendar), label: calendar.name || calendar.providerName, detail: calendar.providerName, leading: <CalendarDot calendar={calendar} /> };
}

function ToggleChip({ pressed, disabled, icon, onClick, children }: { pressed: boolean; disabled: boolean; icon: ReactNode; onClick: () => void; children: ReactNode }) {
  return <Button type="button" variant="outline" size="sm" aria-pressed={pressed} disabled={disabled} onClick={onClick}
    className={cn("h-8 gap-2 rounded-lg border-border/70 px-2.5 text-xs font-medium shadow-xs [&_svg]:size-3.5 [&_svg]:text-muted-foreground",
      pressed && "border-primary/30 bg-primary/10 text-primary hover:bg-primary/15 [&_svg]:text-primary")}>{icon}{children}</Button>;
}
