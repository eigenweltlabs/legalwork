import { TaskDueDateSchema } from "../../../../tasks/dates.ts";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../../db/client.ts";
import { dataDirSubmissions, intakeTaskNotes, intakeTasks } from "../../../../db/schema.ts";
import { loadVisibleProject, toScope } from "../../../../projects/wire.ts";
import { mergeText } from "../../../../projects/text-merge.ts";
import { withTenantRequest, resolveIntakeCaller, loadOrgMembers } from "../../../../host/index.ts";
import { changeContent, ensureProjectRecord } from "../../../../back-office/old-sync.ts";
import { archiveTask, editableTask, ensureTaskRow, findTask, OLD_TASKS, taskFieldTimes, writeTaskRecord } from "../../../../back-office/old-tasks.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../../http/errors.ts";
import { loadTaskNotes, serializeTasks } from "../../../../tasks/wire.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";
import { PrioritySchema, TASK_NOTE_MAX_CHARS, TaskNoteSourceSchema, TaskStatusSchema } from "../../../../tasks/schemas.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

/**
 * One task, with the submission it came from and its history.
 *
 * Visibility-filtered by findTask, which does not distinguish
 * "no such task" from "not yours to see" — a 404 either way, so a walled
 * endpoint's task ids cannot be probed for existence.
 */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");

    const task = (await findTask(caller, id))?.task;
    if (!task) throw new IntakeError(404, "not_found", "no such task");

    // The original message is the context for the work; someone who may see the
    // task may see what produced it. Absent for a hand-typed task, and for one
    // whose submission the retention purge has dropped.
    const [submission] =
      task.submissionId === null
        ? []
        : await db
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
            .where(
              and(
                eq(dataDirSubmissions.orgId, caller.orgId),
                eq(dataDirSubmissions.id, task.submissionId),
              ),
            )
            .limit(1);

    return intakeJson({
      task: (await serializeTasks([task]))[0],
      submission:
        submission === undefined
          ? null
          : { ...submission, receivedAt: submission.receivedAt.toISOString() },
      notes: await loadTaskNotes(caller.orgId, task.id),
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

/** The fields a patch may set, each with its own last-writer-wins clock. */
const EDITABLE_FIELDS = [
  "title",
  "description",
  "status",
  "priority",
  "dueDate",
  "assigneeUserId",
  "tags",
  "projectId",
] as const;
type EditableField = (typeof EDITABLE_FIELDS)[number];
/** Text a person writes: merged when two changed it, rather than one winning whole. */
type TextField = "title" | "description";
const isTextField = (field: EditableField): field is TextField => field === "title" || field === "description";

const PatchSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(100_000).optional(),
  status: TaskStatusSchema.optional(),
  assigneeUserId: z.string().min(1).max(255).nullable().optional(),
  priority: PrioritySchema.optional(),
  dueDate: TaskDueDateSchema.nullable().optional(),
  tags: z
    .array(z.string().trim().min(1).max(80))
    .max(20)
    .transform((tags) => [...new Map(tags.map((tag) => [tag.toLocaleLowerCase(), tag])).values()])
    .optional(),
  /**
   * When the client made this change. A desktop pushing an offline edit sends
   * it, and a field whose stored clock is newer keeps its value: the colleague
   * who changed it online meanwhile was later, so they win. Absent (a browser
   * edit, made against the live record) the patch always applies.
   */
  changedAt: z.iso.datetime().optional(),
  /**
   * The title and description this change started from. When the task no
   * longer has them (a colleague changed them meanwhile), the two changes are
   * merged, as LegalWork merges notes; where they cannot be (both changed the
   * same words), the colleague's text stays and the one sent comes back in
   * `conflicts`, for its sender to decide. Without them (older LegalWork, the
   * browser), the newer change wins, as for any field.
   */
  bases: z.object({ title: z.string().max(500).optional(), description: z.string().max(100_000).optional() }).optional(),
  /**
   * Appended to the task's history. It never touches assignment_note, which is
   * triage's reasoning and only triage writes.
   */
  note: z.string().trim().min(1).max(TASK_NOTE_MAX_CHARS).optional(),
  /** Whether a member wrote the note or an agent did for them. Default member. */
  noteSource: TaskNoteSourceSchema.optional(),
  /** The client's own id and time for the note, so a retried push appends it once. */
  noteId: UuidSchema.optional(),
  noteCreatedAt: z.iso.datetime().optional(),
  /** Stamped by the desktop app when a member runs the workflow locally. */
  lastLocalRunAt: z.iso.datetime().nullable().optional(),
  /** Moves the task into a LegalWork project (or out of one, with null). */
  projectId: UuidSchema.nullable().optional(),
});

/**
 * Update a task: its editable fields, the local-run stamp, and a note for
 * its history. The response names the fields that were `applied` — a desktop
 * whose stale offline edit lost to a newer one reads the task it gets back
 * rather than assuming its value stuck.
 *
 * Any member who can SEE the task may change it — the tasks are the firm's
 * shared work queue, and a per-field permission model would stop a colleague
 * picking something up while its assignee is away. The visibility filter is
 * what bounds this, and it is applied before the update, in SQL.
 */
async function PATCHWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");
    const body = parseOrThrow(PatchSchema, await readIntakeJson(req), "task patch");

    // One transaction, under the firm's Back Office lock: a note that lands without the change it describes (or
    // the other way round) would leave the history telling a different story, and once the
    // firm's tasks are records, the record changes with its row (back-office/old-tasks.ts).
    const { applied, conflicts } = await changeContent(caller, "tasks", OLD_TASKS, async (tx, model) => {
      const found = await editableTask(caller, id), { task } = found;

      if (body.assigneeUserId) {
        const members = await loadOrgMembers(caller.orgId);
        if (!members.some((member) => member.userId === body.assigneeUserId)) {
          throw new IntakeError(400, "invalid_request", "assignee is not a member of this firm");
        }
      }
      if (body.projectId) {
        const project = await loadVisibleProject(caller, body.projectId);
        if (project === null || !toScope(project.scope).tasks) {
          throw new IntakeError(404, "not_found", "no such project");
        }
        if (model) await ensureProjectRecord(tx, caller, model, project.id);
      }

      const now = new Date();
      const changedAt = body.changedAt === undefined ? null : new Date(body.changedAt);
      const stamp = (changedAt ?? now).toISOString();
      const fieldTimes = await taskFieldTimes(tx, caller.orgId, found, changedAt);
      const wins = (field: EditableField): boolean => {
        const current = fieldTimes[field];
        if (changedAt === null || current === undefined) return true;
        return changedAt.getTime() >= Date.parse(current);
      };
      // Text sent with what it started from: taken as is if nobody else changed
      // it since, merged if somebody did, and handed back if it cannot be.
      const text: Partial<Record<TextField, string>> = {};
      const conflicts: { field: TextField; mine: string; theirs: string }[] = [];
      for (const field of ["title", "description"] as const) {
        const mine = body[field];
        const base = body.bases?.[field];
        if (mine === undefined || base === undefined) continue;
        const theirs = task[field];
        const merged = theirs === base ? mine : mergeText(base, mine, theirs);
        if (merged === null || merged.trim() === "") conflicts.push({ field, mine, theirs });
        else text[field] = merged;
      }
      const applied: EditableField[] = [];
      const set: Partial<typeof intakeTasks.$inferInsert> = {};
      for (const field of EDITABLE_FIELDS) {
        if (body[field] === undefined) continue;
        const settled = isTextField(field) && body.bases?.[field] !== undefined;
        if (settled ? text[field] === undefined : !wins(field)) continue;
        applied.push(field);
        fieldTimes[field] = stamp;
      }
      if (applied.includes("title")) set.title = text.title ?? body.title;
      if (applied.includes("description")) set.description = text.description ?? body.description;
      if (applied.includes("status")) set.status = body.status;
      if (applied.includes("priority")) set.priority = body.priority;
      if (applied.includes("dueDate") && body.dueDate !== undefined) {
        set.dueDate = !body.dueDate || body.dueDate.length === 10 ? null : new Date(body.dueDate);
        set.dueDateDay = body.dueDate?.length === 10 ? body.dueDate : null;
      }
      if (applied.includes("assigneeUserId")) set.assigneeUserId = body.assigneeUserId;
      if (applied.includes("tags")) set.tags = body.tags;
      if (applied.includes("projectId")) set.projectId = body.projectId;

      const changed = applied.length > 0 || body.note !== undefined || body.lastLocalRunAt !== undefined;

      if (changed) {
        if (model) await ensureTaskRow(tx, caller.orgId, task);
        await tx
          .update(intakeTasks)
          .set({
            ...set,
            ...(applied.length === 0 ? {} : { fieldTimes }),
            ...(body.lastLocalRunAt === undefined
              ? {}
              : {
                  lastLocalRunAt: body.lastLocalRunAt === null ? null : new Date(body.lastLocalRunAt),
                  // The run itself stays on the member's machine; who and when is
                  // all the platform ever learns about it.
                  lastLocalRunByUserId: body.lastLocalRunAt === null ? null : caller.userId,
                }),
            updatedAt: now,
          })
          .where(and(eq(intakeTasks.id, task.id), eq(intakeTasks.orgId, caller.orgId)));
      }

      if (body.note !== undefined) {
        await tx
          .insert(intakeTaskNotes)
          .values({
            ...(body.noteId === undefined ? {} : { id: body.noteId }),
            orgId: caller.orgId,
            taskId: task.id,
            authorUserId: caller.userId,
            source: body.noteSource ?? "member",
            body: body.note,
            ...(body.noteCreatedAt === undefined ? {} : { createdAt: new Date(body.noteCreatedAt) }),
          })
          // The same note pushed twice (a retry after a lost answer) is one entry.
          .onConflictDoNothing();
      }
      if (model) await writeTaskRecord(tx, caller.orgId, model, found, { ...set, ...(body.lastLocalRunAt === undefined ? {} : { lastLocalRunAt: body.lastLocalRunAt === null ? null : new Date(body.lastLocalRunAt) }) });
      return { applied, conflicts };
    });

    const updated = await findTask(caller, id);
    // Reassigning a walled task away from yourself is a legitimate act that
    // ends your own access to it, so the row may be gone from under the filter.
    return intakeJson({
      task: updated === null ? null : (await serializeTasks([updated.task]))[0],
      applied,
      conflicts,
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

/**
 * Move a task to the trash. Soft: the row stays, marked, and comes back with
 * POST /tasks/:id/restore — an agent may delete a task from LegalWork, so a
 * mistake has to be undoable, and the deletion has to reach every synced
 * machine as a change rather than as a row that vanished.
 */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");

    await archiveTask(caller, id, new Date());
    const updated = await findTask(caller, id);
    return intakeJson({ task: updated === null ? null : (await serializeTasks([updated.task]))[0] });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PATCH = withTenantRequest(PATCHWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
