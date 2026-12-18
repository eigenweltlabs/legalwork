import { useState, type ReactNode } from "react";
import { CalendarClock } from "lucide-react";
import type { CalendarItem } from "@legalwork/types/calendar";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { calendarDay, calendarError, formatCalendarDay, isActive, occurrenceDay, occurrenceTime, shiftDay } from "./calendar-format";
import { useCalendarOccurrences, useCalendarRefresh } from "./calendar-queries";
import { DeadlineDialog } from "./deadline-dialog";
import { DetailsRow, useDetailsPage } from "../workspace/details-row";

/** The project's next deadline in the coming 90 days, as a row of its details sidebar; `empty` without one. */
export function NextProjectDeadline(props: { client: LegalworkServerClient; workspaceId: string; projectId: string; projectName: string; empty?: ReactNode }) {
  const refresh = useCalendarRefresh();
  const today = new Date(), from = calendarDay(today);
  const query = useCalendarOccurrences(props, from, calendarDay(shiftDay(today, 90)));
  const [editing, setEditing] = useState<CalendarItem | null>(null);
  const [opening, setOpening] = useState(false);
  const openPage = useDetailsPage();
  const next = query.data?.occurrences.find(item => item.kind === "deadline" && isActive(item) && occurrenceDay(item) >= from);
  if (query.isError) return <div role="alert" className="flex items-center justify-between gap-2 px-2 text-xs text-destructive">
    {calendarError(query.error)}<Button size="sm" variant="ghost" onClick={refresh}>{t("workspace_files.try_again")}</Button>
  </div>;
  if (!next) return query.isPending ? null : props.empty ?? null;
  const day = occurrenceDay(next);
  const open = async () => {
    setOpening(true);
    try {
      const { item } = await props.client.calendarItem(props.workspaceId, next.itemId);
      // In the details sidebar the deadline is a page of it.
      if (openPage) openPage(<DeadlineDialog client={props.client} workspaceId={props.workspaceId} projectId={props.projectId}
        projectName={props.projectName} item={item} day={day} onClose={() => openPage(null)} onSaved={() => { openPage(null); refresh(); }} />);
      else setEditing(item);
    }
    catch (error) { toast.error(calendarError(error)); } finally { setOpening(false); }
  };
  return <>
    <DetailsRow className="lw-project-deadline" icon={<CalendarClock />} label={next.title} title={next.title}
      detail={<time dateTime={next.start} className={cn(day === from && "text-orange-11")}>
        {day === from ? t("calendar.today") : formatCalendarDay(day)}{!next.allDay && ", " + occurrenceTime(next)}
      </time>}
      disabled={opening} onClick={() => void open()} />
    {editing && <DeadlineDialog client={props.client} workspaceId={props.workspaceId} projectId={props.projectId}
      projectName={props.projectName} item={editing} day={day} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(); }} />}
  </>;
}
