import { TaskDueDateSchema } from "../../../tasks/dates.ts";
import { and, eq, gt, isNotNull, isNull, not, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../db/client.ts";
import { dataDirTaskSources, intakeTasks } from "../../../db/schema.ts";
import { loadVisibleProject, toScope } from "../../../projects/wire.ts";
import { withTenantRequest, resolveIntakeCaller, loadOrgMembers } from "../../../host/index.ts";
import { changeContent, ensureProjectRecord } from "../../../back-office/old-sync.ts";
import { fileTaskRecord, findTask, hiddenTaskRecords, listTaskRecords, OLD_TASKS, writeTaskRecord } from "../../../back-office/old-tasks.ts";
import { recordsById } from "../../../back-office/sync-page.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { cursorPredicate, loadSubmissions, loadTaskNotes, serializeTasks, SortOrderSchema, TASK_PAGE_DEFAULT, TASK_PAGE_MAX, TaskSortSchema, taskOrderBy, taskQuery, visibilityPredicate, type IntakeTaskWire } from "../../../tasks/wire.ts";
import { DEFAULT_PRIORITY, PrioritySchema, TaskStatusSchema } from "../../../tasks/schemas.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../http/request.ts";

export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  assignee: z.string().min(1).max(255).nullable(),
  status: TaskStatusSchema.nullable(),
  endpointId: UuidSchema.nullable(),
  tag: z.string().trim().min(1).max(80).nullable(),
  sort: TaskSortSchema.default("created"),
  order: SortOrderSchema.optional(),
  limit: z.coerce.number().int().min(1).max(TASK_PAGE_MAX).default(TASK_PAGE_DEFAULT),
  cursor: UuidSchema.nullable(),
  /** Only tasks changed after this moment — the desktop sync's delta pull. */
  updatedSince: z.iso.datetime().nullable(),
  /** Live tasks by default; "only" is the trash, "include" both. */
  deleted: z.enum(["only", "include"]).nullable(),
  /** Comma list of extras per task: `notes`, `submission`. The sync asks for
   *  both so one page carries the whole task rather than a fetch per row. */
  include: z.string().max(100).nullable(),
});

/**
 * The firm's tasks, ALWAYS visibility-filtered.
 *
 * The filter is `visibilityPredicate` in the WHERE clause, not a pass over the
 * result: a task on an `assignee_and_admins` endpoint is never fetched for
 * someone who may not see it, so no later mistake can publish it.
 *
 * With `updatedSince` the answer also names, as `hidden`, the ids of tasks
 * that changed in the window but are NOT visible to the caller — a task
 * handed away on a walled endpoint, say. A machine that mirrored the task
 * earlier drops it on that signal; ids alone say nothing about the task.
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(
      QuerySchema,
      {
        assignee: params.get("assignee"),
        status: params.get("status"),
        endpointId: params.get("endpointId"),
        tag: params.get("tag"),
        ...(params.get("sort") === null ? {} : { sort: params.get("sort") }),
        ...(params.get("order") === null ? {} : { order: params.get("order") }),
        ...(params.get("limit") === null ? {} : { limit: params.get("limit") }),
        cursor: params.get("cursor"),
        updatedSince: params.get("updatedSince"),
        deleted: params.get("deleted"),
        include: params.get("include"),
      },
      "query",
    );
    const order = query.order ?? (query.sort === "priority" || query.sort === "due" ? "asc" : "desc");
    const since = query.updatedSince === null ? null : new Date(query.updatedSince);
    const includes = new Set((query.include ?? "").split(",").map((entry) => entry.trim()));

    // Once the firm's tasks are records, those the caller reads (back-office/old-tasks.ts).
    const records = await listTaskRecords(caller, query, order, since);
    const rows = records ?? await taskQuery()
      .where(
        and(
          eq(intakeTasks.orgId, caller.orgId),
          visibilityPredicate(caller),
          query.deleted === "include"
            ? undefined
            : query.deleted === "only"
              ? isNotNull(intakeTasks.deletedAt)
              : isNull(intakeTasks.deletedAt),
          since === null ? undefined : gt(intakeTasks.updatedAt, since),
          query.assignee === null ? undefined : eq(intakeTasks.assigneeUserId, query.assignee),
          query.status === null ? undefined : eq(intakeTasks.status, query.status),
          query.endpointId === null ? undefined : eq(intakeTasks.endpointId, query.endpointId),
          query.tag === null ? undefined : sql`${intakeTasks.tags} @> ${JSON.stringify([query.tag])}::jsonb`,
          query.cursor === null
            ? undefined
            : cursorPredicate(caller.orgId, query.cursor, query.sort, order),
        ),
      )
      .orderBy(...taskOrderBy(query.sort, order))
      // One extra row answers "is there a next page?" without a second count.
      .limit(query.limit + 1);

    const page = rows.slice(0, query.limit);
    const tasks: (IntakeTaskWire & { notes?: unknown; submission?: unknown })[] = await serializeTasks(page);
    if (includes.has("notes")) {
      const notes = await Promise.all(page.map((row) => loadTaskNotes(caller.orgId, row.id)));
      tasks.forEach((task, index) => {
        task.notes = notes[index];
      });
    }
    if (includes.has("submission")) {
      const submissions = await loadSubmissions(
        caller.orgId,
        page.flatMap((row) => (row.submissionId === null ? [] : [row.submissionId])),
      );
      tasks.forEach((task, index) => {
        const submissionId = page[index].submissionId;
        task.submission = submissionId === null ? null : (submissions.get(submissionId) ?? null);
      });
    }

    let hidden: string[] | undefined;
    const visibility = visibilityPredicate(caller);
    if (since !== null && query.cursor === null && records) hidden = await hiddenTaskRecords(caller, since) ?? [];
    else if (since !== null && query.cursor === null && visibility !== undefined) {
      const rows = await taskQuery().where(
        and(
          eq(intakeTasks.orgId, caller.orgId),
          gt(intakeTasks.updatedAt, since),
          // A NULL verdict (no endpoint row to read a rule from) must count as
          // "not visible", which a bare NOT would turn into "unknown" and drop.
          not(sql`coalesce(${visibility}, false)`),
        ),
      );
      hidden = rows.map((row) => row.id);
    }

    return intakeJson({
      tasks,
      nextCursor: rows.length > query.limit ? (page[page.length - 1]?.id ?? null) : null,
      ...(hidden === undefined ? {} : { hidden }),
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

const TagsSchema = z
  .array(z.string().trim().min(1).max(80))
  .max(20)
  .transform((tags) => [...new Map(tags.map((tag) => [tag.toLocaleLowerCase(), tag])).values()]);

const CreateSchema = z.object({
  /** The client's own id, so a retried create is the same task, never a second one. */
  id: UuidSchema.optional(),
  /** Files the task on an endpoint (a hand-typed intake task); absent for a
   *  task filed from LegalWork, which has no address to arrive at. */
  endpointId: UuidSchema.optional(),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(100_000).optional(),
  priority: PrioritySchema.optional(),
  dueDate: TaskDueDateSchema.nullable().optional(),
  assigneeUserId: z.string().min(1).max(255).nullable().optional(),
  tags: TagsSchema.optional(),
  /** When the task was filed on the client, for one created offline and pushed later. */
  createdAt: z.iso.datetime().optional(),
  /** The LegalWork project it belongs to; its access then decides who sees the task. */
  projectId: UuidSchema.nullable().optional(),
});

/** The furthest ahead of our clock a client's "created at" may sit before it is
 *  taken for a broken clock and replaced by ours. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * A task a member filed themselves. On an endpoint it is the "someone rang,
 * this needs doing" case: no submission, the endpoint's initial status and
 * visibility. Without one it came from LegalWork (origin `desktop`), where it
 * already exists under the id sent here — so the same id is accepted again
 * with a 200 and the task as it is, and the desktop's push can be retried
 * without ever filing twice. A task its creator withdrew into a local
 * project comes back under its id when it is shared again.
 */
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const body = parseOrThrow(CreateSchema, await readIntakeJson(req), "task");

    // Under the firm's Back Office lock: once its tasks are records, the task becomes one (back-office/old-tasks.ts).
    const { id, status } = await changeContent(caller, "tasks", OLD_TASKS, async (tx, model) => {
      const [record] = model && body.id !== undefined ? await recordsById(tx, caller.orgId, [body.id]) : [];
      let revive = false;
      if (body.id !== undefined) {
        const [existing] = await db
          .select({
            id: intakeTasks.id,
            origin: intakeTasks.origin,
            createdByUserId: intakeTasks.createdByUserId,
            withdrawnAt: intakeTasks.withdrawnAt,
          })
          .from(intakeTasks)
          .where(and(eq(intakeTasks.orgId, caller.orgId), eq(intakeTasks.id, body.id)))
          .limit(1);
        revive =
          existing !== undefined &&
          existing.withdrawnAt !== null &&
          existing.origin === "desktop" &&
          existing.createdByUserId === caller.userId &&
          (record === undefined || record.ownerId === caller.userId);
        if ((existing || record) && !revive) return { id: body.id, status: 200 };
      }

      if (body.projectId) {
        const project = await loadVisibleProject(caller, body.projectId);
        if (project === null || !toScope(project.scope).tasks) {
          throw new IntakeError(404, "not_found", "no such project");
        }
        if (model) await ensureProjectRecord(tx, caller, model, project.id);
      }

      let endpoint: { id: string; initialStatus: typeof intakeTasks.$inferInsert.status } | null = null;
      if (body.endpointId !== undefined) {
        const [source] = await db
          .select({ id: dataDirTaskSources.endpointId, initialStatus: dataDirTaskSources.initialStatus })
          .from(dataDirTaskSources)
          .where(and(eq(dataDirTaskSources.orgId, caller.orgId), eq(dataDirTaskSources.endpointId, body.endpointId)))
          .limit(1);
        if (!source) throw new IntakeError(404, "not_found", "no such endpoint");
        endpoint = source;
      }

      if (body.assigneeUserId) {
        const members = await loadOrgMembers(caller.orgId);
        if (!members.some((member) => member.userId === body.assigneeUserId)) {
          throw new IntakeError(400, "invalid_request", "assignee is not a member of this firm");
        }
      }

      const now = new Date();
      const requested = body.createdAt === undefined ? null : new Date(body.createdAt);
      const createdAt = requested !== null && requested.getTime() <= now.getTime() + CLOCK_SKEW_MS ? requested : now;
      const stamp = createdAt.toISOString();
      const values: Omit<typeof intakeTasks.$inferInsert, "id" | "orgId"> = {
        endpointId: endpoint?.id ?? null,
        origin: endpoint === null ? "desktop" : "intake",
        title: body.title,
        description: body.description ?? "",
        status: endpoint?.initialStatus ?? "open",
        priority: body.priority ?? DEFAULT_PRIORITY,
        tags: body.tags ?? [],
        dueDate: !body.dueDate || body.dueDate.length === 10 ? null : new Date(body.dueDate),
        dueDateDay: body.dueDate?.length === 10 ? body.dueDate : null,
        assigneeUserId: body.assigneeUserId ?? null,
        createdByUserId: caller.userId,
        assignmentNote: endpoint === null ? null : `Created by ${caller.userId}.`,
        // Every editable field was set at creation: an offline edit older than
        // that (impossible, but a clock can lie) must not win over it.
        fieldTimes: {
          title: stamp,
          description: stamp,
          status: stamp,
          priority: stamp,
          tags: stamp,
          dueDate: stamp,
          assigneeUserId: stamp,
          projectId: stamp,
        },
        projectId: body.projectId ?? null,
        withdrawnAt: null,
        createdAt,
        updatedAt: now,
      };
      const [created] =
        revive && body.id !== undefined
          ? await db
              .update(intakeTasks)
              .set(values)
              .where(and(eq(intakeTasks.orgId, caller.orgId), eq(intakeTasks.id, body.id)))
              .returning({ id: intakeTasks.id })
          : await db
              .insert(intakeTasks)
              .values({ ...(body.id === undefined ? {} : { id: body.id }), orgId: caller.orgId, ...values })
              .returning({ id: intakeTasks.id });

      if (model && record) {
        const [task] = await taskQuery().where(eq(intakeTasks.id, created.id));
        await writeTaskRecord(tx, caller.orgId, model, { task, record, role: "manage" }, { ...values, deletedAt: task.deletedAt }, "new");
      } else if (model) await fileTaskRecord(tx, caller.orgId, model, created.id);
      return { id: created.id, status: revive ? 200 : 201 };
    });

    // Read it back through the visibility filter: a member who files a task on
    // a walled endpoint and does not assign it to themselves genuinely cannot
    // see it afterwards, and the response must say so rather than pretend.
    const found = await findTask(caller, id);
    return intakeJson({ task: found === null ? null : (await serializeTasks([found.task]))[0], id }, status);
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
