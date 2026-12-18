/**
 * Asking a project's Calendar to open one entry (Back Office's **Open in calendar**), as
 * tasks-pane-request.ts asks Tasks for a task: the ask is kept briefly, for the Calendar
 * that mounts after the navigation, and announced to one already open.
 */
export const CALENDAR_ITEM_OPEN_EVENT = "legalwork:calendar-item-open";

export type CalendarItemOpenDetail = { workspaceId: string; itemId: string };

/** How long an ask waits for its project's Calendar to take it. */
const PENDING_MS = 10_000;

let pending: (CalendarItemOpenDetail & { at: number }) | null = null;

export function requestCalendarItem(workspaceId: string, itemId: string): void {
  pending = { workspaceId, itemId, at: Date.now() };
  window.dispatchEvent(new CustomEvent<CalendarItemOpenDetail>(CALENDAR_ITEM_OPEN_EVENT, { detail: { workspaceId, itemId } }));
}

/** The entry this project's Calendar was asked to open, if the ask is recent; taken once. */
export function takeCalendarItemRequest(workspaceId: string, now: number = Date.now()): string | null {
  if (!pending || pending.workspaceId !== workspaceId) return null;
  const request = pending;
  pending = null;
  return now - request.at <= PENDING_MS ? request.itemId : null;
}
