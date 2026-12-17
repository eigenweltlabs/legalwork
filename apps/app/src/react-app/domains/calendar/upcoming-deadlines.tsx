import { useState } from "react";
import { CalendarClock, ChevronRight } from "lucide-react";
import type { CalendarItem } from "@legalwork/types/calendar";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { calendarDay, calendarError, formatCalendarDay, isActive, occurrenceDay, occurrenceTime, shiftDay } from "./calendar-format";
import { useCalendarOccurrences, useCalendarRefresh } from "./calendar-queries";
import { DeadlineDialog } from "./deadline-dialog";

export function NextProjectDeadline(props: { client: LegalworkServerClient; workspaceId: string; projectId: string; projectName: string }) {
  const refresh = useCalendarRefresh();
  const today = new Date(), from = calendarDay(today);
  const query = useCalendarOccurrences(props, from, calendarDay(shiftDay(today, 90)));
  const [editing, setEditing] = useState<CalendarItem | null>(null);
  const [opening, setOpening] = useState(false);
  const next = query.data?.occurrences.find(item => item.kind === "deadline" && isActive(item) && occurrenceDay(item) >= from);
  if (query.isError) return <div role="alert" className="flex items-center justify-between gap-2 px-4 pt-2 text-xs text-destructive">
    {calendarError(query.error)}<Button size="sm" variant="ghost" onClick={refresh}>{t("workspace_files.try_again")}</Button>
  </div>;
  if (!next) return null;
  const day = occurrenceDay(next);
  const open = async () => {
    setOpening(true);
    try { setEditing((await props.client.calendarItem(props.workspaceId, next.itemId)).item); }
    catch (error) { toast.error(calendarError(error)); } finally { setOpening(false); }
  };
  return <>
    <button type="button" className="lw-home-project-bar lw-project-deadline" disabled={opening} onClick={() => void open()}>
      <CalendarClock className="size-4 shrink-0 text-orange-11" />
      <span>{t("projects.next_deadline")}</span>
      <strong className="min-w-0 flex-1 truncate text-left font-medium text-foreground" title={next.title}>{next.title}</strong>
      <time dateTime={next.start} className={day === from ? "text-orange-11" : undefined}>
        {day === from ? t("calendar.today") : formatCalendarDay(day)}{!next.allDay && ", " + occurrenceTime(next)}
      </time>
      <ChevronRight className="size-3.5 shrink-0" />
    </button>
    {editing && <DeadlineDialog client={props.client} workspaceId={props.workspaceId} projectId={props.projectId}
      projectName={props.projectName} item={editing} day={day} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(); }} />}
  </>;
}
