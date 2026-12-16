import { z } from "zod";

// Older desktops parse dueDate with new Date(). A floating midnight keeps a
// calendar day on that day in every timezone; new desktops use dueDateDay.
export function taskDueDateWire(day: string | null, instant: Date | null): string | null {
  return day ? `${day}T00:00:00` : instant?.toISOString() ?? null;
}

// Accept the legacy representation when a client echoes a saved task back.
// Do not interpret arbitrary offsetless times as dates or server-local times.
export const TaskDueDateSchema = z.union([
  z.iso.date(),
  z.iso.datetime(),
  z.string().regex(/^\d{4}-\d{2}-\d{2}T00:00:00$/).transform(value => value.slice(0, 10)).pipe(z.iso.date()),
]);
