import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { calendarDay, occurrenceTimeRange, shiftDay } from "./calendar-format";
import { calendarDaySegments } from "./calendar-layout";
import type { CalendarDisplayOccurrence } from "./connected-calendars";

export type CalendarMove = { item: CalendarDisplayOccurrence; start: string; end: string };

export function canMoveEvent(item: CalendarDisplayOccurrence) {
  const event = item.connectedEvent;
  return Boolean(event?.calendar.canWrite && event.canEdit && event.etag && item.status !== "cancelled" &&
    item.end && Date.parse(item.end) > Date.parse(item.start));
}

/** The grab can be on any day of a multi-day event. Shift the start by local
 * calendar days, then preserve elapsed time, including on DST weekends. */
export function moveCalendarEvent(item: CalendarDisplayOccurrence, from: string, to: string, minutes: number): CalendarMove | undefined {
  if (!item.end || !canMoveEvent(item)) return;
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  const delta = item.allDay ? 0 : Math.round(minutes / 15) * 15;
  if (!days && !delta) return;
  if (item.allDay) {
    const shift = (day: string) => calendarDay(shiftDay(new Date(day + "T12:00:00"), days));
    return { item, start: shift(item.start), end: shift(item.end) };
  }
  const start = new Date(item.start);
  const duration = Date.parse(item.end) - start.getTime();
  const clock = start.getHours() * 60 + start.getMinutes() + delta;
  start.setFullYear(start.getFullYear(), start.getMonth(), start.getDate() + days);
  start.setHours(0, clock);
  // A spring-forward gap has no corresponding local time.
  if (start.getHours() * 60 + start.getMinutes() !== (clock % 1440 + 1440) % 1440 || start.getTime() === Date.parse(item.start)) return;
  return { item, start: start.toISOString(), end: new Date(start.getTime() + duration).toISOString() };
}

type Drag = {
  item: CalendarDisplayOccurrence; source: HTMLElement; from: string; pointer: number;
  x: number; y: number; anchor: number; moved: boolean;
};
type Preview = { move: CalendarMove; day: string; timed: boolean };

function minuteAt(column: HTMLElement, y: number) {
  const bounds = column.getBoundingClientRect();
  return (y - bounds.top) * 1440 / bounds.height;
}

function destination(drag: Drag, x: number, y: number): Preview | undefined {
  const target = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-move-day]");
  const day = target?.dataset.moveDay;
  if (!target || !day || !drag.source.isConnected || target.parentElement !== drag.source.parentElement) return;
  const timed = target.hasAttribute("data-calendar-column");
  const delta = timed ? minuteAt(target, y) - drag.anchor : 0;
  const move = moveCalendarEvent(drag.item, drag.from, day, delta);
  if (!move) return;
  if (timed && !calendarDaySegments([{ ...move.item, start: move.start, end: move.end }], day).length) return;
  return { move, day, timed };
}

export function useCalendarEventMove(items: CalendarDisplayOccurrence[], onMove?: (move: CalendarMove) => void) {
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<Preview>();
  const cancel = () => {
    drag.current = null;
    setPreview(undefined);
  };
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && drag.current) cancel(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
    };
  }, []);
  const handlers = {
    onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      suppressClick.current = false;
      const button = event.target.closest<HTMLElement>("[data-calendar-movable]");
      const source = button?.closest<HTMLElement>("[data-move-day]");
      const from = source?.dataset.moveDay;
      if (!button || !source || !from) return;
      const item = items.find(entry => entry.id === button.dataset.calendarEntry);
      if (!item || !canMoveEvent(item)) return;
      drag.current = { item, source, from, pointer: event.pointerId, x: event.clientX, y: event.clientY, anchor: minuteAt(source, event.clientY), moved: false };
      button.setPointerCapture(event.pointerId);
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      if (!active.moved && Math.hypot(event.clientX - active.x, event.clientY - active.y) < 5) return;
      active.moved = true;
      suppressClick.current = true;
      const next = destination(active, event.clientX, event.clientY);
      setPreview(last => last?.move.start === next?.move.start && last?.day === next?.day ? last : next);
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      const drop = active.moved && destination(active, event.clientX, event.clientY);
      cancel();
      if (drop) onMove?.(drop.move);
    },
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onClickCapture(event: MouseEvent<HTMLDivElement>) {
      if (suppressClick.current && event.detail) {
        event.preventDefault();
        event.stopPropagation();
        suppressClick.current = false;
      }
    },
  };
  return { handlers: onMove ? handlers : undefined, preview };
}

export function EventMovePreview({ preview, day, timed = false }: { preview?: Preview; day: string; timed?: boolean }) {
  if (!preview || preview.day !== day || preview.timed !== timed) return null;
  const { item, start, end } = preview.move;
  const moved = { ...item, start, end };
  const segment = timed ? calendarDaySegments([moved], day)[0] : undefined;
  const style = segment ? { top: segment.displayStart / 14.4 + "%", height: (segment.displayEnd - segment.displayStart) / 14.4 + "%" } : { top: 3 };
  return <div data-calendar-move-preview aria-hidden className="pointer-events-none absolute inset-x-0.5 z-10 min-h-5 overflow-hidden rounded-md border border-primary bg-background px-1.5 py-0.5 text-[11px] font-medium text-foreground shadow-md" style={style}>
    {!item.allDay && <div className="whitespace-nowrap text-[10px] leading-3 tabular-nums">{occurrenceTimeRange(moved)}</div>}
    <div className="truncate">{item.title}</div>
  </div>;
}
