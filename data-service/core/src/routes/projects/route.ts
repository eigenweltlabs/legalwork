import { ProjectRemoteSchema } from "../../projects/remote-config.ts";
import { and, asc, eq, gt, not, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../db/client.ts";
import { projectMembers, projects } from "../../db/schema.ts";
import { projectVisible } from "../../projects/access.ts";
import { changeProjectSharing, recordFirst, withRecordSharing } from "../../projects/record-sharing.ts";
import { recordNewProject } from "../../back-office/old-sync.ts";
import { shareProjectItems, shareProjectTasks } from "../../back-office/task-records.ts";
import { ProjectMembersSchema, ProjectRoleSchema, requestedMembers } from "../../projects/sharing.ts";
import {
  assertProjectSharing,
  assertProjectSync,
  checkedMemberIds,
  loadVisibleProject,
  MemberIdsSchema,
  PROJECT_FIELDS_MAX,
  ProjectAccessSchema,
  ProjectFieldSchema,
  ProjectNameSchema,
  ProjectPersonalizationSchema,
  ProjectScopeSchema,
  serializeProjects,
} from "../../projects/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../http/request.ts";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 100;

const QuerySchema = z.object({
  /** Only projects changed after this moment — the desktop sync's delta pull. */
  updatedSince: z.iso.datetime().nullable(),
  cursor: UuidSchema.nullable(),
});

/**
 * The projects the caller may see, ALWAYS access-filtered in SQL, oldest
 * change first so a delta pull can resume from the last one it took.
 *
 * With `updatedSince` the answer also names, as `hidden`, projects that
 * changed in the window but are not visible to the caller any more: their
 * owner stopped syncing them, or took the caller off them. A machine that
 * kept a copy drops it on that signal.
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    await assertProjectSync(caller);
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(
      QuerySchema,
      { updatedSince: params.get("updatedSince"), cursor: params.get("cursor") },
      "query",
    );
    const since = query.updatedSince === null ? null : new Date(query.updatedSince);

    const rows = await db
      .select()
      .from(projects)
      .where(
        and(
          projectVisible(caller),
          since === null ? undefined : gt(projects.updatedAt, since),
          query.cursor === null
            ? undefined
            : sql`(${projects.updatedAt}, ${projects.id}) > (select p.updated_at, p.id from ${projects} as p where p.id = ${query.cursor} and p.org_id = ${caller.orgId} and p.kind = 'project')`,
        ),
      )
      .orderBy(asc(projects.updatedAt), asc(projects.id))
      .limit(PAGE_SIZE + 1);
    const page = rows.slice(0, PAGE_SIZE);

    let hidden: string[] | undefined;
    if (since !== null && query.cursor === null) {
      const gone = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.orgId, caller.orgId),
            eq(projects.kind, "project"),
            gt(projects.updatedAt, since),
            not(sql`coalesce(${projectVisible(caller)}, false)`),
          ),
        );
      hidden = gone.map((row) => row.id);
    }

    return intakeJson({
      projects: await serializeProjects(page, caller),
      nextCursor: rows.length > PAGE_SIZE ? (page[page.length - 1]?.id ?? null) : null,
      ...(hidden === undefined ? {} : { hidden }),
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

const CreateSchema = z.object({
  /** The id the desktop minted, so a retried create is the same project. */
  id: UuidSchema,
  name: ProjectNameSchema,
  remote: ProjectRemoteSchema.optional(),
  fields: z.array(ProjectFieldSchema).max(PROJECT_FIELDS_MAX).default([]),
  personalizationPrompt: ProjectPersonalizationSchema.optional(),
  scope: ProjectScopeSchema,
  access: ProjectAccessSchema,
  orgRole: ProjectRoleSchema.default("editor"),
  memberIds: MemberIdsSchema.default([]),
  members: ProjectMembersSchema.optional(),
  /** 2: a record with folder connections; set here, never changed. */
  layout: z.literal(2).nullable().optional(),
});

/**
 * The owner turns on sync for a project that so far lived on their machine.
 * The same id again is the same project: answered as it stands (a retried
 * push), or — when its owner stopped syncing it before — started afresh.
 * A project whose record came first (a matter's automatic project) may also be
 * made by whoever may edit the record, for its owner (recordFirst).
 */
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await assertProjectSync(caller);
    const body = parseOrThrow(CreateSchema, await readIntakeJson(req), "project");
    const members = await requestedMembers(caller.orgId, caller.userId, body) ?? [];

    const [existing] = await db.select().from(projects).where(eq(projects.id, body.id)).limit(1);
    if (existing && existing.kind !== "project") throw new IntakeError(409, "duplicate", "that project id is taken");
    if (existing && (existing.orgId !== caller.orgId || existing.deletedAt === null)) {
      const visible = existing.orgId === caller.orgId ? await loadVisibleProject(caller, existing.id) : null;
      if (visible === null) throw new IntakeError(409, "duplicate", "that project id is taken");
      return intakeJson({ project: (await serializeProjects([visible], caller))[0] });
    }
    if (existing && existing.ownerUserId !== caller.userId) {
      throw new IntakeError(409, "duplicate", "that project id is taken");
    }
    await assertProjectSharing(caller.orgId, true);

    const now = new Date();
    if (body.remote?.folders.some((folder) => folder.organizationId && folder.organizationId !== caller.orgId))
      throw new IntakeError(400, "invalid_request", "folder connections must belong to this firm");
    const stamp = now.toISOString();
    const values = {
      name: body.name,
      remoteConfig: body.remote ?? null,
      fields: body.scope.metadata ? body.fields : [],
      personalizationPrompt: body.scope.metadata ? body.personalizationPrompt ?? null : null,
      scope: body.scope,
      access: body.access,
      orgRole: body.orgRole,
      layout: body.layout ?? null,
      fieldTimes: Object.fromEntries([
        ["name", stamp],
        ["remote", stamp],
        ["fieldOrder", stamp],
        ...(body.scope.metadata && body.personalizationPrompt !== undefined ? [["personalization", stamp]] : []),
        ...body.fields.map((field) => [`field:${field.id}`, stamp]),
      ]),
      deletedAt: null,
      updatedAt: now,
    };
    // A record of the project made first takes the sharing given here (projects/record-sharing.ts).
    await db.transaction((tx) => changeProjectSharing(tx, caller, body.id, async () => {
      if (existing) {
        await tx.update(projects).set(values).where(eq(projects.id, existing.id));
        await tx.delete(projectMembers).where(eq(projectMembers.projectId, existing.id));
      } else {
        // Its record first (a matter's automatic project): opened by a colleague, it is the record's owner's.
        const first = await recordFirst(tx, caller, body.id);
        // What its record shares, set there before it came here, wins over this computer's defaults.
        const scope = first?.record.sharing?.scope;
        const [inserted] = await tx.insert(projects).values({
          id: body.id,
          orgId: caller.orgId,
          ownerUserId: first?.forOwner ? first.record.ownerId : caller.userId,
          createdAt: now,
          ...values,
          ...(scope ? { scope } : {}),
        }).onConflictDoNothing({ target: projects.id }).returning();
        // Opened twice at once: the one made first. A colliding ID can be hidden by RLS; do not read it with service privileges.
        if (!inserted && first) return;
        if (!inserted) throw new IntakeError(409, "duplicate", "that project id is taken");
        if (first?.forOwner) return withRecordSharing(tx, caller.orgId, inserted, first.record);
      }
      if (members.length > 0) await tx.insert(projectMembers).values(members.map((member) => ({ projectId: body.id, ...member })));
    }));

    await recordNewProject(caller, body.id);
    // Task, calendar entry, note and review records naming it follow it now if it shares them (task-records.ts).
    await shareProjectTasks(caller, body.id);
    await shareProjectTasks(caller, body.id, "calendarEntries");
    await shareProjectItems(caller, body.id);
    const created = await loadVisibleProject(caller, body.id);
    if (created === null) throw new IntakeError(404, "not_found", "no such project");
    return intakeJson({ project: (await serializeProjects([created], caller))[0] }, existing ? 200 : 201);
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
