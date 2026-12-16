// The app-facing types, as KIT_TYPES in catalog.ts shows them to an app's author.
import type { KitDeadlineRule, KitIconName } from "./catalog";

export type Money = { amountMinor: number; currency: string };
export type Link = { label: string; url: string };
export type FileRef = { id: string; name: string; size: number; contentType: string };
export type Value = string | number | boolean | string[] | Money | Link[] | FileRef[] | null;

export type AppRecord = {
  id: string;
  objectId: string;
  values: Record<string, Value>;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  ownerId: string;
};

export type FieldType =
  | "text" | "email" | "number" | "currency" | "date" | "datetime" | "boolean"
  | "select" | "multiselect" | "textList" | "linkList" | "relation" | "file";
export type FieldDef = {
  id: string;
  label: string;
  type: FieldType;
  required: boolean;
  options: string[];
  target?: string;
  multiple: boolean;
};
export type ObjectDef = { id: string; label: string; plural: string; description: string; fields: FieldDef[] };

export type Option = string | { value: string; label: string; description?: string };

export type WhereRange = { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string };
export type WhereCondition = Value | { not: Value } | { in: Value[] } | { contains: string } | WhereRange | { empty: boolean };
export type Where = Record<string, WhereCondition>;

export type ListOptions = {
  where?: Where | ((record: AppRecord) => boolean);
  search?: string;
  sort?: string | ((a: AppRecord, b: AppRecord) => number);
  limit?: number;
  archived?: boolean;
};

export type AppContext = {
  app: { id: string; name: string; version: string };
  surface: "page" | "project";
  project: { id: string; name: string } | null;
  theme: "light" | "dark";
  locale: string;
  mode: "live" | "check";
};

export type TaskStatus = "open" | "in_progress" | "done" | "cancelled";
export type Task = {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: number;
  tags: string[];
  dueDate: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
};
export type TaskValues = {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: number;
  tags?: string[];
  dueDate?: string | null;
  assigneeUserId?: string | null;
  projectId?: string | null;
};
export type TaskListOptions = { projectId?: string; status?: TaskStatus | TaskStatus[] };

export type DeadlineInput = {
  rule: KitDeadlineRule;
  triggerDate: string;
  source: string;
  duration?: number;
  unit?: "days" | "weeks" | "months" | "years";
  direction?: "after" | "before";
  region?: string;
  municipality?: string;
  catholicMunicipality?: boolean;
  localCorpusChristi?: boolean;
  appliesFinalDayAdjustment?: boolean;
  pronouncementDate?: string;
  judgmentComplete?: boolean;
  supplementaryJudgment?: boolean;
  extensionGrantedDate?: string;
  extensionSource?: string;
  filing?: "electronic" | "court-office" | "service";
  cutoffTime?: string;
  triggerType?: "event" | "service";
  endIsEvent?: boolean;
  serviceMethod?: "electronic" | "personal" | "mail" | "clerk" | "consented-other";
  additionalHolidays?: string[];
  holidaySource?: string;
  court?: string;
  courtCalendarConfirmed?: boolean;
  stateHolidays?: string[];
  courtClosedDates?: string[];
  specialRuleOrOrder?: boolean;
  timeZone?: string;
};
export type DeadlineCalculation = {
  rule: string;
  deadlineDay: string;
  cutoff: string;
  timeZone: string;
  trace: string[];
  sources: string[];
  skill: string;
  version: string;
  input: Record<string, unknown>;
};
export type DeadlineRule = { rule: string; jurisdiction: string; timeZone: string | null; sources: string[] };

export type CalendarEntry = {
  id: string;
  itemId: string;
  kind: "event" | "deadline" | "journal" | "freebusy" | "task";
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
  timeZone: string;
  status: string;
  projectId: string | null;
  projectName: string;
  general: boolean;
  verified: boolean;
  recurring: boolean;
  revision: number | null;
  origin: "calculated" | "manual" | "imported" | "task";
  calculation: DeadlineCalculation | null;
};
export type CalendarRange = { from: string; to: string; scope?: "project" | "all"; projectId?: string };
export type CalendarEntryInput = {
  title: string;
  start: string;
  end?: string | null;
  kind?: "event" | "deadline";
  description?: string;
  timeZone?: string;
  reminders?: number[];
  projectId?: string | null;
};
export type CalendarDeadlineInput = { title: string; input: DeadlineInput; description?: string; reminders?: number[]; projectId?: string | null };
export type CalendarEntryValues = {
  title?: string;
  description?: string;
  start?: string;
  end?: string | null;
  timeZone?: string;
  reminders?: number[];
  status?: "active" | "completed" | "cancelled";
  reason?: string;
  input?: DeadlineInput;
};
export type Project = { id: string; name: string };
/** One of what the member filled in about a project: matter number, court, client and so on. */
export type ProjectField = {
  id: string;
  label: string;
  type: "text" | "number" | "date" | "select" | "record";
  value: string | number | null;
  records: { objectId: string; id: string; name: string }[];
  unavailable: number;
};
/** The project an app is open in, with what the member filled in about it. */
export type ProjectDetails = Project & { fields: ProjectField[] };

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";
export type IconName = KitIconName;

export type AppErrorCode = "scope" | "forbidden" | "not_found" | "conflict" | "invalid" | "dry_run" | "unavailable" | "secret_missing" | "bad_request" | "unknown";

export type WebMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
export type WebRequest = { method?: WebMethod; headers?: Record<string, string>; body?: string | null };
export type WebResponse = {
  status: number;
  statusText: string;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
  json<T = unknown>(): T;
};
