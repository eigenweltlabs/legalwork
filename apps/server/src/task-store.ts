import { matchesSearch, searchExcerpt, type ContentSearchResult } from "./search-schema.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { taskLinkValues } from "./back-office/task-links.js";
import { forgetErasedItem } from "./project-item-erase.js";
import { BACK_OFFICE_ERASED, BACK_OFFICE_TASK_SCREEN_FIELDS, backOfficeContentSharing, BACK_OFFICE_BUILT_IN_SINCE, BackOfficeModelSchema, backOfficeModelBlock, backOfficeRoleAllows, builtInBackOfficeObject, BackOfficeRecordSchema, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSharing, type BackOfficeValue } from "./back-office/schema.js";
import { backOfficePrincipalKey } from "./back-office/principal.js";
import { BackOfficeStore, backOfficeStoreAt } from "./back-office/store.js";
import { timeMemberContactId, timeMemberUserId } from "./back-office/time-member-identity.js";
import { timeMemberContact } from "./back-office/time-members.js";
import { z } from "zod";

import { readEigenweltConnection, type EigenweltConnection } from "./eigenwelt-connection-store.js";
import { ApiError } from "./errors.js";
import { readProjectDetails } from "./project-store.js";
import { PROJECT_SYNC_SCHEMA } from "./project-sync-store.js";
import { runtimeDbPath, type Row, type SqliteHandle, type SqlValue } from "./runtime-db.js";
import { mergeText } from "./text-merge.js";
import type { ServerConfig } from "./types.js";
import { ensureDir } from "./utils.js";

/**
 * The task store: the tasks as this computer holds them, as `tasks` records of
 * the Back Office store (back-office/store.ts), in the task directory: this
 * computer's own (`local`), or the firm's copy when the firm keeps tasks
 * (task-records.ts decides which, and syncs them with the records).
 *
 * A task is usable without any connection: created, edited, annotated,
 * attached to, archived ("deleted") and restored here. This store is what the
 * Tasks pane, the agent's task tools and the apps bridge read and write. What
 * belongs to this computer only stays in side tables keyed by the task's id:
 * the sessions it is tied to, its notes and attachments (with the files beside
 * the database), its notifications, text conflicts, and the firm's members.
 * Nothing here talks to the network: in the firm's directory a record change
 * waits in the record queue, a note or attachment in the parts queue.
 */

export type TaskStatus = "open" | "in_progress" | "done" | "cancelled";
export type TaskPriority = 0 | 1 | 2 | 3 | 4;
export type TaskOrigin = "desktop" | "intake";
export type TaskNoteSource = "member" | "agent";
export type TaskSort = "created" | "updated" | "due" | "priority";
export type TaskOrder = "asc" | "desc";

export type TaskAttachment = {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  /** Whether the bytes are on this machine. False for an attachment of the firm
   *  that has not been opened yet — it is fetched on first use. */
  cached: boolean;
};

/** One entry of a task's history. Written by a member, or by an agent for them. */
export type TaskNote = {
  id: string;
  body: string;
  source: TaskNoteSource;
  authorUserId: string | null;
  authorName: string | null;
  authorEmail: string | null;
  createdAt: string;
};

export type TaskSyncInfo = {
  /** The firm whose directory holds this task; null = this computer's own. */
  orgId: string | null;
  /** When this computer and the firm last agreed, ISO; null = never, or changes are waiting. */
  syncedAt: string | null;
  /** Changes that have not reached the firm yet. */
  pending: boolean;
  /** Why the last upload of this task's changes failed, if it did. */
  error: string | null;
};

export type Task = {
  /** The project on this computer the task belongs to (its workspace id). */
  projectId?: string | null;
  id: string;
  origin: TaskOrigin;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  tags: string[];
  /** ISO timestamp; a date-only due date is stored as local midnight. */
  dueDate: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  createdByUserId: string | null;
  // Intake-only, written by the firm. Null on a desktop task.
  endpointId: string | null;
  endpointName: string | null;
  submissionId: string | null;
  assignmentNote: string | null;
  workflowHubItemId: string | null;
  workflowVersion: number | null;
  cloudRunId: string | null;
  lastLocalRunAt: string | null;
  attachments: TaskAttachment[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  sync: TaskSyncInfo;
  /**
   * The sessions on this machine the task is tied to, newest first: the agent
   * session that filed it, and every workflow run or session started from it.
   * Local to this machine: session content never reaches the firm, so
   * neither does which session touched a task.
   */
  sessions: TaskSessionLink[];
  /** The agent session that filed this task, when an agent did. */
  createdSession: TaskSessionLink | null;
};

/** How a task and a session are tied together. */
export type TaskSessionKind = "created" | "workflow" | "session";

export type TaskSessionLink = {
  sessionId: string;
  workspaceId: string;
  kind: TaskSessionKind;
  /** The workflow a run was started with; null for the other kinds. */
  workflowName: string | null;
  /** ISO, when the session was tied to the task. */
  startedAt: string;
};

/**
 * What the app announces about a task while it runs (task-notifications.ts):
 * it arrived from the firm, it was assigned to the signed-in member, it is due
 * today, it is overdue.
 */
export type TaskNotificationKind = "new" | "assigned" | "due_today" | "overdue" | "conflict";

/**
 * Whose a task is, as the signed-in member sees it — what the app's "which
 * tasks" setting filters on. `mine`: assigned to them, or not assigned and
 * filed by them (without a firm, every unassigned task is theirs).
 */
export type TaskAudience = "mine" | "unassigned" | "others";

export type TaskNotification = {
  id: string;
  kind: TaskNotificationKind;
  taskId: string;
  /** The task as it stands when the notification is claimed. */
  title: string;
  origin: TaskOrigin;
  dueDate: string | null;
  audience: TaskAudience;
  createdAt: string;
};

/**
 * A title or description this member changed while a colleague changed the
 * same words: the colleague's text stayed, `mine` is what this member wrote,
 * for them to decide which stays.
 */
export type TaskTextConflict = { field: "title" | "description"; mine: string; theirs: string; at: string };
export type TaskDetail = { task: Task; submission: unknown; notes: TaskNote[]; conflicts: TaskTextConflict[] };

/** Which version of a conflicting title or description stays; `note` keeps this member's in the history too. */
export type TaskConflictChoice = { field: "title" | "description"; keep: "mine" | "theirs"; note?: string };

export function parseTaskConflictChoice(value: unknown): TaskConflictChoice {
  const field = typeof value === "object" && value !== null && "field" in value ? value.field : undefined;
  const keep = typeof value === "object" && value !== null && "keep" in value ? value.keep : undefined;
  const note = typeof value === "object" && value !== null && "note" in value ? value.note : undefined;
  if ((field !== "title" && field !== "description") || (keep !== "mine" && keep !== "theirs") || (note !== undefined && typeof note !== "string")) {
    throw new ApiError(400, "invalid_task_conflict_choice", "Choose which version stays: mine or theirs.");
  }
  return { field, keep, ...(note === undefined ? {} : { note }) };
}

export type TaskListParams = {
  projectId?: string;
  assignee?: string;
  assignees?: string[];
  status?: TaskStatus;
  statuses?: TaskStatus[];
  endpointId?: string;
  endpointIds?: string[];
  tag?: string;
  tags?: string[];
  sort?: TaskSort;
  order?: TaskOrder;
  limit?: number;
  cursor?: string;
  /** Default: live tasks only. "only" lists the trash, "include" both. */
  deleted?: "only" | "include";
};

export type TaskPage = { tasks: Task[]; nextCursor: string | null };

export type TaskCreate = {
  /** The project on this computer (its workspace id). */
  projectId?: string | null;
  /** Client-chosen id, so a retried create never duplicates. Defaults to a fresh UUID. */
  id?: string;
  title: string;
  description?: string;
  priority?: TaskPriority;
  dueDate?: string | null;
  assigneeUserId?: string | null;
  tags?: string[];
  /** The agent session filing the task, when one is. */
  createdInSession?: { sessionId: string; workspaceId: string };
};

export type TaskPatch = {
  /** The project on this computer (its workspace id), or none. */
  projectId?: string | null;
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: string | null;
  assigneeUserId?: string | null;
  tags?: string[];
  /** Appended to the task's history; never edits an earlier entry. */
  note?: string;
  noteSource?: TaskNoteSource;
  lastLocalRunAt?: string | null;
};

/** Who is acting: the signed-in Eigenwelt member when known, else anonymous. */
export type TaskActor = {
  userId: string | null;
  name: string | null;
  email: string | null;
};

export const ANONYMOUS_ACTOR: TaskActor = { userId: null, name: null, email: null };

export type TaskMember = {
  userId: string;
  name: string | null;
  email: string | null;
  role: string;
};

/** Where tasks are kept: this computer's own directory, or a firm's copy here, with who writes. */
export type TaskDirectory = { scope: string; actor: BackOfficeActor };

/** A note or attachment change waiting for the firm (the parts queue). */
export type TaskPartChange = {
  seq: number;
  taskId: string;
  kind: "note" | "attachment_add" | "attachment_delete";
  partId: string;
  attempts: number;
  lastError: string | null;
};

export const TASK_TITLE_MAX_CHARS = 500;
export const TASK_DESCRIPTION_MAX_CHARS = 16_000;
export const TASK_NOTE_MAX_CHARS = 4_000;
export const TASK_TAG_MAX_CHARS = 80;
export const TASK_TAGS_MAX = 20;
export const TASK_PAGE_DEFAULT = 50;
export const TASK_PAGE_MAX = 200;
/** The attachment a description longer than the limit is kept in whole, when it moves into a record. */
export const TASK_FULL_DESCRIPTION_FILENAME = "Description (full).md";

const LOCAL_ACTOR: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true, admin: true };
export const LOCAL_TASK_DIRECTORY: TaskDirectory = { scope: "local", actor: LOCAL_ACTOR };

const STATUS_LABEL: Record<TaskStatus, string> = { open: "Open", in_progress: "In progress", done: "Done", cancelled: "Cancelled" };
const PRIORITY_LABEL = ["No priority", "Urgent", "High", "Medium", "Low"] as const;
const ORIGIN_LABEL: Record<TaskOrigin, string> = { desktop: "Desktop", intake: "Intake" };

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA = [
  // A project link that is not a record relation: the project has no record in the directory (yet).
  `CREATE TABLE IF NOT EXISTS task_projects (task_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS task_projects_project ON task_projects(project_id)",
  // Tasks of a firm kept on this computer while the firm's directory is not
  // the task directory (sync unavailable, the firm's server not updated): they
  // go back when it is. `firm_revision` NULL: never reached the firm.
  // `taken_revision`: the local record's revision when taken (-1: changed here already).
  `CREATE TABLE IF NOT EXISTS task_firm_copies (
    task_id TEXT PRIMARY KEY NOT NULL,
    org_id TEXT NOT NULL,
    firm_revision INTEGER,
    firm_updated_at TEXT,
    firm_project TEXT,
    taken_revision INTEGER NOT NULL
  )`,
  // What a task record does not hold: who filed it here (the record's owner is the
  // directory's member), when a note or attachment last changed it, the intake
  // submission, how many notes and attachments of the firm this computer holds,
  // the revision and assignee last seen here (what is news), and why a task
  // stays on this computer (`error`, with `kept_local`).
  `CREATE TABLE IF NOT EXISTS task_record_details (
    task_id TEXT PRIMARY KEY NOT NULL,
    created_by TEXT,
    touched_at TEXT,
    submission_json TEXT,
    notes_held INTEGER,
    attachments_held INTEGER,
    seen_revision INTEGER,
    seen_assignee TEXT,
    error TEXT,
    kept_local INTEGER
  )`,
  // The sessions a task is tied to: ids only, so the links outlive a sign-out.
  `CREATE TABLE IF NOT EXISTS task_sessions (
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    workflow_name TEXT,
    started_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS task_notes (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    body TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'member',
    author_user_id TEXT,
    author_name TEXT,
    author_email TEXT,
    created_at INTEGER NOT NULL,
    synced_at INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS task_notes_task ON task_notes(task_id, created_at)",
  `CREATE TABLE IF NOT EXISTS task_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    cached INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    synced_at INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS task_attachments_task ON task_attachments(task_id)",
  // Notes and attachment changes waiting for the firm, in order.
  `CREATE TABLE IF NOT EXISTS task_parts_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    part_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    UNIQUE (scope, kind, part_id)
  )`,
  `CREATE TABLE IF NOT EXISTS task_flags (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS task_members (
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT,
    email TEXT,
    role TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, user_id)
  )`,
  // Titles and descriptions a colleague changed in the same words: theirs stayed, and this member decides.
  `CREATE TABLE IF NOT EXISTS task_text_conflicts (
    task_id TEXT NOT NULL,
    field TEXT NOT NULL,
    mine TEXT NOT NULL,
    theirs TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, field)
  )`,
  // What the app is to announce about the tasks: one row per task and
  // occasion (a due day, the moment of an assignment), so nothing is announced
  // twice. Ids only — the text is read from the task when the app claims it.
  `CREATE TABLE IF NOT EXISTS task_notifications (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    occasion TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    UNIQUE (task_id, kind, occasion)
  )`,
  "CREATE INDEX IF NOT EXISTS task_notifications_pending ON task_notifications(delivered_at, created_at)",
  // Which tasks of the old task tables (read, never changed) became records, and where.
  `CREATE TABLE IF NOT EXISTS task_record_migration (
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (item_id, kind)
  )`,
  // Which tasks' links of the old link table went into their link fields, per directory (migrateLinks).
  "CREATE TABLE IF NOT EXISTS task_link_migration (scope TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (scope, task_id))",
];

/** The one flag the store keeps about the account: a sign-out happened, and no sign-in since. */
const SIGNED_OUT_FLAG = "signed_out_at";

/** Attachment bytes live as files next to the DB, one directory per task. */
function attachmentsDir(config: ServerConfig): string {
  return join(dirname(runtimeDbPath(config)), "task-attachments");
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

function tagsFromJson(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

export function normalizeTaskTags(tags: string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) continue;
    if (tag.length > TASK_TAG_MAX_CHARS) {
      throw new ApiError(400, "invalid_task_tags", `A tag is at most ${TASK_TAG_MAX_CHARS} characters.`);
    }
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(tag);
  }
  if (normalized.length > TASK_TAGS_MAX) {
    throw new ApiError(400, "invalid_task_tags", `A task can have at most ${TASK_TAGS_MAX} tags.`);
  }
  return normalized;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function iso(ms: number | null | undefined): string | null {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function epoch(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = value.length === 10 ? new Date(`${value}T00:00:00`).getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return value === "open" || value === "in_progress" || value === "done" || value === "cancelled";
}

export function isTaskPriority(value: unknown): value is TaskPriority {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4;
}

function toStatus(value: unknown): TaskStatus {
  return isTaskStatus(value) ? value : "open";
}

function toPriority(value: unknown): TaskPriority {
  return isTaskPriority(value) ? value : 2;
}

function toOrigin(value: unknown): TaskOrigin {
  return value === "intake" ? "intake" : "desktop";
}

function statusOf(label: unknown): TaskStatus {
  return (Object.keys(STATUS_LABEL) as TaskStatus[]).find((status) => STATUS_LABEL[status] === label) ?? "open";
}

function priorityOf(label: unknown): TaskPriority {
  return toPriority(PRIORITY_LABEL.findIndex((option) => option === label));
}

function toNotificationKind(value: unknown): TaskNotificationKind | null {
  return value === "new" || value === "assigned" || value === "due_today" || value === "overdue" || value === "conflict" ? value : null;
}

/** Open or in progress: the tasks someone still has to do. */
function isOpenStatus(status: TaskStatus): boolean {
  return status === "open" || status === "in_progress";
}

function checkedTitle(value: string): string {
  const title = value.trim();
  if (!title) throw new ApiError(400, "invalid_task_title", "A task needs a title.");
  if (title.length > TASK_TITLE_MAX_CHARS) {
    throw new ApiError(400, "invalid_task_title", `A title is at most ${TASK_TITLE_MAX_CHARS} characters.`);
  }
  return title;
}

function checkedDescription(value: string): string {
  if (value.length > TASK_DESCRIPTION_MAX_CHARS) {
    throw new ApiError(400, "invalid_task_description", `The description is too long (at most ${TASK_DESCRIPTION_MAX_CHARS} characters).`);
  }
  return value;
}

/**
 * The calendar day of a moment on this machine, `YYYY-MM-DD`. Due dates are
 * compared by it, as the pane shows them: a date-only due date is local
 * midnight, and a task is overdue from the day after.
 */
export function localDayKey(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The due-date notification a task is up for at `now`: its kind, and the due day it is about. */
export function dueOccasion(
  task: Pick<Task, "status" | "dueDate" | "deletedAt">,
  now: number,
): { kind: "due_today" | "overdue"; occasion: string } | null {
  if (task.deletedAt !== null || !isOpenStatus(task.status)) return null;
  const due = epoch(task.dueDate);
  if (due === null) return null;
  const dueDay = localDayKey(due);
  const today = localDayKey(now);
  if (dueDay === today) return { kind: "due_today", occasion: dueDay };
  if (dueDay < today) return { kind: "overdue", occasion: dueDay };
  return null;
}

/** Whose a task is for the signed-in member `me` (null: no firm connected). */
export function taskAudience(task: Pick<Task, "origin" | "assigneeUserId" | "createdByUserId">, me: string | null): TaskAudience {
  if (task.assigneeUserId !== null) return me !== null && task.assigneeUserId === me ? "mine" : "others";
  if (me === null) return "mine";
  // Unassigned intake work is the firm's to triage, whoever looks at it.
  if (task.origin === "intake") return "unassigned";
  return task.createdByUserId === null || task.createdByUserId === me ? "mine" : "unassigned";
}

/** How long a delivered notification is kept once it can no longer matter. */
const NOTIFICATION_KEEP_MS = 30 * 86_400_000;

/** The task records of one directory, with the columns the queries filter and sort on. */
const TASKS = `WITH t AS (SELECT r.id AS id, r.data AS data,
    json_extract(r.data, '$.values.name') AS title,
    COALESCE(json_extract(r.data, '$.values.description'), '') AS description,
    CASE json_extract(r.data, '$.values.status') WHEN 'In progress' THEN 'in_progress' WHEN 'Done' THEN 'done'
      WHEN 'Cancelled' THEN 'cancelled' ELSE 'open' END AS status,
    CASE json_extract(r.data, '$.values.priority') WHEN 'No priority' THEN 0 WHEN 'Urgent' THEN 1 WHEN 'Medium' THEN 3
      WHEN 'Low' THEN 4 ELSE 2 END AS priority,
    COALESCE(json_extract(r.data, '$.values.tags'), '[]') AS tags_json,
    json_extract(r.data, '$.values.dueDate') AS due_date,
    json_extract(r.data, '$.values.assignee') AS assignee,
    json_extract(r.data, '$.values.intakeEndpointId') AS endpoint_id,
    json_extract(r.data, '$.values.intakeEndpointName') AS endpoint_name,
    CASE json_extract(r.data, '$.values.origin') WHEN 'Intake' THEN 'intake' ELSE 'desktop' END AS origin,
    json_extract(r.data, '$.createdAt') AS created_at,
    MAX(json_extract(r.data, '$.updatedAt'), COALESCE(d.touched_at, '')) AS updated_at,
    json_extract(r.data, '$.archivedAt') AS deleted_at,
    json_extract(r.data, '$.values.project') AS project,
    p.project_id AS local_project
  FROM bo_records r LEFT JOIN task_record_details d ON d.task_id = r.id LEFT JOIN task_projects p ON p.task_id = r.id
  WHERE r.scope = ? AND r.object_id = 'tasks')`;

/**
 * The ordering expression of a sort, over an alias. `priority` is not a
 * numeric sort: 0 None ranks LAST, after 4 Low, because the firm wants Urgent
 * first and nothing "more urgent than urgent".
 */
function sortExpression(alias: string, sort: TaskSort): string {
  switch (sort) {
    case "created":
      return `${alias}.created_at`;
    case "updated":
      return `${alias}.updated_at`;
    case "due":
      // Undated work follows every real due date in ascending order. The
      // fallback also keeps keyset cursor comparisons deterministic.
      return `COALESCE(${alias}.due_date, '9999-12-31T23:59:59.999Z')`;
    case "priority":
      return `CASE WHEN ${alias}.priority = 0 THEN 5 ELSE ${alias}.priority END`;
  }
}

function recordOf(row: Row): BackOfficeRecord | null {
  return typeof row.data === "string" ? BackOfficeRecordSchema.parse(JSON.parse(row.data)) : null;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export class TaskStore {
  private directory: TaskDirectory = LOCAL_TASK_DIRECTORY;
  /** Project record id → workspace id, and back: the projects on this computer. */
  private workspaceByRecord = new Map<string, string>();
  private recordByWorkspace = new Map<string, string>();
  private workspacesCheckedAt = new Map<string, number>();

  private constructor(
    readonly records: BackOfficeStore,
    private readonly filesDir: string,
  ) {}

  /** The runtime DB at `path` (with `config`, the Back Office store moves its legacy files in first). */
  static async open(path: string, filesDir: string, config?: ServerConfig): Promise<TaskStore> {
    const records = await backOfficeStoreAt(path, config);
    const db = records.db;
    for (const statement of SCHEMA) db.exec(statement);
    // project_links says whether a project shares its tasks with the firm.
    for (const statement of PROJECT_SYNC_SCHEMA) db.exec(statement);
    const store = new TaskStore(records, filesDir);
    openStores.set(records, store);
    records.onErase((scope, id) => store.forgetErasedRows(scope, id));
    records.onErase((scope, id) => forgetErasedItem(db, scope, id));
    await store.sweepErased();
    await store.migrateLocal();
    store.migrateLinks();
    // The first cut kept one link per task, the agent's filing session, in
    // task_session_links. Carry those over as "created" links, dated to the
    // task, then let the old table go.
    if (db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_session_links'", [])) {
      for (const row of db.all("SELECT task_id, session_id, workspace_id FROM task_session_links")) {
        const created = epoch(store.findRecord(text(row.task_id))?.createdAt) ?? Date.now();
        db.run(
          "INSERT OR IGNORE INTO task_sessions (task_id, session_id, workspace_id, kind, workflow_name, started_at) VALUES (?, ?, ?, 'created', NULL, ?)",
          [text(row.task_id), text(row.session_id), text(row.workspace_id), created],
        );
      }
      db.exec("DROP TABLE task_session_links");
    }
    return store;
  }

  private get db(): SqliteHandle {
    return this.records.db;
  }

  /** The directory tasks are read from and written to. */
  get scope(): string {
    return this.directory.scope;
  }

  get directoryActor(): BackOfficeActor {
    return this.directory.actor;
  }

  /** This computer's copy of the firm's model: none yet, without the built-in type (`tasks`, or calendar entries, notes), or with it. */
  firmModel(orgId: string, objectId = "tasks"): "none" | "without-tasks" | "tasks" {
    const model = this.firmCopy(orgId);
    return model === undefined ? "none" : model && builtInBackOfficeObject(model, objectId) ? "tasks" : "without-tasks";
  }

  /** The firm's own type that holds back the built-in type `objectId` (backOfficeModelBlock), if one does. */
  firmBlock(orgId: string, objectId = "tasks") {
    const model = this.firmCopy(orgId);
    return model ? backOfficeModelBlock(model, BACK_OFFICE_BUILT_IN_SINCE[objectId]) : null;
  }

  private firmCopy(orgId: string) {
    const row = this.db.get("SELECT data FROM bo_models WHERE scope = ?", [orgId]);
    if (typeof row?.data !== "string") return undefined;
    const model = BackOfficeModelSchema.safeParse(JSON.parse(row.data));
    return model.success ? model.data : null;
  }

  /** Read and write tasks in `directory` from now on (task-records.ts decides which). */
  useDirectory(directory: TaskDirectory): void {
    this.directory = directory;
  }

  private transaction<T>(fn: () => T): T {
    return this.records.transaction(fn, { actor: this.directory.actor, action: "tasks.write" });
  }

  // --- Projects on this computer ---------------------------------------------

  /** Learn which project records the workspaces of `config` are (each project.json read once). */
  async refreshWorkspaces(config: ServerConfig, now: number = Date.now()): Promise<void> {
    const workspaces = config.workspaces ?? [];
    const present = new Set(workspaces.map((workspace) => workspace.id));
    for (const [workspaceId, recordId] of this.recordByWorkspace) {
      if (present.has(workspaceId)) continue;
      this.recordByWorkspace.delete(workspaceId);
      this.workspaceByRecord.delete(recordId);
    }
    await Promise.all(workspaces.map(async (workspace) => {
      if (workspace.workspaceType !== "local" || !workspace.path || this.recordByWorkspace.has(workspace.id)) return;
      // A project without its id yet is asked again a little later.
      if (now - (this.workspacesCheckedAt.get(workspace.id) ?? -Infinity) < 30_000) return;
      this.workspacesCheckedAt.set(workspace.id, now);
      const recordId = (await readProjectDetails(workspace.path).catch(() => null))?.projectId;
      if (recordId) this.setWorkspace(workspace.id, recordId);
    }));
  }

  /** A project on this computer is the project record `recordId`. */
  setWorkspace(workspaceId: string, recordId: string): void {
    this.recordByWorkspace.set(workspaceId, recordId);
    this.workspaceByRecord.set(recordId, workspaceId);
  }

  /** The project record a workspace is, and the workspace a project record is here: as far as this computer knows. */
  recordOfWorkspace(workspaceId: string): string | null {
    return this.recordByWorkspace.get(workspaceId) ?? null;
  }

  workspaceOfRecord(recordId: string): string | null {
    return this.workspaceByRecord.get(recordId) ?? null;
  }

  /** The project record of a workspace, when it is in the directory. */
  private projectRecordOf(workspaceId: string): string | null {
    const recordId = this.recordByWorkspace.get(workspaceId);
    if (!recordId) return null;
    const record = this.records.raw(this.scope, recordId);
    return record && record.objectId === "projects" && !record.archivedAt && this.records.canRead(this.scope, record, this.directory.actor)
      ? recordId
      : null;
  }

  /** A project on this computer has its record now: its tasks written before (their project a link kept here) name it. */
  joinProject(workspaceId: string, recordId: string, now: number = Date.now()): number {
    // Two entries of the project list for one folder: the record is the first one's.
    if (!this.workspaceByRecord.has(recordId)) this.setWorkspace(workspaceId, recordId);
    if (!this.projectRecordOf(workspaceId)) return 0;
    let joined = 0;
    for (const row of this.db.all("SELECT task_id FROM task_projects WHERE project_id = ?", [workspaceId])) {
      const record = this.findRecord(text(row.task_id));
      if (!record || typeof record.values.project === "string" || !backOfficeRoleAllows(this.records.role(this.scope, record, this.directory.actor), "edit")) continue;
      this.transaction(() => this.saveTask(record.id, { project: this.placeIn(record.id, workspaceId) }, { now }));
      joined += 1;
    }
    return joined;
  }

  private workspaceOf(record: BackOfficeRecord, localProject: string | null): string | null {
    const project = record.values.project;
    return typeof project === "string" ? (this.workspaceByRecord.get(project) ?? null) : localProject;
  }

  // --- Reading ---------------------------------------------------------------

  /** A task record of the directory. */
  findRecord(id: string): BackOfficeRecord | null {
    const record = this.records.raw(this.scope, id);
    return record?.objectId === "tasks" ? record : null;
  }

  private requireRecord(id: string): BackOfficeRecord {
    const record = this.findRecord(id);
    if (!record) throw new ApiError(404, "task_not_found", "That task does not exist.");
    return record;
  }

  private attachmentsOf(taskIds: string[]): Map<string, TaskAttachment[]> {
    const byTask = new Map<string, TaskAttachment[]>();
    if (taskIds.length === 0) return byTask;
    const placeholders = taskIds.map(() => "?").join(", ");
    const rows = this.db.all(
      `SELECT id, task_id, filename, content_type, size, cached FROM task_attachments WHERE task_id IN (${placeholders}) ORDER BY filename, id`,
      taskIds,
    );
    for (const row of rows) {
      const taskId = text(row.task_id);
      const list = byTask.get(taskId) ?? [];
      list.push({
        id: text(row.id),
        filename: text(row.filename),
        contentType: text(row.content_type) || "application/octet-stream",
        size: nullableNumber(row.size) ?? 0,
        cached: row.cached === 1,
      });
      byTask.set(taskId, list);
    }
    return byTask;
  }

  /** The changes of tasks still waiting for the firm: record changes and parts. */
  private pendingOf(taskIds: string[]): Map<string, { error: string | null }> {
    const result = new Map<string, { error: string | null }>();
    if (taskIds.length === 0) return result;
    const placeholders = taskIds.map(() => "?").join(", ");
    const rows = this.scope === "local" ? this.db.all(
      // A firm's task kept here waits when it was changed here, or a note or file of it waits.
      `SELECT c.task_id, NULL AS error FROM task_firm_copies c JOIN bo_records r ON r.scope = 'local' AND r.id = c.task_id
       WHERE c.task_id IN (${placeholders}) AND ${HELD_CHANGED}
       UNION ALL SELECT task_id, MAX(last_error) AS error FROM task_parts_outbox WHERE task_id IN (${placeholders}) GROUP BY task_id`,
      [...taskIds, ...taskIds],
    ) : this.db.all(
      `SELECT json_extract(data, '$.data.id') AS task_id, MAX(error) AS error FROM bo_outbox
       WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.id') IN (${placeholders}) GROUP BY task_id
       UNION ALL SELECT task_id, MAX(last_error) AS error FROM task_parts_outbox WHERE scope = ? AND task_id IN (${placeholders}) GROUP BY task_id`,
      [this.scope, ...taskIds, this.scope, ...taskIds],
    );
    for (const row of rows) {
      const id = text(row.task_id);
      result.set(id, { error: result.get(id)?.error ?? nullableText(row.error) });
    }
    return result;
  }

  private sessionLinksOf(taskIds: string[]): Map<string, TaskSessionLink[]> {
    const links = new Map<string, TaskSessionLink[]>();
    if (taskIds.length === 0) return links;
    const placeholders = taskIds.map(() => "?").join(", ");
    const rows = this.db.all(
      `SELECT task_id, session_id, workspace_id, kind, workflow_name, started_at FROM task_sessions WHERE task_id IN (${placeholders}) ORDER BY started_at DESC, session_id`,
      taskIds,
    );
    for (const row of rows) {
      const taskId = text(row.task_id);
      const kind = row.kind === "workflow" || row.kind === "session" ? row.kind : "created";
      const list = links.get(taskId) ?? [];
      list.push({
        sessionId: text(row.session_id),
        workspaceId: text(row.workspace_id),
        kind,
        workflowName: nullableText(row.workflow_name),
        startedAt: iso(nullableNumber(row.started_at)) ?? new Date(0).toISOString(),
      });
      links.set(taskId, list);
    }
    return links;
  }

  private rowsOf(table: "task_record_details" | "task_projects", taskIds: string[]): Map<string, Row> {
    if (taskIds.length === 0) return new Map();
    return new Map(this.db.all(`SELECT * FROM ${table} WHERE task_id IN (${taskIds.map(() => "?").join(", ")})`, taskIds)
      .map((row) => [text(row.task_id), row]));
  }

  /** The member a task is assigned to: its contact's user id. */
  assigneeOf(record: Pick<BackOfficeRecord, "values">): string | null {
    const contact = record.values.assignee;
    if (typeof contact !== "string") return null;
    return timeMemberUserId(this.scope, this.records.raw(this.scope, contact)) ?? null;
  }

  /** Tie a session to a task (a run or session started from it, or the agent's filing session). */
  recordTaskSession(
    taskId: string,
    link: { sessionId: string; workspaceId: string; kind: TaskSessionKind; workflowName?: string | null },
    now: number = Date.now(),
  ): Task {
    this.requireTask(taskId);
    if (this.records.isErased(this.scope, taskId)) throw new ApiError(409, "back_office_erased", BACK_OFFICE_ERASED);
    this.db.run(
      `INSERT INTO task_sessions (task_id, session_id, workspace_id, kind, workflow_name, started_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, session_id) DO UPDATE SET workspace_id = excluded.workspace_id, kind = excluded.kind, workflow_name = excluded.workflow_name`,
      [taskId, link.sessionId, link.workspaceId, link.kind, link.workflowName ?? null, now],
    );
    return this.requireTask(taskId);
  }

  /** Tasks as the screens and tools know them, from their records. */
  toTasks(records: BackOfficeRecord[]): Task[] {
    const ids = records.map((record) => record.id);
    const attachments = this.attachmentsOf(ids);
    const pending = this.pendingOf(ids);
    const sessions = this.sessionLinksOf(ids);
    const details = this.rowsOf("task_record_details", ids);
    const projects = this.rowsOf("task_projects", ids);
    const orgId = this.scope === "local" ? null : this.scope;
    return records.map((record) => {
      const values = record.values;
      const detail = details.get(record.id);
      const origin: TaskOrigin = values.origin === ORIGIN_LABEL.intake ? "intake" : "desktop";
      const assigneeUserId = this.assigneeOf(record);
      const member = assigneeUserId ? this.findMember(assigneeUserId) : null;
      const contactName = typeof values.assignee === "string" && orgId ? nullableText(this.records.raw(this.scope, values.assignee)?.values.name) : null;
      const touched = nullableText(detail?.touched_at);
      const owner = record.ownerId === LOCAL_ACTOR.userId || record.ownerId.startsWith("firm:") ? null : record.ownerId;
      const waiting = pending.get(record.id);
      const tags = values.tags;
      return {
        id: record.id,
        projectId: this.workspaceOf(record, nullableText(projects.get(record.id)?.project_id)),
        origin,
        title: text(values.name),
        description: text(values.description),
        status: statusOf(values.status),
        priority: priorityOf(values.priority),
        tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [],
        dueDate: nullableText(values.dueDate),
        assigneeUserId,
        assigneeName: member ? (member.name ?? member.email) : contactName,
        createdByUserId: nullableText(detail?.created_by) ?? owner,
        endpointId: nullableText(values.intakeEndpointId),
        endpointName: nullableText(values.intakeEndpointName),
        submissionId: origin === "intake" ? record.id : null,
        assignmentNote: nullableText(values.assignmentNote),
        workflowHubItemId: nullableText(values.workflowHubItemId),
        workflowVersion: nullableNumber(values.workflowVersion),
        cloudRunId: nullableText(values.cloudRunId),
        lastLocalRunAt: nullableText(values.lastLocalRunAt),
        attachments: attachments.get(record.id) ?? [],
        createdAt: record.createdAt,
        updatedAt: touched && touched > record.updatedAt ? touched : record.updatedAt,
        deletedAt: record.archivedAt ?? null,
        sync: {
          orgId,
          syncedAt: orgId && !waiting ? record.updatedAt : null,
          pending: waiting !== undefined,
          error: waiting?.error ?? nullableText(detail?.error),
        },
        sessions: sessions.get(record.id) ?? [],
        createdSession: sessions.get(record.id)?.find((link) => link.kind === "created") ?? null,
      };
    });
  }

  /** One task, deleted or not; null when there is no such task. */
  getTask(id: string): Task | null {
    const record = this.findRecord(id);
    return record ? (this.toTasks([record])[0] ?? null) : null;
  }

  private requireTask(id: string): Task {
    const task = this.getTask(id);
    if (!task) throw new ApiError(404, "task_not_found", "That task does not exist.");
    return task;
  }

  getSubmission(id: string): unknown {
    const row = this.db.get("SELECT submission_json FROM task_record_details WHERE task_id = ?", [id]);
    const json = row ? nullableText(row.submission_json) : null;
    if (!json) return null;
    try {
      return JSON.parse(json);
    } catch {
      return null;
    }
  }

  /** A member-authored note has a real actor and action time. The task's general updated_at does not. */
  workdayNotes(orgId: string, userId: string, from: number, to: number) {
    return this.db.all(
      `SELECT n.id, n.created_at, n.task_id FROM task_notes n
       JOIN bo_records r ON r.scope = ? AND r.id = n.task_id AND r.object_id = 'tasks' AND json_extract(r.data, '$.archivedAt') IS NULL
       WHERE n.author_user_id = ? AND n.source = 'member' AND n.created_at >= ? AND n.created_at < ?`, [orgId, userId, from, to],
    ).flatMap((row) => {
      const record = this.records.raw(orgId, text(row.task_id));
      if (!record) return [];
      const local = nullableText(this.db.get("SELECT project_id FROM task_projects WHERE task_id = ?", [record.id])?.project_id);
      return [{ id: text(row.id), title: text(record.values.name), projectId: this.workspaceOf(record, local), updatedAt: new Date(Number(row.created_at)).toISOString() }];
    });
  }

  listNotes(taskId: string): TaskNote[] {
    const rows = this.db.all(
      "SELECT * FROM task_notes WHERE task_id = ? ORDER BY created_at ASC, id ASC",
      [taskId],
    );
    return rows.map((row) => ({
      id: text(row.id),
      body: text(row.body),
      source: row.source === "agent" ? "agent" : "member",
      authorUserId: nullableText(row.author_user_id),
      authorName: nullableText(row.author_name),
      authorEmail: nullableText(row.author_email),
      createdAt: iso(nullableNumber(row.created_at)) ?? new Date(0).toISOString(),
    }));
  }

  getDetail(id: string): TaskDetail {
    const task = this.requireTask(id);
    return { task, submission: this.getSubmission(id), notes: this.listNotes(id), conflicts: this.textConflicts(id) };
  }

  textConflicts(taskId: string): TaskTextConflict[] {
    return this.db.all("SELECT * FROM task_text_conflicts WHERE task_id = ? ORDER BY field", [taskId]).flatMap((row) => {
      const field = row.field;
      if ((field !== "title" && field !== "description") || typeof row.mine !== "string" || typeof row.theirs !== "string") return [];
      return [{ field, mine: row.mine, theirs: row.theirs, at: new Date(Number(row.created_at)).toISOString() }];
    });
  }

  /** The firm kept a colleague's text over this member's: remember theirs for them to decide, and say so. */
  recordTextConflicts(taskId: string, conflicts: Omit<TaskTextConflict, "at">[], now: number = Date.now()): void {
    for (const conflict of conflicts) {
      this.db.run(
        `INSERT INTO task_text_conflicts (task_id, field, mine, theirs, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(task_id, field) DO UPDATE SET mine = excluded.mine, theirs = excluded.theirs, created_at = excluded.created_at`,
        [taskId, conflict.field, conflict.mine, conflict.theirs, now],
      );
      this.recordNotification(taskId, "conflict", `${conflict.field}:${now}`, now);
    }
  }

  /**
   * Settle a conflicting title or description: theirs stays as it is, or
   * mine replaces it (an edit like any other, which the next round sends);
   * with `note`, mine is kept in the task's history as well.
   */
  resolveTextConflict(taskId: string, choice: TaskConflictChoice, actor: TaskActor, now: number = Date.now()): TaskDetail {
    const conflict = this.textConflicts(taskId).find((entry) => entry.field === choice.field);
    if (!conflict) throw new ApiError(404, "task_conflict_not_found", "There is nothing to decide for this task.");
    if (choice.keep === "mine") this.patchTask(taskId, { [choice.field]: conflict.mine }, actor, now);
    if (choice.note !== undefined && choice.note.trim()) this.patchTask(taskId, { note: choice.note }, actor, now);
    this.db.run("DELETE FROM task_text_conflicts WHERE task_id = ? AND field = ?", [taskId, choice.field]);
    return this.getDetail(taskId);
  }

  /** `t.project_match` for a workspace: its record relation, or the link kept on this computer. */
  private projectCondition(workspaceId: string, values: SqlValue[]): string {
    values.push(this.recordByWorkspace.get(workspaceId) ?? null, workspaceId);
    return "(t.project = ? OR (t.project IS NULL AND t.local_project = ?))";
  }

  /**
   * A page of tasks, newest first by default. Keyset paging: the cursor is the
   * last row's id, and the bound is read back from that row inside the query
   * so the ordering and the comparison are the same expression. A cursor
   * naming a row that is gone yields an empty page rather than an error.
   *
   * `_orgId` is kept for callers: the task directory decides whose tasks these are.
   */
  listTasks(params: TaskListParams = {}, _orgId: string | null = null): TaskPage {
    const sort: TaskSort = params.sort ?? "created";
    const order: TaskOrder = params.order ?? (sort === "priority" || sort === "due" ? "asc" : "desc");
    const limit = Math.min(Math.max(params.limit ?? TASK_PAGE_DEFAULT, 1), TASK_PAGE_MAX);
    const where: string[] = [];
    const values: SqlValue[] = [this.scope];
    const contact = (userId: string) => timeMemberContactId(this.scope, userId);

    if (params.projectId) where.push(this.projectCondition(params.projectId, values));
    if (params.deleted === "only") where.push("t.deleted_at IS NOT NULL");
    else if (params.deleted !== "include") where.push("t.deleted_at IS NULL");
    if (params.assignee) {
      where.push("t.assignee = ?");
      values.push(contact(params.assignee));
    }
    if (params.assignees?.length) {
      where.push(`t.assignee IN (${params.assignees.map(() => "?").join(", ")})`);
      values.push(...params.assignees.map(contact));
    }
    if (params.status) {
      where.push("t.status = ?");
      values.push(params.status);
    }
    if (params.statuses?.length) {
      where.push(`t.status IN (${params.statuses.map(() => "?").join(", ")})`);
      values.push(...params.statuses);
    }
    if (params.endpointId) {
      where.push("t.endpoint_id = ?");
      values.push(params.endpointId);
    }
    if (params.endpointIds?.length) {
      where.push(`t.endpoint_id IN (${params.endpointIds.map(() => "?").join(", ")})`);
      values.push(...params.endpointIds);
    }
    if (params.tag) {
      where.push("EXISTS (SELECT 1 FROM json_each(t.tags_json) AS task_tag WHERE task_tag.value = ?)");
      values.push(params.tag);
    }
    if (params.tags?.length) {
      where.push(`EXISTS (SELECT 1 FROM json_each(t.tags_json) AS task_tag WHERE task_tag.value IN (${params.tags.map(() => "?").join(", ")}))`);
      values.push(...params.tags);
    }
    const expr = sortExpression("t", sort);
    if (params.cursor) {
      const operator = order === "asc" ? ">" : "<";
      where.push(`(${expr}, t.id) ${operator} (SELECT ${sortExpression("c", sort)}, c.id FROM t AS c WHERE c.id = ?)`);
      values.push(params.cursor);
      // The subquery is empty for an unknown cursor, which SQLite treats as
      // NULL and so as no row at all — an empty page.
    }
    const direction = order === "asc" ? "ASC" : "DESC";
    const rows = this.db.all(
      `${TASKS} SELECT t.data FROM t${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${expr} ${direction}, t.id ${direction} LIMIT ?`,
      [...values, limit + 1],
    );
    const page = rows.slice(0, limit).flatMap((row) => recordOf(row) ?? []);
    const tasks = this.toTasks(page);
    return {
      tasks,
      nextCursor: rows.length > limit ? (tasks[tasks.length - 1]?.id ?? null) : null,
    };
  }

  searchTasks(query: string, _orgId: string | null, workspaceId: string, projectOnly = false): ContentSearchResult[] {
    const values: SqlValue[] = [this.scope];
    const project = projectOnly ? ` AND ${this.projectCondition(workspaceId, values)}` : "";
    const rows = this.db.all(
      `${TASKS} SELECT t.data, t.title, t.description, t.updated_at, t.status, t.local_project FROM t WHERE t.deleted_at IS NULL${project}
       ORDER BY (t.status = 'done') ASC, t.updated_at DESC`, values);
    return rows.filter(row => matchesSearch(`${text(row.title)} ${text(row.description)}`, query)).slice(0, 61).flatMap(row => {
      const record = recordOf(row);
      if (!record) return [];
      return [{
        kind: "tasks", id: record.id, workspaceId: projectOnly ? workspaceId : this.workspaceOf(record, nullableText(row.local_project)) ?? "",
        title: text(row.title), excerpt: searchExcerpt(text(row.description), query), updatedAt: Date.parse(text(row.updated_at)),
        completed: row.status === "done",
      }];
    });
  }

  /** Every endpoint the tasks name, for the pane's filter. */
  listEndpoints(_orgId: string | null = null): { id: string; name: string }[] {
    const rows = this.db.all(
      `${TASKS} SELECT DISTINCT endpoint_id, endpoint_name FROM t
       WHERE endpoint_id IS NOT NULL AND deleted_at IS NULL ORDER BY endpoint_name`,
      [this.scope],
    );
    return rows.flatMap((row) =>
      nullableText(row.endpoint_id) ? [{ id: text(row.endpoint_id), name: text(row.endpoint_name) }] : [],
    );
  }

  /** Every tag on a live task, for autocomplete and the list filter. */
  listTags(_orgId: string | null = null): string[] {
    const rows = this.db.all(
      `${TASKS} SELECT DISTINCT task_tag.value AS tag
       FROM t, json_each(t.tags_json) AS task_tag
       WHERE t.deleted_at IS NULL AND typeof(task_tag.value) = 'text'
       ORDER BY task_tag.value COLLATE NOCASE`,
      [this.scope],
    );
    return rows.map((row) => text(row.tag)).filter(Boolean);
  }

  // --- Writes ----------------------------------------------------------------

  /** The member's contact in the directory, created when it is not there yet (as time tracking does). */
  private memberContact(userId: string): string {
    const member = this.findMember(userId);
    return timeMemberContact(this.records, this.scope, this.directory.actor, { userId, name: member?.name ?? null, email: member?.email ?? null });
  }

  /** Whether a project shares its tasks (or its calendar, notes, reviews) with the firm (its switch), when this computer knows. */
  projectShared(recordId: string, content: "tasks" | "calendar" | "notes" | "reviews" = "tasks"): boolean | null {
    const row = this.db.get("SELECT settings_json FROM project_links WHERE project_id = ? AND state = 'active'", [recordId]);
    if (!row) return null;
    try {
      const settings: unknown = JSON.parse(text(row.settings_json));
      if (typeof settings !== "object" || settings === null || !("scope" in settings) || typeof settings.scope !== "object" || settings.scope === null) return false;
      // The calendar is shared unless switched off; tasks only when switched on.
      return content === "calendar" ? !("calendar" in settings.scope) || settings.scope.calendar !== false : Object.entries(settings.scope).some(([key, value]) => key === content && value === true);
    } catch {
      return false;
    }
  }

  /** Who a task is shared with, derived as the firm derives it (backOfficeContentSharing); the firm's copy decides. */
  private sharingFor(next: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "ownerId">, assigneeUserId: string | null, existing: BackOfficeRecord | null): BackOfficeSharing | undefined {
    if (this.scope === "local") return undefined;
    const object = builtInBackOfficeObject(this.records.model(this.scope), "tasks");
    if (!object) return undefined;
    const project = typeof next.values.project === "string" ? next.values.project : null;
    const known = project ? this.projectShared(project) : false;
    const shared = known ?? (existing?.values.project === project && existing?.sharing?.follows === true);
    return backOfficeContentSharing(object, next, shared, assigneeUserId,
      existing ? { record: existing, assigneeUserId: this.assigneeOf(existing) } : undefined);
  }

  /** Write a task record: `values` over what it has, its sharing derived. */
  private saveTask(
    id: string,
    values: Record<string, BackOfficeValue>,
    options: { now: number; archived?: boolean; createdAt?: number; revision?: number; expectedValues?: Record<string, BackOfficeValue> },
  ): BackOfficeRecord {
    const existing = this.findRecord(id);
    const next = { id, objectId: "tasks", ownerId: existing?.ownerId ?? this.directory.actor.userId, values: { ...existing?.values, ...values } };
    const assignee = Object.hasOwn(values, "assignee")
      ? timeMemberUserId(this.scope, typeof values.assignee === "string" ? this.records.raw(this.scope, values.assignee) : null) ?? null
      : existing ? this.assigneeOf(existing) : null;
    const sharing = this.sharingFor(next, assignee, existing);
    const saved = this.records.saveRecord(this.scope, this.directory.actor, {
      id, objectId: "tasks", revision: options.revision ?? existing?.revision ?? 0, values,
      ...(existing ? {} : { create: true }),
      ...(options.expectedValues ? { expectedValues: options.expectedValues } : {}),
      ...(options.archived === undefined ? {} : { archived: options.archived }),
    }, undefined, undefined, {
      now: new Date(options.now).toISOString(),
      ...(options.createdAt === undefined ? {} : { createdAt: new Date(options.createdAt).toISOString() }),
      ...(sharing ? { sharing } : {}),
    });
    // A change made here is no news here.
    this.db.run(
      `INSERT INTO task_record_details (task_id, seen_revision, seen_assignee) VALUES (?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET seen_revision = excluded.seen_revision, seen_assignee = excluded.seen_assignee`,
      [id, saved.revision, assignee],
    );
    return saved;
  }

  /** A note or attachment changed the task here: it counts as updated then. */
  private touch(taskId: string, now: number): void {
    this.db.run(
      `INSERT INTO task_record_details (task_id, touched_at) VALUES (?, ?)
       ON CONFLICT(task_id) DO UPDATE SET touched_at = MAX(COALESCE(touched_at, ''), excluded.touched_at)`,
      [taskId, new Date(now).toISOString()],
    );
  }

  /** How many notes and attachments this computer holds of a task: the counts a task of its own directory shows (a firm writes its own). */
  private partCounts(taskId: string): { noteCount: number; attachmentCount: number } {
    const count = (table: string) => nullableNumber(this.db.get(`SELECT COUNT(1) AS n FROM ${table} WHERE task_id = ?`, [taskId])?.n) ?? 0;
    return { noteCount: count("task_notes"), attachmentCount: count("task_attachments") };
  }

  /** In this computer's own directory a task's counts follow its notes and attachments. */
  private countParts(taskId: string, now: number): void {
    const record = this.scope === "local" ? this.findRecord(taskId) : null;
    if (!record) return;
    const counts = Object.entries(this.partCounts(taskId)).filter(([key, value]) => (record.values[key] ?? 0) !== value);
    if (counts.length) this.saveTask(taskId, Object.fromEntries(counts), { now });
  }

  /** The project values of a move: a relation to its record when the directory has it, else a link kept here. */
  private placeIn(taskId: string, workspaceId: string | null): BackOfficeValue {
    const recordId = workspaceId ? this.projectRecordOf(workspaceId) : null;
    if (workspaceId && !recordId) {
      this.db.run("INSERT INTO task_projects (task_id, project_id) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET project_id = excluded.project_id", [taskId, workspaceId]);
    } else {
      this.db.run("DELETE FROM task_projects WHERE task_id = ?", [taskId]);
    }
    return recordId;
  }

  /** The firm a task kept on this computer belongs to (task_firm_copies), if it is one. */
  private heldBy(taskId: string): string | null {
    return nullableText(this.db.get("SELECT org_id FROM task_firm_copies WHERE task_id = ?", [taskId])?.org_id);
  }

  /** Queue a note or attachment change for the firm (in this computer's own directory, only for a firm's task kept here). */
  private queuePart(taskId: string, kind: TaskPartChange["kind"], partId: string, now: number): void {
    const scope = this.scope === "local" ? this.heldBy(taskId) : this.scope;
    if (!scope) return;
    this.db.run("INSERT OR IGNORE INTO task_parts_outbox (scope, task_id, kind, part_id, created_at) VALUES (?, ?, ?, ?, ?)", [scope, taskId, kind, partId, now]);
  }

  /** `links`: the values of its link fields (taskLinkValues). */
  createTask(input: TaskCreate, actor: TaskActor, now: number = Date.now(), links: Record<string, BackOfficeValue> = {}): Task {
    const title = checkedTitle(input.title);
    const description = checkedDescription(input.description ?? "");
    const id = input.id?.trim().toLowerCase() || randomUUID();
    const tags = normalizeTaskTags(input.tags ?? []);
    return this.transaction(() => {
      const existing = this.getTask(id);
      // A retried create (same id) is the same task, never a second one.
      if (existing) return existing;
      // An erased item does not come back under its id, in any directory.
      if (this.records.erasedAnywhere(id)) throw new ApiError(409, "back_office_erased", BACK_OFFICE_ERASED);
      const project = this.placeIn(id, input.projectId ?? null);
      this.saveTask(id, {
        name: title,
        description,
        status: STATUS_LABEL.open,
        priority: PRIORITY_LABEL[input.priority ?? 2],
        dueDate: input.dueDate ?? null,
        assignee: input.assigneeUserId ? this.memberContact(input.assigneeUserId) : null,
        project,
        tags,
        origin: ORIGIN_LABEL.desktop,
        ...links,
      }, { now });
      this.db.run(
        "INSERT INTO task_record_details (task_id, created_by) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET created_by = excluded.created_by",
        [id, actor.userId],
      );
      if (input.createdInSession) {
        this.db.run(
          "INSERT OR REPLACE INTO task_sessions (task_id, session_id, workspace_id, kind, workflow_name, started_at) VALUES (?, ?, ?, 'created', NULL, ?)",
          [id, input.createdInSession.sessionId, input.createdInSession.workspaceId, now],
        );
      }
      this.acknowledgeDue(id, { status: "open", dueDate: input.dueDate ?? null, deletedAt: null }, now);
      return this.requireTask(id);
    });
  }

  /**
   * Change a task. Only the keys present are touched; a note is appended to the
   * history in the same transaction as the change it describes. An intake
   * task's own fields cannot be changed here — the firm writes them.
   */
  patchTask(id: string, patch: TaskPatch, actor: TaskActor, now: number = Date.now()): Task {
    return this.transaction(() => {
      const record = this.requireRecord(id);
      const task = this.requireTask(id);
      const values: Record<string, BackOfficeValue> = {};
      if (patch.title !== undefined) values.name = checkedTitle(patch.title);
      if (patch.description !== undefined) values.description = checkedDescription(patch.description);
      if (patch.status !== undefined) values.status = STATUS_LABEL[patch.status];
      if (patch.priority !== undefined) values.priority = PRIORITY_LABEL[patch.priority];
      if (patch.dueDate !== undefined) values.dueDate = patch.dueDate;
      if (patch.tags !== undefined) values.tags = normalizeTaskTags(patch.tags);
      if (patch.lastLocalRunAt !== undefined) values.lastLocalRunAt = patch.lastLocalRunAt;
      if (patch.assigneeUserId !== undefined && patch.assigneeUserId !== task.assigneeUserId) {
        values.assignee = patch.assigneeUserId ? this.memberContact(patch.assigneeUserId) : null;
      }
      const fields = Object.keys(values).length;
      if (fields === 0 && patch.note === undefined && patch.projectId === undefined && patch.assigneeUserId === undefined) {
        throw new ApiError(400, "invalid_task_patch", "Nothing to update.");
      }
      if (patch.projectId !== undefined && patch.projectId !== (task.projectId ?? null)) {
        const project = this.placeIn(id, patch.projectId);
        if (project !== (record.values.project ?? null)) {
          values.project = project;
          this.refuseLeavingFirm(record, project);
        }
      }
      const same = (key: string) => JSON.stringify(record.values[key] ?? null) === JSON.stringify(values[key] ?? null);
      if (Object.keys(values).some((key) => !same(key))) this.saveTask(id, values, { now });
      else if (patch.projectId !== undefined || fields > 0) this.touch(id, now);
      if (patch.note !== undefined) this.appendNote(id, patch.note, patch.noteSource ?? "member", actor, now);
      const updated = this.requireTask(id);
      if (patch.dueDate !== undefined || patch.status !== undefined) this.acknowledgeDue(id, updated, now);
      return updated;
    });
  }

  /** Link the task to these records and unlink it from those (its link fields, taskLinkValues). */
  linkRecords(id: string, add: string[], remove: string[], now: number = Date.now()): Task {
    return this.transaction(() => {
      const values = taskLinkValues(this.records, this.scope, this.directory.actor, this.requireRecord(id).values, add, remove);
      if (Object.keys(values).length) this.saveTask(id, values, { now });
      return this.requireTask(id);
    });
  }

  /**
   * A task record written in Back Office (its record routes, the agent's Back Office save) as
   * the Tasks screen writes one: sharing derived, the screen's defaults and checks, its
   * creator, the due reminder noted. What only the Tasks screen or the firm write is refused.
   */
  saveRecord(
    input: { id: string; create?: boolean; revision: number; values: Record<string, BackOfficeValue>; expectedValues?: Record<string, BackOfficeValue>; archived?: boolean },
    actor: TaskActor,
    now: number = Date.now(),
  ): BackOfficeRecord {
    const object = builtInBackOfficeObject(this.records.model(this.scope), "tasks");
    const refused = Object.keys(input.values).filter((id) => BACK_OFFICE_TASK_SCREEN_FIELDS.includes(id));
    if (refused.length) {
      const labels = refused.map((id) => object?.fields.find((field) => field.id === id)?.label ?? id).join(", ");
      throw new ApiError(400, "back_office_task_record", `${labels}: written by Tasks and your firm, not changed here.`);
    }
    return this.transaction(() => {
      const id = input.id.toLowerCase();
      const existing = this.findRecord(id);
      if (!existing && !input.create) throw new ApiError(404, "back_office_record", "The record is unavailable.");
      const values = { ...input.values };
      if (values.name !== undefined) values.name = checkedTitle(text(values.name));
      if (values.description !== undefined) values.description = checkedDescription(text(values.description));
      if (Array.isArray(values.tags)) values.tags = normalizeTaskTags(values.tags.filter((tag): tag is string => typeof tag === "string"));
      if (typeof values.assignee === "string" && !timeMemberUserId(this.scope, this.records.raw(this.scope, values.assignee)))
        throw new ApiError(400, "task_assignee", "Choose a member of your firm as the assignee.");
      if (Object.hasOwn(values, "project")) {
        if (existing && values.project !== (existing.values.project ?? null)) this.refuseLeavingFirm(existing, values.project ?? null);
        this.db.run("DELETE FROM task_projects WHERE task_id = ?", [id]);
      }
      const saved = this.saveTask(id, existing ? values : {
        description: "", status: STATUS_LABEL.open, priority: PRIORITY_LABEL[2], dueDate: null, assignee: null, project: null, tags: [],
        origin: ORIGIN_LABEL.desktop, ...values,
      }, { now, revision: input.revision, ...(input.archived === undefined ? {} : { archived: input.archived }), ...(input.expectedValues ? { expectedValues: input.expectedValues } : {}) });
      if (!existing) this.db.run("UPDATE task_record_details SET created_by = ? WHERE task_id = ?", [actor.userId, id]);
      const task = this.requireTask(id);
      if (!existing || values.dueDate !== undefined || values.status !== undefined || input.archived === false) this.acknowledgeDue(id, task, now);
      return saved;
    });
  }

  /**
   * Once per task: its links of the old link table (native_directory_links) go into its link
   * fields. In a firm's directory only the links made here and not sent yet (the firm carries
   * over its own); a link to a record of a type without a link field stays behind.
   */
  migrateLinks(now: number = Date.now()): number {
    const principal = this.records.connectedPrincipalKey();
    const own = this.scope === "local" ? "l.account = 'local' AND (l.stamp IS NULL OR l.stamp = ? OR l.stamp = ?)" : "l.account = ? AND l.stamp IS NOT NULL";
    const params = this.scope === "local" ? [principal, principal && `shared:${principal}`] : [principal];
    const rows = this.db.all(
      `SELECT l.sourceId, l.recordId, l.present FROM native_directory_links l JOIN bo_records r ON r.scope = ? AND r.id = l.sourceId AND r.object_id = 'tasks'
       WHERE l.kind = 'task' AND ${own} AND NOT EXISTS (SELECT 1 FROM task_link_migration m WHERE m.scope = ? AND m.task_id = l.sourceId)`,
      [this.scope, ...params, this.scope],
    );
    const byTask = new Map<string, { add: string[]; remove: string[] }>();
    for (const row of rows) {
      const links = byTask.get(text(row.sourceId)) ?? { add: [], remove: [] };
      (row.present === 1 ? links.add : links.remove).push(text(row.recordId));
      byTask.set(text(row.sourceId), links);
    }
    for (const [taskId, links] of byTask) {
      this.transaction(() => {
        const record = this.requireRecord(taskId);
        const values = taskLinkValues(this.records, this.scope, this.directory.actor, record.values, links.add, links.remove, false);
        try {
          if (Object.keys(values).length) this.saveTask(taskId, values, { now });
        } catch (error) {
          // A task this member may only view keeps its links where they were.
          if (!(error instanceof ApiError && error.status === 403)) throw error;
        }
        this.db.run("INSERT OR IGNORE INTO task_link_migration (scope, task_id) VALUES (?, ?)", [this.scope, taskId]);
      });
    }
    return byTask.size;
  }

  /**
   * A colleague's task, or one from the firm's inbox, moved into a project that
   * does not share its tasks would be the owner's alone: refused.
   */
  private refuseLeavingFirm(record: BackOfficeRecord, project: BackOfficeValue): void {
    if (this.scope === "local" || typeof project !== "string" || this.projectShared(project) !== false) return;
    if (record.ownerId === this.directory.actor.userId) return;
    throw new ApiError(
      409,
      "task_shared_with_firm",
      "This task belongs to your firm. Share the project with your firm first, or keep the task outside the project.",
    );
  }

  private appendNote(taskId: string, body: string, source: TaskNoteSource, actor: TaskActor, now: number): TaskNote {
    const trimmed = body.trim();
    if (!trimmed) throw new ApiError(400, "invalid_task_note", "A note must not be empty.");
    if (trimmed.length > TASK_NOTE_MAX_CHARS) {
      throw new ApiError(400, "invalid_task_note", `A note is at most ${TASK_NOTE_MAX_CHARS} characters.`);
    }
    const id = randomUUID();
    this.db.run(
      "INSERT INTO task_notes (id, task_id, body, source, author_user_id, author_name, author_email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, taskId, trimmed, source, actor.userId, actor.name, actor.email, now],
    );
    this.touch(taskId, now);
    this.queuePart(taskId, "note", id, now);
    this.countParts(taskId, now);
    return {
      id,
      body: trimmed,
      source,
      authorUserId: actor.userId,
      authorName: actor.name,
      authorEmail: actor.email,
      createdAt: new Date(now).toISOString(),
    };
  }

  /** Soft delete: the task is archived and can be restored. */
  deleteTask(id: string, now: number = Date.now()): Task {
    return this.transaction(() => {
      const task = this.requireTask(id);
      if (task.deletedAt) return task;
      this.saveTask(id, {}, { now, archived: true });
      return this.requireTask(id);
    });
  }

  restoreTask(id: string, now: number = Date.now()): Task {
    return this.transaction(() => {
      const task = this.requireTask(id);
      if (!task.deletedAt) return task;
      this.saveTask(id, {}, { now, archived: false });
      this.acknowledgeDue(id, { ...task, deletedAt: null }, now);
      return this.requireTask(id);
    });
  }

  // --- Attachments ------------------------------------------------------------

  private attachmentPath(taskId: string, attachmentId: string): string {
    return join(this.filesDir, taskId, attachmentId);
  }

  /** Store a file on a task. The bytes are written first, so a row never names
   *  a file that is not there. */
  async addAttachment(
    taskId: string,
    file: { filename: string; contentType: string; bytes: Uint8Array },
    options: { id?: string; now?: number; enqueue?: boolean } = {},
  ): Promise<Task> {
    this.requireTask(taskId);
    // An erased task takes nothing: refused before a byte is written.
    if (this.records.isErased(this.scope, taskId)) throw new ApiError(409, "back_office_erased", BACK_OFFICE_ERASED);
    const id = options.id?.trim() || randomUUID();
    const now = options.now ?? Date.now();
    await this.writeAttachment(taskId, id, file, now);
    try {
      this.transaction(() => {
        this.touch(taskId, now);
        if (options.enqueue !== false) this.queuePart(taskId, "attachment_add", id, now);
        this.countParts(taskId, now);
      });
    } catch (error) {
      // Refused after the write: the file and its row go again.
      this.db.run("DELETE FROM task_attachments WHERE id = ? AND task_id = ?", [id, taskId]);
      await rm(this.attachmentPath(taskId, id), { force: true });
      throw error;
    }
    return this.requireTask(taskId);
  }

  private async writeAttachment(taskId: string, id: string, file: { filename: string; contentType: string; bytes: Uint8Array }, now: number): Promise<void> {
    const path = this.attachmentPath(taskId, id);
    await ensureDir(dirname(path));
    await writeFile(path, file.bytes);
    this.db.run(
      "INSERT OR REPLACE INTO task_attachments (id, task_id, filename, content_type, size, cached, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      [id, taskId, file.filename || "attachment", file.contentType || "application/octet-stream", file.bytes.byteLength, now],
    );
  }

  async deleteAttachment(taskId: string, attachmentId: string, now: number = Date.now()): Promise<Task> {
    this.requireTask(taskId);
    const row = this.db.get("SELECT id FROM task_attachments WHERE id = ? AND task_id = ?", [attachmentId, taskId]);
    if (!row) throw new ApiError(404, "task_attachment_not_found", "That attachment does not exist.");
    this.transaction(() => {
      this.db.run("DELETE FROM task_attachments WHERE id = ?", [attachmentId]);
      this.touch(taskId, now);
      // A file that never reached the firm has nothing to delete there:
      // its waiting upload is withdrawn instead.
      const waiting = this.db.get("SELECT seq FROM task_parts_outbox WHERE kind = 'attachment_add' AND part_id = ?", [attachmentId]);
      if (waiting) this.db.run("DELETE FROM task_parts_outbox WHERE seq = ?", [Number(waiting.seq)]);
      else this.queuePart(taskId, "attachment_delete", attachmentId, now);
      this.countParts(taskId, now);
    });
    await rm(this.attachmentPath(taskId, attachmentId), { force: true });
    return this.requireTask(taskId);
  }

  getAttachment(taskId: string, attachmentId: string): TaskAttachment | null {
    const row = this.db.get("SELECT * FROM task_attachments WHERE id = ? AND task_id = ?", [attachmentId, taskId]);
    if (!row) return null;
    return {
      id: text(row.id),
      filename: text(row.filename),
      contentType: text(row.content_type) || "application/octet-stream",
      size: nullableNumber(row.size) ?? 0,
      cached: row.cached === 1,
    };
  }

  /** The bytes of a cached attachment; null when they are not on this machine. */
  async readAttachment(taskId: string, attachmentId: string): Promise<Uint8Array | null> {
    const attachment = this.getAttachment(taskId, attachmentId);
    if (!attachment?.cached) return null;
    try {
      return await readFile(this.attachmentPath(taskId, attachmentId));
    } catch {
      // The file went missing under us: say so rather than serve nothing.
      this.db.run("UPDATE task_attachments SET cached = 0 WHERE id = ?", [attachmentId]);
      return null;
    }
  }

  /** Keep the bytes of an attachment fetched from the firm. */
  async cacheAttachment(taskId: string, attachmentId: string, bytes: Uint8Array): Promise<void> {
    if (!this.getAttachment(taskId, attachmentId)) {
      throw new ApiError(404, "task_attachment_not_found", "That attachment does not exist.");
    }
    const path = this.attachmentPath(taskId, attachmentId);
    await ensureDir(dirname(path));
    await writeFile(path, bytes);
    this.db.run("UPDATE task_attachments SET cached = 1, size = ? WHERE id = ?", [bytes.byteLength, attachmentId]);
  }

  // --- Members (the firm's, cached for the assignee picker) -------------------

  findMember(userId: string): TaskMember | null {
    const row = this.db.get("SELECT * FROM task_members WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1", [userId]);
    return row ? { userId: text(row.user_id), name: nullableText(row.name), email: nullableText(row.email), role: text(row.role) } : null;
  }

  listMembers(orgId: string | null): TaskMember[] {
    const rows = orgId
      ? this.db.all("SELECT * FROM task_members WHERE org_id = ? ORDER BY name, email, user_id", [orgId])
      : [];
    return rows.map((row) => ({
      userId: text(row.user_id),
      name: nullableText(row.name),
      email: nullableText(row.email),
      role: text(row.role),
    }));
  }

  replaceMembers(orgId: string, members: TaskMember[], now: number = Date.now()): void {
    this.transaction(() => {
      this.db.run("DELETE FROM task_members WHERE org_id = ?", [orgId]);
      for (const member of members) {
        this.db.run(
          "INSERT INTO task_members (org_id, user_id, name, email, role, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          [orgId, member.userId, member.name, member.email, member.role, now],
        );
      }
    });
  }

  // --- Notifications (task-notifications.ts) ---------------------------------

  /**
   * Note that a task is to be announced. A task and occasion is noted once;
   * `delivered` notes it as already known, and also settles a note still
   * waiting — nothing is shown for it.
   */
  recordNotification(
    taskId: string,
    kind: TaskNotificationKind,
    occasion: string,
    now: number = Date.now(),
    options: { delivered?: boolean } = {},
  ): void {
    const delivered = options.delivered === true;
    this.db.run(
      `INSERT INTO task_notifications (id, task_id, kind, occasion, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, kind, occasion) DO ${delivered ? "UPDATE SET delivered_at = COALESCE(task_notifications.delivered_at, excluded.delivered_at)" : "NOTHING"}`,
      [randomUUID(), taskId, kind, occasion, now, delivered ? now : null],
    );
  }

  /**
   * A due date set, or a task reopened, on this machine is known to whoever
   * did it: the reminder it would trigger today is noted as delivered. The
   * reminders of the days after come as usual.
   */
  private acknowledgeDue(taskId: string, task: Pick<Task, "status" | "dueDate" | "deletedAt">, now: number): void {
    const due = dueOccasion(task, now);
    if (due) this.recordNotification(taskId, due.kind, due.occasion, now, { delivered: true });
  }

  /**
   * Note every open task that is due today or overdue and has not been noted
   * for that due day — of all tasks, or of the ones named.
   */
  recordDueNotifications(now: number = Date.now(), taskIds?: string[]): number {
    if (taskIds && taskIds.length === 0) return 0;
    const only = taskIds ? ` AND id IN (${taskIds.map(() => "?").join(", ")})` : "";
    const rows = this.db.all(
      `${TASKS} SELECT id, status, due_date FROM t WHERE deleted_at IS NULL AND status IN ('open', 'in_progress') AND due_date IS NOT NULL${only}`,
      [this.scope, ...(taskIds ?? [])],
    );
    if (rows.length === 0) return 0;
    const noted = new Set(
      this.db
        .all("SELECT task_id, kind, occasion FROM task_notifications WHERE kind IN ('due_today', 'overdue')")
        .map((row) => `${text(row.task_id)}\n${text(row.kind)}\n${text(row.occasion)}`),
    );
    const due = rows.flatMap((row) => {
      const occasion = dueOccasion({ status: toStatus(row.status), dueDate: nullableText(row.due_date), deletedAt: null }, now);
      const taskId = text(row.id);
      return occasion && !noted.has(`${taskId}\n${occasion.kind}\n${occasion.occasion}`) ? [{ taskId, ...occasion }] : [];
    });
    if (due.length === 0) return 0;
    this.transaction(() => {
      for (const entry of due) this.recordNotification(entry.taskId, entry.kind, entry.occasion, now);
    });
    return due.length;
  }

  /**
   * Hand the waiting notifications to the app, once: they are marked
   * delivered in the same step. Each is read against its task as it stands
   * now, and one that no longer applies — the task is gone, closed, in another
   * directory, no longer due that day, no longer assigned to the member — is
   * dropped rather than shown.
   */
  claimNotifications(viewer: { userId: string | null; orgId: string | null }, now: number = Date.now()): TaskNotification[] {
    if (!this.db.get("SELECT 1 AS waiting FROM task_notifications WHERE delivered_at IS NULL LIMIT 1")) return [];
    const waiting = this.transaction(() => {
      const rows = this.db.all("SELECT id, task_id, kind, occasion, created_at FROM task_notifications WHERE delivered_at IS NULL ORDER BY created_at, id");
      const ids = rows.map((row) => text(row.id));
      for (let start = 0; start < ids.length; start += 500) {
        const chunk = ids.slice(start, start + 500);
        this.db.run(`UPDATE task_notifications SET delivered_at = ? WHERE id IN (${chunk.map(() => "?").join(", ")})`, [
          now,
          ...chunk,
        ]);
      }
      return rows;
    });
    return waiting.flatMap((row): TaskNotification[] => {
      const kind = toNotificationKind(row.kind);
      const task = kind ? this.getTask(text(row.task_id)) : null;
      if (!kind || !task || task.deletedAt !== null) return [];
      // A version to choose is news on a closed task too, until it is chosen.
      if (kind === "conflict") {
        if (this.textConflicts(task.id).length === 0) return [];
      } else if (!isOpenStatus(task.status)) return [];
      if (kind === "due_today" || kind === "overdue") {
        const due = dueOccasion(task, now);
        if (!due || due.kind !== kind || due.occasion !== text(row.occasion)) return [];
      }
      if (kind === "assigned" && (viewer.userId === null || task.assigneeUserId !== viewer.userId)) return [];
      return [
        {
          id: text(row.id),
          kind,
          taskId: task.id,
          title: task.title,
          origin: task.origin,
          dueDate: task.dueDate,
          audience: taskAudience(task, viewer.userId),
          createdAt: iso(nullableNumber(row.created_at)) ?? new Date(now).toISOString(),
        },
      ];
    });
  }

  /**
   * Forget delivered notifications that can no longer matter: an arrival
   * (it cannot come again), or a reminder for a task that is gone or closed —
   * after a month, so the notes that keep a reminder from repeating stay
   * while their task is still open.
   */
  pruneNotifications(now: number = Date.now()): void {
    this.db.run(
      `${TASKS} DELETE FROM task_notifications WHERE delivered_at IS NOT NULL AND delivered_at < ? AND (
         kind IN ('new', 'assigned')
         OR task_id NOT IN (SELECT id FROM t WHERE deleted_at IS NULL AND status IN ('open', 'in_progress')))`,
      [this.scope, now - NOTIFICATION_KEEP_MS],
    );
  }

  // --- The firm's directory (task-records.ts runs these after a record sync) ---

  /**
   * This computer's own tasks go into the firm's directory: same ids, as new
   * records, each once its project's record is there. The `local` record goes
   * in the same step. A task kept here on purpose (no longer at the firm) stays.
   */
  adoptLocalTasks(now: number = Date.now()): number {
    // Only LegalWork's own tasks: never a user's type under its id (its move to a new id failed).
    // Without a model of its own this computer has no such type, and reading one would make it.
    if (this.scope === "local" || (this.db.get("SELECT 1 FROM bo_models WHERE scope = 'local'") && !builtInBackOfficeObject(this.records.model("local"), "tasks"))) return 0;
    const ids = this.db.all(
      `SELECT r.id FROM bo_records r LEFT JOIN task_record_details d ON d.task_id = r.id
       WHERE r.scope = 'local' AND r.object_id = 'tasks' AND COALESCE(d.kept_local, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM task_firm_copies c WHERE c.task_id = r.id) AND NOT EXISTS (SELECT 1 FROM bo_erasures e WHERE e.id = r.id)
         AND NOT EXISTS (SELECT 1 FROM bo_records f WHERE f.scope = ? AND f.id = r.id) ORDER BY json_extract(r.data, '$.createdAt'), r.id`,
      [this.scope],
    ).map((row) => text(row.id));
    let moved = 0;
    for (const id of ids) {
      const local = this.records.raw("local", id);
      if (!local) continue;
      if (this.moveIntoFirm(local, now, true)) moved += 1;
    }
    return moved;
  }

  /** Where a `local` task is in the firm's directory: its project record there, or none; undefined while that record is missing. */
  private firmProjectOf(local: BackOfficeRecord): string | null | undefined {
    const workspace = nullableText(this.db.get("SELECT project_id FROM task_projects WHERE task_id = ?", [local.id])?.project_id);
    const recordId = typeof local.values.project === "string" ? local.values.project : workspace ? this.recordByWorkspace.get(workspace) : null;
    if (!workspace && !recordId) return null;
    return recordId && this.records.raw(this.scope, recordId)?.objectId === "projects" ? recordId : undefined;
  }

  /** A `local` task's values as the firm's directory names them: its fields, the assignee's contact there, its project. */
  private firmValuesOf(local: BackOfficeRecord, project: string | null): Record<string, BackOfficeValue> {
    const values: Record<string, BackOfficeValue> = {};
    for (const key of SHARED_TASK_FIELDS) {
      const value = local.values[key];
      if (value !== undefined) values[key] = value;
    }
    const contact = typeof local.values.assignee === "string" ? this.records.raw("local", local.values.assignee) : null;
    const assignee = timeMemberUserId("local", contact) ?? null;
    values.assignee = assignee ? this.memberContact(assignee) : null;
    values.project = project;
    return values;
  }

  /**
   * A `local` task becomes a new record of the firm's directory, same id, once
   * its project's record is there; with `parts`, its notes and files go too.
   */
  private moveIntoFirm(local: BackOfficeRecord, now: number, parts: boolean): boolean {
    const id = local.id;
    // Nothing of an erased item moves between directories.
    if (this.records.erasedAnywhere(id)) return false;
    const project = this.firmProjectOf(local);
    // In a project: its record first, so the task is shared as the project says.
    if (project === undefined) return false;
    this.transaction(() => {
      this.saveTask(id, this.firmValuesOf(local, project), { now, createdAt: epoch(local.createdAt) ?? now, ...(local.archivedAt ? { archived: true } : {}) });
      this.db.run("DELETE FROM task_projects WHERE task_id = ?", [id]);
      this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
      this.db.run("DELETE FROM task_firm_copies WHERE task_id = ?", [id]);
      if (!parts) return;
      for (const note of this.db.all("SELECT id, created_at FROM task_notes WHERE task_id = ? ORDER BY created_at, id", [id])) {
        this.queuePart(id, "note", text(note.id), nullableNumber(note.created_at) ?? now);
      }
      for (const attachment of this.db.all("SELECT id FROM task_attachments WHERE task_id = ? AND cached = 1 ORDER BY created_at, id", [id])) {
        this.queuePart(id, "attachment_add", text(attachment.id), now);
      }
      this.db.run("UPDATE task_record_details SET notes_held = 0, attachments_held = 0 WHERE task_id = ?", [id]);
    });
    return true;
  }

  // --- A firm's tasks while its directory is not the task directory ----------

  /**
   * The store drops its copy of the firm's directory because sync is no
   * longer allowed (BackOfficeStore.beforeSuspend; not at sign-out): every task
   * in it, with what was queued for it, stays as a task of this computer,
   * remembered as the firm's. Their notes, files and waiting parts stay and
   * go when sync is back. Runs inside the store's transaction.
   */
  static keepFirmTasks(records: BackOfficeStore, scope: string): number {
    return TaskStore.of(records).keepFirmCopy(scope);
  }

  /** The task store of `records`; while the record store is opening, its tables without the rest of the task store. */
  static of(records: BackOfficeStore): TaskStore {
    const store = openStores.get(records);
    if (store) return store;
    for (const statement of [...SCHEMA, ...PROJECT_SYNC_SCHEMA]) records.db.exec(statement);
    return new TaskStore(records, "");
  }

  keepFirmCopy(scope: string, now: number = Date.now()): number {
    const records = this.db.all("SELECT data FROM bo_records WHERE scope = ? AND object_id = 'tasks'", [scope]).flatMap((row) => recordOf(row) ?? []);
    const previous = this.directory;
    let kept = 0;
    this.directory = LOCAL_TASK_DIRECTORY;
    try {
      this.transaction(() => {
        for (const record of records) {
          if (this.findRecord(record.id) || this.records.erasedAnywhere(record.id)) continue;
          const queued = this.db.all(
            "SELECT json_extract(data, '$.baseRevision') AS base FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.id') = ? ORDER BY seq",
            [scope, record.id],
          );
          const neverSent = queued.length > 0 && Number(queued[0]?.base) === 0;
          const values: Record<string, BackOfficeValue> = {};
          for (const key of [...SHARED_TASK_FIELDS, ...INTAKE_TASK_FIELDS]) {
            const value = record.values[key];
            if (value !== undefined) values[key] = value;
          }
          const contact = typeof record.values.assignee === "string" ? this.records.raw(scope, record.values.assignee) : null;
          const assignee = timeMemberUserId(scope, contact) ?? null;
          values.assignee = assignee ? this.memberContact(assignee) : null;
          const workspace = typeof record.values.project === "string"
            ? this.workspaceByRecord.get(record.values.project) ?? null
            : nullableText(this.db.get("SELECT project_id FROM task_projects WHERE task_id = ?", [record.id])?.project_id);
          values.project = this.placeIn(record.id, workspace);
          Object.assign(values, this.partCounts(record.id));
          const saved = this.saveTask(record.id, values, {
            now: epoch(record.updatedAt) ?? now, createdAt: epoch(record.createdAt) ?? now, ...(record.archivedAt ? { archived: true } : {}),
          });
          const owner = record.ownerId.startsWith("firm:") ? null : record.ownerId;
          this.db.run("UPDATE task_record_details SET created_by = COALESCE(created_by, ?) WHERE task_id = ?", [owner, record.id]);
          this.db.run(
            "INSERT OR REPLACE INTO task_firm_copies (task_id, org_id, firm_revision, firm_updated_at, firm_project, taken_revision) VALUES (?, ?, ?, ?, ?, ?)",
            [record.id, scope, neverSent ? null : record.revision, record.updatedAt,
              typeof record.values.project === "string" ? record.values.project : null, queued.length > 0 ? -1 : saved.revision],
          );
          kept += 1;
        }
        // What was queued for them is in the kept copies now; it goes from there.
        this.db.run(
          "DELETE FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.objectId') = 'tasks'",
          [scope],
        );
      });
    } finally {
      this.directory = previous;
    }
    return kept;
  }

  /**
   * Signed in to `orgId` while its directory is not the task directory: the
   * firm's tasks of the old task tables become tasks of this computer at
   * once, remembered as the firm's; their queued notes and files wait for the firm.
   */
  async holdOldFirmTasks(orgId: string, now: number = Date.now()): Promise<number> {
    if (this.scope !== "local" || !this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")) return 0;
    const rows = this.db.all(
      `SELECT * FROM tasks t WHERE t.remote_org_id = ?
         AND NOT EXISTS (SELECT 1 FROM task_record_migration m WHERE m.item_id = t.id AND m.kind = 'task') ORDER BY t.created_at, t.id`,
      [orgId],
    );
    let held = 0;
    for (const row of rows) {
      const id = text(row.id);
      if (this.records.erasedAnywhere(id)) continue;
      const ops = this.oldOps(id);
      await this.migrateRow(row, "local");
      const record = this.findRecord(id);
      if (!record) continue;
      const sent = row.remote_updated_at !== null && row.remote_updated_at !== undefined;
      this.transaction(() => {
        this.db.run(
          "INSERT OR REPLACE INTO task_firm_copies (task_id, org_id, firm_revision, firm_updated_at, taken_revision) VALUES (?, ?, ?, ?, ?)",
          [id, orgId, sent ? 0 : null, nullableText(row.remote_updated_at),
            ops.some((op) => op.kind !== "note" && op.kind !== "attachment_add" && op.kind !== "attachment_delete") ? -1 : record.revision],
        );
        for (const op of ops) {
          if (op.kind === "note") this.queuePart(id, "note", op.noteId, now);
          else if (op.kind === "attachment_add" || op.kind === "attachment_delete") this.queuePart(id, op.kind, op.attachmentId, now);
        }
        if (!sent) this.queueUnsentParts(id, now);
      });
      held += 1;
    }
    return held;
  }

  /** Changes the old task sync had queued for a task. */
  private oldOps(taskId: string): OldTaskOp[] {
    if (!this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_sync_outbox'")) return [];
    return this.db.all("SELECT op_json FROM task_sync_outbox WHERE task_id = ? ORDER BY seq", [taskId]).flatMap((op) => oldOp(text(op.op_json)) ?? []);
  }

  /** A task's notes and files the old task sync never sent: to the parts queue. */
  private queueUnsentParts(taskId: string, now: number): void {
    for (const note of this.db.all("SELECT id FROM task_notes WHERE task_id = ? AND synced_at IS NULL ORDER BY created_at, id", [taskId])) {
      this.queuePart(taskId, "note", text(note.id), now);
    }
    for (const file of this.db.all("SELECT id FROM task_attachments WHERE task_id = ? AND cached = 1 AND synced_at IS NULL ORDER BY created_at, id", [taskId])) {
      this.queuePart(taskId, "attachment_add", text(file.id), now);
    }
  }

  /**
   * The firm's directory is the task directory again: its tasks kept here
   * wait for their records. When one has arrived, a copy changed here after
   * it was taken, and later than the firm's record, puts the fields that
   * differ on top as one edit; otherwise the firm's record stands. The copy
   * here goes either way. One never sent is created at the firm. After a
   * whole read (`complete`) without its record, an unchanged copy is
   * forgotten and a changed one stays here with a note why.
   */
  rejoinHeld(complete: boolean, now: number = Date.now()): number {
    if (this.scope === "local") return 0;
    let done = 0;
    for (const row of this.db.all("SELECT * FROM task_firm_copies WHERE org_id = ?", [this.scope])) {
      const id = text(row.task_id);
      const local = this.records.raw("local", id);
      if (local?.objectId !== "tasks") {
        this.db.run("DELETE FROM task_firm_copies WHERE task_id = ?", [id]);
        continue;
      }
      // Erased meanwhile (by its owner, on any computer): the copy kept here goes, with what waited for it.
      if (this.records.isErased(this.scope, id) || this.records.isErased("local", id)) {
        this.forgetKeptCopy(id);
        done += 1;
        continue;
      }
      const taken = Number(row.taken_revision);
      const changed = taken < 0 || local.revision > taken;
      const firm = this.findRecord(id);
      if (firm) {
        const project = this.firmProjectOf(local) ?? nullableText(row.firm_project);
        this.transaction(() => {
          if (changed && Date.parse(local.updatedAt) > Date.parse(firm.updatedAt)) {
            const mine = this.firmValuesOf(local, project === undefined ? (typeof firm.values.project === "string" ? firm.values.project : null) : project);
            const differs = Object.fromEntries(Object.entries(mine).filter(([key, value]) => JSON.stringify(value ?? null) !== JSON.stringify(firm.values[key] ?? null)));
            const archived = Boolean(local.archivedAt) !== Boolean(firm.archivedAt) ? Boolean(local.archivedAt) : undefined;
            if (Object.keys(differs).length || archived !== undefined) this.saveTask(id, differs, { now, ...(archived === undefined ? {} : { archived }) });
          }
          if (typeof this.findRecord(id)?.values.project === "string") this.db.run("DELETE FROM task_projects WHERE task_id = ?", [id]);
          this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
          this.db.run("DELETE FROM task_firm_copies WHERE task_id = ?", [id]);
        });
        done += 1;
      } else if (row.firm_revision === null) {
        if (this.moveIntoFirm(local, now, false)) done += 1;
      } else if (complete) {
        this.transaction(() => {
          if (changed) {
            this.db.run(
              `INSERT INTO task_record_details (task_id, error, kept_local) VALUES (?, ?, 1)
               ON CONFLICT(task_id) DO UPDATE SET error = excluded.error, kept_local = 1`,
              [id, "This task is no longer at your firm. It stays on this computer with your changes."],
            );
          } else {
            this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
          }
          // Its notes and files have no firm task to go to any more.
          this.db.run("DELETE FROM task_parts_outbox WHERE task_id = ?", [id]);
          this.db.run("DELETE FROM task_firm_copies WHERE task_id = ?", [id]);
        });
        done += 1;
      }
    }
    return done;
  }

  /**
   * The firm's tasks of the old task tables, once their records arrived: the
   * changes this computer had queued for them go on top (a title or
   * description merged with what the firm has, or kept for the member to
   * decide), and their notes and files into the parts queue. One the firm no
   * longer has after a whole read (`complete`) is forgotten when nothing of it
   * waited, and kept on this computer with a note why when something did.
   */
  async migrateFirm(complete: boolean, now: number = Date.now()): Promise<number> {
    if (this.scope === "local" || !this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")) return 0;
    const rows = this.db.all(
      `SELECT * FROM tasks t WHERE t.remote_org_id = ?
         AND NOT EXISTS (SELECT 1 FROM task_record_migration m WHERE m.item_id = t.id AND m.kind = 'task')`,
      [this.scope],
    );
    const outbox = this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_sync_outbox'") !== undefined;
    let done = 0;
    for (const row of rows) {
      const id = text(row.id);
      const ops = (outbox ? this.db.all("SELECT op_json FROM task_sync_outbox WHERE task_id = ? ORDER BY seq", [id]) : [])
        .flatMap((op) => {
          const parsed = oldOp(text(op.op_json));
          return parsed ? [parsed] : [];
        });
      if (row.remote_updated_at === null || row.remote_updated_at === undefined) {
        // Never reached the firm: it goes there now, once its project's record is there.
        const workspace = nullableText(this.db.get("SELECT project_id FROM task_projects WHERE task_id = ?", [id])?.project_id);
        if (workspace && !this.projectRecordOf(workspace)) continue;
        await this.migrateRow(row, this.scope);
        this.transaction(() => {
          for (const note of this.db.all("SELECT id FROM task_notes WHERE task_id = ? AND synced_at IS NULL ORDER BY created_at, id", [id])) {
            this.queuePart(id, "note", text(note.id), now);
          }
          for (const file of this.db.all("SELECT id FROM task_attachments WHERE task_id = ? AND cached = 1 AND synced_at IS NULL ORDER BY created_at, id", [id])) {
            this.queuePart(id, "attachment_add", text(file.id), now);
          }
        });
        done += 1;
        continue;
      }
      const record = this.findRecord(id);
      if (record) {
        this.transaction(() => {
          this.applyOldChanges(record, ops, now);
          this.db.run(
            `INSERT INTO task_record_details (task_id, created_by, submission_json) VALUES (?, ?, ?)
             ON CONFLICT(task_id) DO UPDATE SET submission_json = COALESCE(task_record_details.submission_json, excluded.submission_json)`,
            [id, nullableText(row.created_by_user_id), nullableText(row.submission_json)],
          );
          this.db.run("INSERT OR REPLACE INTO task_record_migration (item_id, kind, scope, state) VALUES (?, 'task', ?, 'done')", [id, this.scope]);
        });
        done += 1;
      } else if (complete && ops.length === 0) {
        this.db.run("INSERT OR REPLACE INTO task_record_migration (item_id, kind, scope, state) VALUES (?, 'task', ?, 'gone')", [id, this.scope]);
        done += 1;
      } else if (complete) {
        // What was changed here stays here, as this computer's own task.
        const previous = this.directory;
        this.directory = LOCAL_TASK_DIRECTORY;
        try {
          if (!this.findRecord(id)) await this.migrateRow(row, "local");
          const local = this.findRecord(id);
          if (local) this.transaction(() => this.applyOldChanges(local, ops, now));
        } finally {
          this.directory = previous;
        }
        this.db.run(
          `INSERT INTO task_record_details (task_id, error, kept_local) VALUES (?, ?, 1)
           ON CONFLICT(task_id) DO UPDATE SET error = excluded.error, kept_local = 1`,
          [id, "This task is no longer at your firm. It stays on this computer with your changes."],
        );
        this.db.run("INSERT OR REPLACE INTO task_record_migration (item_id, kind, scope, state) VALUES (?, 'task', ?, 'local')", [id, this.scope]);
        done += 1;
      }
    }
    return done;
  }

  /** Changes the old task sync had queued, on top of the task's record now. */
  private applyOldChanges(record: BackOfficeRecord, ops: OldTaskOp[], now: number): void {
    const values: Record<string, BackOfficeValue> = {};
    let archived: boolean | undefined;
    const conflicts: Omit<TaskTextConflict, "at">[] = [];
    for (const op of ops) {
      if (op.kind === "patch") {
        for (const [field, key] of [["title", "name"], ["description", "description"]] as const) {
          const mine = op.fields[field];
          if (typeof mine !== "string") continue;
          const theirs = text(values[key] ?? record.values[key]);
          const base = op.bases?.[field];
          const merged = base === undefined || base === theirs ? mine : mergeText(base, mine, theirs);
          if (merged === null) conflicts.push({ field, mine, theirs });
          else values[key] = key === "name" ? merged.slice(0, TASK_TITLE_MAX_CHARS) : merged.slice(0, TASK_DESCRIPTION_MAX_CHARS);
        }
        if (isTaskStatus(op.fields.status)) values.status = STATUS_LABEL[op.fields.status];
        if (isTaskPriority(op.fields.priority)) values.priority = PRIORITY_LABEL[op.fields.priority];
        if (op.fields.dueDate !== undefined) values.dueDate = epoch(op.fields.dueDate) === null ? null : op.fields.dueDate;
        if (Array.isArray(op.fields.tags)) values.tags = normalizeTaskTags(op.fields.tags.filter((tag): tag is string => typeof tag === "string"));
        if (op.fields.assigneeUserId !== undefined) values.assignee = op.fields.assigneeUserId ? this.memberContact(op.fields.assigneeUserId) : null;
      } else if (op.kind === "project") {
        values.project = this.placeIn(record.id, op.projectId);
      } else if (op.kind === "delete" || op.kind === "restore") {
        archived = op.kind === "delete";
      } else if (op.kind === "run_marker") {
        values.lastLocalRunAt = op.lastLocalRunAt;
      } else if (op.kind === "note") {
        this.queuePart(record.id, "note", op.noteId, now);
      } else if (op.kind === "attachment_add" || op.kind === "attachment_delete") {
        this.queuePart(record.id, op.kind, op.attachmentId, now);
      }
    }
    const changed = Object.keys(values).some((key) => JSON.stringify(record.values[key] ?? null) !== JSON.stringify(values[key] ?? null));
    if (changed || (archived !== undefined && archived !== Boolean(record.archivedAt))) {
      this.saveTask(record.id, values, { now, ...(archived === undefined ? {} : { archived }) });
    }
    if (conflicts.length) this.recordTextConflicts(record.id, conflicts, now);
  }

  /** The firm kept its text over a change made here (store.takeTextConflicts): the member decides. */
  noteTextConflicts(conflicts: { recordId: string; fieldId: string; mine: string; theirs: string }[], now: number = Date.now()): void {
    for (const conflict of conflicts) {
      const field = conflict.fieldId === "name" ? "title" : conflict.fieldId === "description" ? "description" : null;
      if (field && this.findRecord(conflict.recordId)) this.recordTextConflicts(conflict.recordId, [{ field, mine: conflict.mine, theirs: conflict.theirs }], now);
    }
  }

  /**
   * The tasks that changed since this computer last saw them, with what they
   * were then (null: not here before). The first look at a directory sees
   * everything as known: a backlog is no news. Marks them seen.
   */
  takeArrivals(): { before: Task | null; task: Task }[] {
    const flag = `seen:${this.scope}`;
    const first = !this.db.get("SELECT 1 FROM task_flags WHERE key = ?", [flag]);
    const rows = this.db.all(
      `SELECT r.data, d.seen_revision, d.seen_assignee FROM bo_records r LEFT JOIN task_record_details d ON d.task_id = r.id
       WHERE r.scope = ? AND r.object_id = 'tasks' AND (d.seen_revision IS NULL OR d.seen_revision <> json_extract(r.data, '$.revision'))`,
      [this.scope],
    );
    const records = rows.flatMap((row) => recordOf(row) ?? []);
    const tasks = this.toTasks(records);
    this.transaction(() => {
      for (const task of tasks) {
        const record = records.find((item) => item.id === task.id);
        this.db.run(
          `INSERT INTO task_record_details (task_id, seen_revision, seen_assignee) VALUES (?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET seen_revision = excluded.seen_revision, seen_assignee = excluded.seen_assignee`,
          [task.id, record?.revision ?? 0, task.assigneeUserId],
        );
      }
      this.db.run("INSERT OR IGNORE INTO task_flags (key, value) VALUES (?, '1')", [flag]);
    });
    if (first) return [];
    const seen = new Map(rows.map((row) => [recordOf(row)?.id, row]));
    return tasks.map((task) => {
      const row = seen.get(task.id);
      return { before: row?.seen_revision === null || row?.seen_revision === undefined ? null : { ...task, assigneeUserId: nullableText(row.seen_assignee) }, task };
    });
  }

  // --- The parts queue: notes and attachments for the firm -------------------

  /** The waiting parts of the directory, oldest first. */
  pendingParts(limit = 100): TaskPartChange[] {
    return this.db.all("SELECT * FROM task_parts_outbox WHERE scope = ? ORDER BY seq LIMIT ?", [this.scope, limit]).flatMap((row) => {
      const kind = row.kind;
      if (kind !== "note" && kind !== "attachment_add" && kind !== "attachment_delete") return [];
      return [{ seq: Number(row.seq), taskId: text(row.task_id), kind, partId: text(row.part_id), attempts: Number(row.attempts), lastError: nullableText(row.last_error) }];
    });
  }

  /** Whether the firm has the task's record yet (its create is not waiting any more). */
  atFirm(taskId: string): boolean {
    return this.scope !== "local" && Boolean(this.findRecord(taskId)) && !this.db.get(
      "SELECT 1 FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.id') = ? AND json_extract(data, '$.baseRevision') = 0",
      [this.scope, taskId],
    );
  }

  note(noteId: string): TaskNote | null {
    const row = this.db.get("SELECT task_id FROM task_notes WHERE id = ?", [noteId]);
    return row ? this.listNotes(text(row.task_id)).find((note) => note.id === noteId) ?? null : null;
  }

  /**
   * The firm took the part. What it holds of the task's notes or attachments
   * is unknown from here on (a colleague may have changed them meanwhile):
   * the next round reads them again.
   */
  completePart(part: TaskPartChange): void {
    this.db.run("DELETE FROM task_parts_outbox WHERE seq = ?", [part.seq]);
    this.db.run(
      `UPDATE task_record_details SET ${part.kind === "note" ? "notes_held" : "attachments_held"} = ${UNKNOWN_HELD} WHERE task_id = ?`,
      [part.taskId],
    );
  }

  failPart(seq: number, error: string): void {
    this.db.run("UPDATE task_parts_outbox SET attempts = attempts + 1, last_error = ? WHERE seq = ?", [error.slice(0, 500), seq]);
  }

  /** A part the firm will never take: it goes, and the task says why. */
  dropPart(part: TaskPartChange, error: string): void {
    this.transaction(() => {
      this.db.run("DELETE FROM task_parts_outbox WHERE seq = ?", [part.seq]);
      this.db.run(
        "INSERT INTO task_record_details (task_id, error) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET error = excluded.error",
        [part.taskId, error.slice(0, 500)],
      );
    });
  }

  /** The tasks whose notes or attachments at the firm differ from what this computer holds. */
  partsToFetch(): { taskId: string; notes: boolean; attachments: boolean; submission: boolean }[] {
    if (this.scope === "local") return [];
    return this.db.all(
      `SELECT r.id, json_extract(r.data, '$.values.noteCount') AS note_count, json_extract(r.data, '$.values.attachmentCount') AS attachment_count,
         json_extract(r.data, '$.values.origin') AS origin, d.notes_held, d.attachments_held, d.submission_json
       FROM bo_records r LEFT JOIN task_record_details d ON d.task_id = r.id WHERE r.scope = ? AND r.object_id = 'tasks'`,
      [this.scope],
    ).flatMap((row) => {
      const notes = (nullableNumber(row.note_count) ?? 0) !== (nullableNumber(row.notes_held) ?? 0);
      const attachments = (nullableNumber(row.attachment_count) ?? 0) !== (nullableNumber(row.attachments_held) ?? 0);
      const submission = row.origin === ORIGIN_LABEL.intake && row.submission_json === null;
      return notes || attachments || submission ? [{ taskId: text(row.id), notes, attachments, submission }] : [];
    });
  }

  /** The task's notes as the firm has them: kept by id, with what is only here. */
  applyNotes(taskId: string, notes: TaskNote[], now: number = Date.now()): void {
    const record = this.findRecord(taskId);
    if (!record) return;
    this.transaction(() => {
      for (const note of notes) {
        this.db.run(
          `INSERT INTO task_notes (id, task_id, body, source, author_user_id, author_name, author_email, created_at, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET author_name = excluded.author_name, author_email = excluded.author_email, synced_at = excluded.synced_at`,
          [note.id, taskId, note.body, note.source, note.authorUserId, note.authorName, note.authorEmail, epoch(note.createdAt) ?? now, now],
        );
      }
      this.db.run(
        "INSERT INTO task_record_details (task_id, notes_held) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET notes_held = excluded.notes_held",
        [taskId, nullableNumber(record.values.noteCount) ?? notes.length],
      );
    });
  }

  /**
   * The task's attachments as the firm has them: new ones listed (their bytes
   * come when one is opened), ones it no longer has gone — except one still
   * waiting to be uploaded.
   */
  async applyAttachments(taskId: string, attachments: Omit<TaskAttachment, "cached">[], now: number = Date.now()): Promise<void> {
    const record = this.findRecord(taskId);
    if (!record) return;
    const gone = this.transaction(() => {
      for (const attachment of attachments) {
        this.db.run(
          `INSERT INTO task_attachments (id, task_id, filename, content_type, size, cached, created_at, synced_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
           ON CONFLICT(id) DO UPDATE SET filename = excluded.filename, content_type = excluded.content_type, synced_at = excluded.synced_at`,
          [attachment.id, taskId, attachment.filename, attachment.contentType, attachment.size, now, now],
        );
      }
      const kept = new Set(attachments.map((attachment) => attachment.id));
      const waiting = new Set(this.db.all("SELECT part_id FROM task_parts_outbox WHERE task_id = ? AND kind = 'attachment_add'", [taskId]).map((row) => text(row.part_id)));
      const removed = this.db.all("SELECT id FROM task_attachments WHERE task_id = ?", [taskId]).map((row) => text(row.id)).filter((id) => !kept.has(id) && !waiting.has(id));
      for (const id of removed) this.db.run("DELETE FROM task_attachments WHERE id = ?", [id]);
      this.db.run(
        "INSERT INTO task_record_details (task_id, attachments_held) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET attachments_held = excluded.attachments_held",
        [taskId, nullableNumber(record.values.attachmentCount) ?? attachments.length],
      );
      return removed;
    });
    for (const id of gone) await rm(this.attachmentPath(taskId, id), { force: true });
  }

  /** The intake submission a task was filed from, fetched once (it never changes). */
  setSubmission(taskId: string, submission: unknown): void {
    this.db.run(
      "INSERT INTO task_record_details (task_id, submission_json) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET submission_json = excluded.submission_json",
      [taskId, JSON.stringify(submission ?? null)],
    );
  }

  /** The firm's tasks on this computer (what leaves with a sign-out). */
  firmTaskIds(orgId: string): string[] {
    return this.db.all("SELECT id FROM bo_records WHERE scope = ? AND object_id = 'tasks'", [orgId]).map((row) => text(row.id));
  }

  // --- Leaving a firm ---------------------------------------------------------

  /**
   * The firm's tasks left this computer (signed out): their notes, attachments
   * and files, waiting parts, notifications and the firm's member list go too.
   * Only the fact that a sign-out happened stays, so the pane can say so.
   */
  async forgetFirmParts(orgId: string, taskIds: string[], now: number = Date.now()): Promise<void> {
    await this.forgetParts(taskIds);
    this.transaction(() => {
      // A firm's task kept on this computer keeps its waiting parts: they go when it is back at its firm.
      this.db.run("DELETE FROM task_parts_outbox WHERE scope = ? AND task_id NOT IN (SELECT task_id FROM task_firm_copies)", [orgId]);
      this.db.run("DELETE FROM task_members WHERE org_id = ?", [orgId]);
      this.db.run("DELETE FROM task_flags WHERE key = ?", [`seen:${orgId}`]);
      this.db.run("INSERT OR REPLACE INTO task_flags (key, value) VALUES (?, ?)", [SIGNED_OUT_FLAG, String(now)]);
    });
  }

  /**
   * Erased tasks (docs/back-office.md, "Erase"): what this computer keeps beside their records goes, in the erase's
   * transaction (BackOfficeStore.onErase), and their row of the old task tables.
   */
  private forgetErasedRows(scope: string, id: string) {
    const tables = ["task_notes", "task_attachments", "task_notifications", "task_record_details", "task_projects", "task_text_conflicts", "task_parts_outbox", "task_sessions"];
    if (this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")) tables.push("tasks");
    if (!this.heldElsewhere(scope, id)) for (const table of tables) this.db.run(`DELETE FROM ${table} WHERE ${table === "tasks" ? "id" : "task_id"} = ?`, [id]);
  }
  /**
   * Whether another record lives under the id of a task erased in `scope`, in another directory, other than that task's
   * copy kept in `local` (task_firm_copies of `scope`). The rows and files beside a task know its id only, not its
   * directory: they then stay, as that record's.
   */
  private heldElsewhere(scope: string, id: string) {
    return Boolean(this.db.get(
      `SELECT 1 FROM bo_records r WHERE r.id = ?1 AND r.scope <> ?2 AND NOT EXISTS (SELECT 1 FROM bo_erasures e WHERE e.scope = r.scope AND e.id = r.id)
         AND NOT (r.scope = 'local' AND EXISTS (SELECT 1 FROM task_firm_copies c WHERE c.task_id = r.id AND c.org_id = ?2))`, [id, scope]));
  }
  /** A firm's task kept here whose record was erased: the copy and what this computer keeps of it go (its files at the next sweepErased). */
  private forgetKeptCopy(id: string) {
    this.transaction(() => {
      this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
      this.db.run("DELETE FROM task_firm_copies WHERE task_id = ?", [id]);
      this.forgetErasedRows(this.scope, id);
    });
  }
  /** The attachment files of erased tasks, after the erase; at a start, also what an interrupted erase left. */
  async sweepErased(): Promise<void> {
    const erased = this.db.all("SELECT scope, id FROM bo_erasures").map((row) => ({ scope: text(row.scope), id: text(row.id) })).filter(({ scope, id }) => !this.heldElsewhere(scope, id));
    const left = erased.filter(({ id }) => this.db.get("SELECT 1 FROM task_notes WHERE task_id = ? UNION ALL SELECT 1 FROM task_attachments WHERE task_id = ?", [id, id]));
    if (left.length) this.transaction(() => { for (const { scope, id } of left) this.forgetErasedRows(scope, id); });
    for (const { id } of erased) if (existsSync(join(this.filesDir, id))) await rm(join(this.filesDir, id), { recursive: true, force: true });
  }

  /** What this computer keeps beside the records of `taskIds`: notes, attachments and their files, notifications. */
  private async forgetParts(taskIds: string[]): Promise<void> {
    this.transaction(() => {
      for (const id of taskIds) {
        for (const table of ["task_notes", "task_attachments", "task_notifications", "task_record_details", "task_projects", "task_text_conflicts", "task_parts_outbox"]) {
          this.db.run(`DELETE FROM ${table} WHERE task_id = ?`, [id]);
        }
      }
    });
    for (const id of taskIds) await rm(join(this.filesDir, id), { recursive: true, force: true });
  }

  /**
   * Tasks seen here whose record went (the firm deleted it, or this member
   * may no longer see it): what this computer kept beside them goes too.
   */
  async forgetVanished(): Promise<number> {
    const gone = this.db.all(
      `SELECT d.task_id FROM task_record_details d WHERE d.seen_revision IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM bo_records r WHERE r.id = d.task_id AND r.object_id = 'tasks')`,
    ).map((row) => text(row.task_id));
    await this.forgetParts(gone);
    return gone.length;
  }

  /** Whether a sign-out happened and no firm has been synced since. */
  signedOutBefore(): boolean {
    return this.db.get("SELECT value FROM task_flags WHERE key = ?", [SIGNED_OUT_FLAG]) !== undefined;
  }

  /** A firm is synced again: the sign-out is history. */
  clearSignedOut(): void {
    this.db.run("DELETE FROM task_flags WHERE key = ?", [SIGNED_OUT_FLAG]);
  }

  /** Waiting changes of the directory's tasks: record changes and parts. */
  pendingCount(): number {
    if (this.scope === "local") {
      const held = this.db.get(
        `SELECT (SELECT COUNT(1) FROM task_firm_copies c JOIN bo_records r ON r.scope = 'local' AND r.id = c.task_id WHERE ${HELD_CHANGED})
         + (SELECT COUNT(1) FROM task_parts_outbox WHERE task_id IN (SELECT task_id FROM task_firm_copies)) AS n`,
      );
      return nullableNumber(held?.n) ?? 0;
    }
    const row = this.db.get(
      `SELECT (SELECT COUNT(1) FROM bo_outbox o JOIN bo_records r ON r.scope = o.scope AND r.id = json_extract(o.data, '$.data.id')
         WHERE o.scope = ? AND json_extract(o.data, '$.kind') = 'record' AND r.object_id = 'tasks')
       + (SELECT COUNT(1) FROM task_parts_outbox WHERE scope = ?) AS n`,
      [this.scope, this.scope],
    );
    return nullableNumber(row?.n) ?? 0;
  }

  // --- Moving tasks into records (the old task tables are only read) ---------

  /**
   * This computer's own tasks of the old task tables become records of the
   * `local` directory, once: the ones that never reached a firm. A task with
   * a firm copy waits for that firm (task-records.ts). Each step is guarded,
   * so an interrupted run goes on where it stopped and a second does nothing.
   */
  async migrateLocal(): Promise<number> {
    if (!this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")) return 0;
    const rows = this.db.all(
      `SELECT * FROM tasks t WHERE t.remote_org_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM task_record_migration m WHERE m.item_id = t.id AND m.kind = 'task') ORDER BY t.created_at, t.id`,
    );
    const previous = this.directory;
    this.directory = LOCAL_TASK_DIRECTORY;
    try {
      for (const row of rows) await this.migrateRow(row, "local");
    } finally {
      this.directory = previous;
    }
    return rows.length;
  }

  /**
   * One task of the old tables as a new record of the directory: same id, its
   * values, archived when it was in the trash. A description over the limit is
   * kept whole as an attachment. Nothing happens when the record exists.
   */
  async migrateRow(row: Row, scope: string, values: Record<string, BackOfficeValue> = {}): Promise<boolean> {
    const id = text(row.id);
    const description = text(row.description);
    const now = nullableNumber(row.updated_at) ?? Date.now();
    const overflow = description.length > TASK_DESCRIPTION_MAX_CHARS && !this.findRecord(id) && !this.getAttachment(id, fullDescriptionId(id));
    if (overflow) {
      await this.writeAttachment(id, fullDescriptionId(id), {
        filename: TASK_FULL_DESCRIPTION_FILENAME, contentType: "text/markdown", bytes: new TextEncoder().encode(description),
      }, now);
    }
    return this.transaction(() => {
      if (this.findRecord(id) || !isUuid(id)) {
        this.db.run("INSERT OR REPLACE INTO task_record_migration (item_id, kind, scope, state) VALUES (?, 'task', ?, ?)", [id, scope, isUuid(id) ? "done" : "skipped"]);
        return false;
      }
      const assignee = nullableText(row.assignee_user_id);
      const workspace = nullableText(this.db.get("SELECT project_id FROM task_projects WHERE task_id = ?", [id])?.project_id);
      const intake = toOrigin(row.origin) === "intake";
      this.saveTask(id, {
        name: text(row.title).trim().slice(0, TASK_TITLE_MAX_CHARS) || "Task",
        description: description.slice(0, TASK_DESCRIPTION_MAX_CHARS),
        status: STATUS_LABEL[toStatus(row.status)],
        priority: PRIORITY_LABEL[toPriority(row.priority)],
        dueDate: epoch(nullableText(row.due_date)) === null ? null : nullableText(row.due_date),
        assignee: assignee ? this.memberContact(assignee) : null,
        project: this.placeIn(id, workspace),
        tags: tagsFromJson(row.tags_json),
        origin: ORIGIN_LABEL[toOrigin(row.origin)],
        lastLocalRunAt: nullableText(row.last_local_run_at),
        ...(intake && scope === "local" ? {
          intakeEndpointId: nullableText(row.endpoint_id),
          intakeEndpointName: nullableText(row.endpoint_name),
          assignmentNote: nullableText(row.assignment_note),
          workflowHubItemId: nullableText(row.workflow_hub_item_id),
          workflowVersion: nullableNumber(row.workflow_version),
          cloudRunId: nullableText(row.cloud_run_id),
        } : {}),
        ...(this.scope === "local" ? this.partCounts(id) : {}),
        ...values,
      }, {
        now,
        createdAt: nullableNumber(row.created_at) ?? now,
        ...(row.deleted_at !== null && row.deleted_at !== undefined ? { archived: true } : {}),
      });
      this.db.run(
        `INSERT INTO task_record_details (task_id, created_by, submission_json) VALUES (?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET created_by = excluded.created_by, submission_json = COALESCE(excluded.submission_json, task_record_details.submission_json)`,
        [id, nullableText(row.created_by_user_id), nullableText(row.submission_json)],
      );
      this.db.run("INSERT OR REPLACE INTO task_record_migration (item_id, kind, scope, state) VALUES (?, 'task', ?, 'done')", [id, scope]);
      return true;
    });
  }
}

/** A change the old task sync had queued (task_sync_outbox), as far as it still matters. */
const OldTaskOpSchema = z.union([
  z.object({
    kind: z.literal("patch"),
    fields: z.object({
      title: z.unknown(), description: z.unknown(), status: z.unknown(), priority: z.unknown(),
      dueDate: z.string().nullable().optional(), assigneeUserId: z.string().nullable().optional(), tags: z.array(z.unknown()).optional(),
    }),
    bases: z.object({ title: z.string().optional(), description: z.string().optional() }).optional(),
  }),
  z.object({ kind: z.literal("project"), projectId: z.string().nullable() }),
  z.object({ kind: z.enum(["delete", "restore"]) }),
  z.object({ kind: z.literal("run_marker"), lastLocalRunAt: z.string().nullable() }),
  z.object({ kind: z.literal("note"), noteId: z.string() }),
  z.object({ kind: z.enum(["attachment_add", "attachment_delete"]), attachmentId: z.string() }),
]);

type OldTaskOp = z.infer<typeof OldTaskOpSchema>;

function oldOp(json: string): OldTaskOp | null {
  try {
    const parsed = OldTaskOpSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The task fields that go between this computer's directory and the firm's. */
const SHARED_TASK_FIELDS = ["name", "description", "status", "priority", "dueDate", "tags", "origin", "lastLocalRunAt"];
/** The firm's intake details, kept with a firm's task held on this computer. */
const INTAKE_TASK_FIELDS = ["intakeEndpointId", "intakeEndpointName", "assignmentNote", "workflowHubItemId", "workflowVersion", "cloudRunId"];
/** A firm's task kept here (task_firm_copies c, its local record r) that was changed here. */
const HELD_CHANGED = "(c.taken_revision < 0 OR json_extract(r.data, '$.revision') > c.taken_revision)";

/** What a computer holds of a task's notes or attachments at the firm, when it must read them again. */
const UNKNOWN_HELD = -1;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** The id of the attachment holding a long description in whole: the same for every run of the migration. */
function fullDescriptionId(taskId: string): string {
  const hex = createHash("sha256").update(JSON.stringify(["task-description", taskId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const storeByPath = new Map<string, Promise<TaskStore>>();

/**
 * Whether this machine has a runtime DB (and so maybe tasks) yet. Background
 * work that only reads tasks checks this first, so it never creates the file
 * (or its folders) where there is nothing to read.
 */
export function taskStoreAvailable(config: ServerConfig): boolean {
  return storeByPath.has(runtimeDbPath(config)) || existsSync(runtimeDbPath(config));
}

/** The machine's task store, opened once per runtime DB path. */
/** The task store of each open record store, for keepFirmTasks. */
const openStores = new WeakMap<BackOfficeStore, TaskStore>();
// Before the record store drops a firm's copy because sync is no longer allowed, its tasks stay here.
BackOfficeStore.beforeSuspend((records, scope) => {
  TaskStore.keepFirmTasks(records, scope);
});

export async function taskStore(config: ServerConfig): Promise<TaskStore> {
  const path = runtimeDbPath(config);
  let opened = storeByPath.get(path);
  if (!opened) {
    const dir = attachmentsDir(config);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const opening = TaskStore.open(path, dir, config);
    opened = opening;
    storeByPath.set(path, opening);
    void opening.catch(() => {
      if (storeByPath.get(path) === opening) storeByPath.delete(path);
    });
  }
  const store = await opened;
  await store.refreshWorkspaces(config);
  const connection = await readEigenweltConnection(config);
  store.useDirectory(taskDirectoryOf(connection, store));
  // Signed in while the firm's directory is not the task directory: the firm's old tasks stay in sight here.
  const orgId = signedInOrg(connection);
  if (orgId && store.scope === "local") await store.holdOldFirmTasks(orgId);
  return store;
}

/** The firm the connection is signed in to. */
export function signedInOrg(connection: EigenweltConnection): string | null {
  return (Boolean(connection.platformToken) || Boolean(connection.refreshToken)) ? connection.account?.orgId ?? null : null;
}

/**
 * Where tasks live on this computer: signed in, and this computer's copy of
 * the firm's model has tasks, the firm's directory; otherwise `local`.
 */
export function taskDirectoryOf(connection: EigenweltConnection, store: TaskStore, objectId = "tasks"): TaskDirectory {
  const account = connection.account;
  if (!account || !signedInOrg(connection) || !connection.platformURL || store.firmModel(account.orgId, objectId) !== "tasks") return LOCAL_TASK_DIRECTORY;
  const principalKey = backOfficePrincipalKey(connection.platformURL, account.orgId, account.userId);
  const cached = store.records.currentCachedActor(account.orgId);
  return {
    scope: account.orgId,
    actor: cached?.principalKey === principalKey ? cached : { userId: account.userId, principalKey, model: false, edit: false, finance: false },
  };
}
