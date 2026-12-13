import {
  z,
  BackOfficeStoredRecordSchema,
  BackOfficeViewSchema,
  type BackOfficeField,
  type BackOfficeObject,
  type BackOfficeValue,
  type BackOfficeView,
} from "@legalwork/types/back-office";
import { t } from "@/i18n";
import { TASK_PRIORITIES, TASK_STATUSES, taskPriorityLabel, taskStatusLabel } from "../tasks/task-format";

/** What links to records by the link routes: a task (its link fields) or a deadline (the link table). */
export type NativeKind = "task" | "deadline";
/** The virtual Deadlines table (tasks are the `tasks` records). */
export const nativeKind = (id: string): "deadline" | undefined => id === "@deadlines" ? "deadline" : undefined;
export const allRecordsTarget = "@directory";
/** The types a links field of any type offers: those it names (a task's link fields' targets), else any but tasks (a deadline's). */
export const linkTargetAllowed = (field: Pick<BackOfficeField, "options">, objectId: string) =>
  field.options.length ? field.options.includes(objectId) : objectId !== "tasks";
export const nativeResponse = z.object({
  records: z.array(
    z.object({
      sourceId: z.string(),
      workspaceId: z.string(),
      calculated: z.boolean(),
      record: BackOfficeStoredRecordSchema.extend({
        id: z.string(),
        objectId: z.string(),
        ownerId: z.string(),
        values: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])),
      }),
    }),
  ),
  members: z.array(z.object({ id: z.string(), label: z.string() })),
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  workspaceId: z.string().nullable(),
});
export type NativeRow = z.infer<typeof nativeResponse>["records"][number];
export function choices() {
  return {
    status: [
      ["active", t("calendar.active")],
      ["completed", t("calendar.completed")],
      ["cancelled", t("calendar.cancelled")],
    ],
  };
}
export function nativeModel(): BackOfficeObject {
  const options = choices();
  const field = (
    id: string,
    label: string,
    type: BackOfficeField["type"],
    props: Partial<BackOfficeField> = {},
  ): BackOfficeField => ({
    id,
    label,
    type,
    protected: true,
    visibility: "normal",
    required: false,
    multiple: false,
    options: [],
    ...props,
  });
  return {
    id: "@deadlines",
    label: t("calendar.deadline"),
    plural: t("native.deadlines"),
    icon: "deadline",
    protected: true,
    archived: false,
    description: "",
    fields: [
      field("name", t("native.title"), "text", { required: true }),
      field("status", t("calendar.status"), "select", {
        options: options.status.map((pair) => pair[1]),
        required: true,
      }),
      field("due", t("native.due"), "datetime", { required: true }),
      field("assignee", t("tasks.column_assignee"), "relation", { target: "@member" }),
      field("linked", t("native.linked"), "relation", { target: allRecordsTarget, multiple: true }),
      field("zone", t("calendar.timezone"), "text", { required: true }),
      field("reminders", t("native.reminders"), "multiselect"),
      field("description", t("native.description"), "text"),
    ],
  };
}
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
  let json: unknown;
  try { json = JSON.parse(stored ?? "[]"); } catch { return []; }
  const parsed = z.array(BackOfficeViewSchema).safeParse(json);
  if (!parsed.success) return [];
  const labels: Record<string, Map<string, string>> = {
    status: new Map(TASK_STATUSES.map(id => [taskStatusLabel(id), TASK_OPTIONS.status[id]])),
    priority: new Map(TASK_PRIORITIES.map(id => [taskPriorityLabel(id), TASK_OPTIONS.priority[id]])),
  };
  const field = (id: string) => id === "due" ? "dueDate" : id;
  const filtered = (id: string) => id !== "linked" && id !== "assignee";
  const option = (id: string, value: string) => labels[id]?.get(value) ?? value;
  const value = (id: string, raw: BackOfficeValue): BackOfficeValue =>
    typeof raw === "string" ? option(id, raw) : Array.isArray(raw) ? raw.map(item => typeof item === "string" ? option(id, item) : item).filter(item => typeof item === "string") : raw;
  return parsed.data.map(view => ({
    ...view,
    objectId: "tasks",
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
