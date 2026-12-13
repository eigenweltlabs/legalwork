import {
  z,
  BackOfficeViewSchema,
  type BackOfficeField,
  type BackOfficeValue,
  type BackOfficeView,
} from "@legalwork/types/back-office";
import { LANGUAGES, t } from "@/i18n";
import { TASK_PRIORITIES, TASK_STATUSES, taskPriorityLabel, taskStatusLabel } from "../tasks/task-format";

/** What links to records by the link routes: a task or a deadline (a calendar entry), by its link fields. */
export type NativeKind = "task" | "deadline";
export const allRecordsTarget = "@directory";
/** The types a links field of any type offers: those it names (the link fields' targets), else any but tasks. */
export const linkTargetAllowed = (field: Pick<BackOfficeField, "options">, objectId: string) =>
  field.options.length ? field.options.includes(objectId) : objectId !== "tasks";
export function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

/** The record options of the Tasks screen's status and priority, by their ids there. */
const TASK_OPTIONS: Record<string, Record<string, string>> = {
  status: { open: "Open", in_progress: "In progress", done: "Done", cancelled: "Cancelled" },
  priority: { 0: "No priority", 1: "Urgent", 2: "High", 3: "Medium", 4: "Low" },
};
/**
 * The views saved on the former virtual Tasks table (`@tasks`, in this browser's storage) as
 * views of the `tasks` type: Due is `dueDate`, status and priority filters take the record's
 * options; filters on the assignee and the links, which named other things, go.
 */
export function formerTaskViews(stored: string | null): BackOfficeView[] {
  return formerViews(stored, "tasks", { due: "dueDate" }, {
    status: new Map(TASK_STATUSES.map(id => [taskStatusLabel(id), TASK_OPTIONS.status[id]])),
    priority: new Map(TASK_PRIORITIES.map(id => [taskPriorityLabel(id), TASK_OPTIONS.priority[id]])),
  });
}
/**
 * The views saved on the former virtual Deadlines table (`@deadlines`) as views of the
 * `calendarEntries` type: Due is its Date (`day`), the zone `timeZone`, the status filter
 * takes the record's options; filters on the assignee and the links go.
 */
export function formerDeadlineViews(stored: string | null): BackOfficeView[] {
  return formerViews(stored, "calendarEntries", { due: "day", zone: "timeZone" }, {
    status: new Map(([["Active", "calendar.active"], ["Completed", "calendar.completed"], ["Cancelled", "calendar.cancelled"]] as const)
      .flatMap(([id, key]) => LANGUAGES.map(language => [t(key, language), id] as const))),
  });
}
function formerViews(stored: string | null, objectId: string, renamed: Record<string, string>, labels: Record<string, Map<string, string>>): BackOfficeView[] {
  let json: unknown;
  try { json = JSON.parse(stored ?? "[]"); } catch { return []; }
  const parsed = z.array(BackOfficeViewSchema).safeParse(json);
  if (!parsed.success) return [];
  const field = (id: string) => Object.hasOwn(renamed, id) ? renamed[id] : id;
  const filtered = (id: string) => id !== "linked" && id !== "assignee";
  const option = (id: string, value: string) => labels[id]?.get(value) ?? value;
  const value = (id: string, raw: BackOfficeValue): BackOfficeValue =>
    typeof raw === "string" ? option(id, raw) : Array.isArray(raw) ? raw.map(item => typeof item === "string" ? option(id, item) : item).filter(item => typeof item === "string") : raw;
  return parsed.data.map(view => ({
    ...view,
    objectId,
    columns: view.columns.filter(id => id !== "linked").map(field),
    widths: Object.fromEntries(Object.entries(view.widths).filter(([id]) => id !== "linked").map(([id, width]) => [field(id), width])),
    filters: Object.fromEntries(Object.entries(view.filters).filter(([id]) => filtered(id)).map(([id, raw]) => [field(id), value(id, raw)])),
    filterCriteria: view.filterCriteria && { ...view.filterCriteria, conditions: view.filterCriteria.conditions.filter(condition => filtered(condition.fieldId))
      .map(condition => ({ ...condition, fieldId: field(condition.fieldId), values: condition.values.map(item => typeof item === "string" ? option(condition.fieldId, item) : item) })) },
    sortField: view.sortField === "linked" ? "name" : field(view.sortField),
    groupField: view.groupField === "linked" ? null : view.groupField && field(view.groupField),
    dateField: view.dateField && field(view.dateField),
  }));
}
