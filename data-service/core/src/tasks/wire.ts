// The task wire shapes and the queries every task read is built from.
// Data side (data-service/core/README.md): names and visibility rules of
// intake addresses come from the directory relations, not from our tables.
//
// It owns the two pieces of query-building that MUST NOT be reimplemented per
// route — the visibility predicate and the priority ordering — because a route
// that gets either subtly wrong leaks a walled endpoint's work or sorts a
// partner's inbox backwards.

import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { and, type AnyColumn, asc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "../db/client.ts";
import { dataDirSubmissions, dataDirTaskSettings, dataDirTaskSources, dataDirUsers, intakeTaskNotes, intakeTasks } from "../db/schema.ts";
import { listAttachments } from "./attachment-storage.ts";
import { fullDescriptionId, TEXT_MAX } from "../back-office/task-records.ts";
import { taskProjectVisible } from "../projects/access.ts";
import { taskDueDateWire } from "./dates.ts";

// --- Enumerations (mirrors of the pg enums, as zod so they validate input) ---

export {
  DEFAULT_PRIORITY,
  PrioritySchema,
  TASK_NOTE_MAX_CHARS,
  TaskNoteSourceSchema,
  TaskOriginSchema,
  TaskStatusSchema,
  toPriority,
  type Priority,
} from "./schemas.ts";
import { TaskNoteSourceSchema, toPriority, type Priority } from "./schemas.ts";

/** Timestamps cross the wire as ISO-8601 (RESOLUTIONS §9 for dueDate). */
function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

// --- Task history -------------------------------------------------------------


export type IntakeTaskNoteWire = {
  id: string;
  body: string;
  /** "agent" when an agent wrote it for the author (the LegalWork task tools). */
  source: z.infer<typeof TaskNoteSourceSchema>;
  authorUserId: string;
  authorName: string | null;
  authorEmail: string | null;
  createdAt: string;
};

/**
 * A task's history, oldest first. The caller must already have passed the
 * task's visibility check: the notes are part of the task and are read with it,
 * never on their own.
 */
export async function loadTaskNotes(orgId: string, taskId: string): Promise<IntakeTaskNoteWire[]> {
  const rows = await db
    .select({
      id: intakeTaskNotes.id,
      body: intakeTaskNotes.body,
      source: intakeTaskNotes.source,
      authorUserId: intakeTaskNotes.authorUserId,
      authorName: dataDirUsers.name,
      authorEmail: dataDirUsers.email,
      createdAt: intakeTaskNotes.createdAt,
    })
    .from(intakeTaskNotes)
    .leftJoin(dataDirUsers, eq(dataDirUsers.userId, intakeTaskNotes.authorUserId))
    .where(and(eq(intakeTaskNotes.orgId, orgId), eq(intakeTaskNotes.taskId, taskId)))
    .orderBy(asc(intakeTaskNotes.createdAt), asc(intakeTaskNotes.id));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

/** The submission half of `GET /tasks/:id`, for every task of a page at once. */
export async function loadSubmissions(orgId: string, ids: string[]) {
  if (ids.length === 0) return new Map<string, unknown>();
  const rows = await db
    .select({
      id: dataDirSubmissions.id,
      channel: dataDirSubmissions.channel,
      senderEmail: dataDirSubmissions.senderEmail,
      authResults: dataDirSubmissions.authResults,
      rawPayload: dataDirSubmissions.rawPayload,
      decision: dataDirSubmissions.permissionDecision,
      reason: dataDirSubmissions.permissionReason,
      receivedAt: dataDirSubmissions.receivedAt,
    })
    .from(dataDirSubmissions)
    .where(and(eq(dataDirSubmissions.orgId, orgId), inArray(dataDirSubmissions.id, ids)));
  return new Map(rows.map((row) => [row.id, { ...row, receivedAt: row.receivedAt.toISOString() }]));
}

// --- Tasks ------------------------------------------------------------------

/**
 * THE VISIBILITY FILTER. Every task query passes through this, and it is a
 * WHERE clause on purpose: filtering after the fetch would mean a walled
 * endpoint's titles had already left the database, and one forgotten `.filter`
 * in a route would publish them.
 *
 * A task of a LegalWork project is seen by whoever may see the project (and
 * only while the project syncs its tasks) — admins included, no more and no
 * less. Any other task: an admin (browser session + org:admin — see
 * lib/intake-auth) sees it. Everyone else sees it when its rule says
 * "everyone" — the endpoint's rule for a task that arrived there, the firm's
 * `desktop_visibility` for one filed from LegalWork (no endpoint) — and
 * otherwise only when it is assigned to them or they filed it themselves: a
 * member's own task never disappears on them because they handed it on. A
 * withdrawn task is seen by no one.
 *
 * Expects the joins of `taskQuery()`.
 */
export function visibilityPredicate(caller: {
  orgId: string;
  userId: string;
  isAdmin: boolean;
}): SQL | undefined {
  return and(
    isNull(intakeTasks.withdrawnAt),
    or(
      and(isNotNull(intakeTasks.projectId), taskProjectVisible(caller)),
      and(
        isNull(intakeTasks.projectId),
        caller.isAdmin
          ? undefined
          : or(
              eq(dataDirTaskSources.visibility, "everyone"),
              and(
                isNull(intakeTasks.endpointId),
                // A firm that never saved its settings has no row, and the default applies.
                or(isNull(dataDirTaskSettings.orgId), eq(dataDirTaskSettings.desktopVisibility, "everyone")),
              ),
              eq(intakeTasks.assigneeUserId, caller.userId),
              eq(intakeTasks.createdByUserId, caller.userId),
            ),
      ),
    ),
  );
}

/**
 * The FROM every task read starts from: the task, its endpoint (absent for a
 * task filed from LegalWork, hence LEFT), the firm's settings (the desktop
 * visibility rule; absent until first saved) and the assignee's identity.
 * One place, so no route can forget the join the visibility filter reads.
 */
export function taskQuery() {
  return db
    .select(TASK_COLUMNS)
    .from(intakeTasks)
    .leftJoin(dataDirTaskSources, eq(dataDirTaskSources.endpointId, intakeTasks.endpointId))
    .leftJoin(dataDirTaskSettings, eq(dataDirTaskSettings.orgId, intakeTasks.orgId))
    .leftJoin(dataDirUsers, eq(dataDirUsers.userId, intakeTasks.assigneeUserId));
}

export const TaskSortSchema = z.enum(["created", "updated", "due", "priority"]);
export const SortOrderSchema = z.enum(["asc", "desc"]);
export type TaskSort = z.infer<typeof TaskSortSchema>;
export type SortOrder = z.infer<typeof SortOrderSchema>;

export const TASK_PAGE_DEFAULT = 50;
export const TASK_PAGE_MAX = 100;

/**
 * The ordering expression for one sort field, over a given alias of
 * intake_tasks (the keyset cursor compares a row against the same expression
 * computed for the cursor's own row).
 *
 * `priority` is NOT a numeric sort (RESOLUTIONS §9): the scale is 0 None,
 * 1 Urgent .. 4 Low, and the firm wants Urgent first with None LAST, so None
 * is ranked after Low instead of before Urgent.
 */
type SortableTask = {
  createdAt: AnyPgColumn;
  updatedAt: AnyPgColumn;
  dueDate: AnyPgColumn;
  dueDateDay: AnyPgColumn;
  priority: AnyPgColumn;
};

function sortExpression(table: SortableTask, sort: TaskSort): SQL {
  switch (sort) {
    case "created":
      return sql`${table.createdAt}`;
    case "updated":
      return sql`${table.updatedAt}`;
    case "due":
      return sql`coalesce(${table.dueDate}, ${table.dueDateDay}::timestamp, '9999-12-31T23:59:59.999Z')`;
    case "priority":
      return sql`case when ${table.priority} = 0 then 5 else ${table.priority} end`;
  }
}

export function taskOrderBy(sort: TaskSort, order: SortOrder): SQL[] {
  const expr = sortExpression(intakeTasks, sort);
  const direction = order === "asc" ? sql`asc` : sql`desc`;
  // id is the tiebreaker so the order is total: without it a page boundary
  // between two equal timestamps could repeat or skip a task.
  return [sql`${expr} ${direction}`, sql`${intakeTasks.id} ${direction}`];
}

/**
 * Keyset pagination. The cursor is just the last row's id: the bound is read
 * back from that row inside the query, which keeps the ordering expression and
 * the cursor comparison literally the same SQL and avoids round-tripping a
 * timestamp through a string. A cursor naming a row that is gone (or another
 * firm's) yields an empty page rather than an error — a deleted task must not
 * strand a paging client.
 */
/** The subquery alias; declared once so the FROM and the column references
 *  cannot drift apart. */
const CURSOR_ALIAS = "cursor_row";

export function cursorPredicate(
  orgId: string,
  cursorId: string,
  sort: TaskSort,
  order: SortOrder,
): SQL {
  const cursorRow = alias(intakeTasks, CURSOR_ALIAS);
  const operator = order === "asc" ? sql`>` : sql`<`;
  // The alias has to be spelled out in the FROM: embedding the aliased table
  // renders only its alias, which is a reference, not a declaration.
  return sql`(${sortExpression(intakeTasks, sort)}, ${intakeTasks.id}) ${operator} (select ${sortExpression(
    cursorRow,
    sort,
  )}, ${cursorRow.id} from ${intakeTasks} as ${sql.identifier(CURSOR_ALIAS)} where ${
    cursorRow.id
  } = ${cursorId} and ${cursorRow.orgId} = ${orgId})`;
}

/** Columns every task response is built from — the task plus the two names the
 *  contract denormalizes onto it. */
export const TASK_COLUMNS = {
  id: intakeTasks.id,
  origin: intakeTasks.origin,
  endpointId: intakeTasks.endpointId,
  endpointName: dataDirTaskSources.name,
  submissionId: intakeTasks.submissionId,
  title: intakeTasks.title,
  description: intakeTasks.description,
  status: intakeTasks.status,
  priority: intakeTasks.priority,
  tags: intakeTasks.tags,
  dueDate: intakeTasks.dueDate,
  dueDateDay: intakeTasks.dueDateDay,
  assigneeUserId: intakeTasks.assigneeUserId,
  assigneeName: dataDirUsers.name,
  createdByUserId: intakeTasks.createdByUserId,
  assignmentNote: intakeTasks.assignmentNote,
  workflowHubItemId: intakeTasks.workflowHubItemId,
  workflowVersion: intakeTasks.workflowVersion,
  cloudRunId: intakeTasks.cloudRunId,
  lastLocalRunAt: intakeTasks.lastLocalRunAt,
  fieldTimes: intakeTasks.fieldTimes,
  createdAt: intakeTasks.createdAt,
  updatedAt: intakeTasks.updatedAt,
  deletedAt: intakeTasks.deletedAt,
  projectId: intakeTasks.projectId,
} as const;

/**
 * The row shape of a `select(TASK_COLUMNS)`, derived from the columns
 * themselves — including their nullability, so a column that becomes nullable
 * surfaces here rather than as a null at runtime in a consumer. The endpoint's
 * name is the one column that reaches the row through a LEFT JOIN, so it is
 * nullable whatever its own definition says.
 */
type SelectedRow<T extends Record<string, AnyColumn>> = {
  -readonly [K in keyof T]: T[K]["_"]["notNull"] extends true
    ? T[K]["_"]["data"]
    : T[K]["_"]["data"] | null;
};

export type TaskColumnRow = Omit<SelectedRow<typeof TASK_COLUMNS>, "endpointName"> & {
  endpointName: string | null;
};

export type IntakeTaskWire = Omit<
  TaskColumnRow,
  "priority" | "dueDate" | "lastLocalRunAt" | "fieldTimes" | "createdAt" | "updatedAt" | "deletedAt"
> & {
  priority: Priority;
  dueDate: string | null;
  lastLocalRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  attachments: { id: string; filename: string; contentType: string; size: number }[];
};

/**
 * The task rows of one page, with their attachment metadata.
 *
 * The per-task lookup is deliberate: tasks/attachment-storage.ts is pinned as the
 * only module that may query intake_attachments (so the move to object storage
 * stays a one-file change), and it exposes listing by task. The page size is
 * capped at TASK_PAGE_MAX to keep that bounded, and each lookup is an
 * index-only hit on intake_attachments_task.
 */
export async function serializeTasks(rows: TaskColumnRow[]): Promise<IntakeTaskWire[]> {
  const attachments = await Promise.all(rows.map((row) => listAttachments(row.id)));
  return rows.map((row, index) => {
    // The per-field clocks are the sync's business, not the reader's.
    const { fieldTimes, ...task } = row;
    void fieldTimes;
    return {
      ...task,
      priority: toPriority(row.priority),
      dueDate: taskDueDateWire(row.dueDateDay, row.dueDate),
      lastLocalRunAt: iso(row.lastLocalRunAt),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: iso(row.deletedAt),
      // A description served whole needs no file with it (task-records.ts).
      attachments: attachments[index].filter((file) => row.description.length <= TEXT_MAX || file.id !== fullDescriptionId(row.id)).map((file) => ({
        id: file.id,
        filename: file.filename,
        contentType: file.contentType,
        size: file.size,
      })),
    };
  });
}

/**
 * One task by id before the firm's tasks are records (back-office/old-tasks.ts findTask),
 * visibility-filtered in SQL exactly like the list. Null covers
 * both "no such task" and "not yours to see": a walled task must not be
 * distinguishable from a missing one, or the id itself becomes the leak. A
 * task in the trash is still found — it is restored, and re-read, by id.
 */
export async function loadVisibleTask(
  caller: { orgId: string; userId: string; isAdmin: boolean },
  taskId: string,
): Promise<TaskColumnRow | null> {
  const [row] = await taskQuery()
    .where(
      and(
        eq(intakeTasks.orgId, caller.orgId),
        eq(intakeTasks.id, taskId),
        visibilityPredicate(caller),
      ),
    )
    .limit(1);
  return row ?? null;
}
