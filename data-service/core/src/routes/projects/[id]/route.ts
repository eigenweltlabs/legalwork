import { projectFieldIdSchema } from "../../../contract/index.ts";
import { ProjectRemoteSchema } from "../../../projects/remote-config.ts";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../db/client.ts";
import { calendarReminders, projectCalendarHistory, projectCalendars, projectMembers, projects } from "../../../db/schema.ts";
import { dropProjectFiles, nextFileSeq } from "../../../projects/storage.ts";
import { requireRole } from "../../../projects/access.ts";
import { changeProjectSharing } from "../../../projects/record-sharing.ts";
import { shareProjectItems, shareProjectTasks } from "../../../back-office/task-records.ts";
import { ProjectMembersSchema, ProjectRoleSchema, replaceMembers, requestedMembers } from "../../../projects/sharing.ts";
import {
  assertProjectSharing,
  assertProjectSync,
  dropUnreviewedDocuments,
  fileCategory,
  loadVisibleProject,
  MemberIdsSchema,
  PROJECT_FIELDS_MAX,
  ProjectAccessSchema,
  ProjectFieldSchema,
  ProjectNameSchema,
  ProjectPersonalizationSchema,
  ProjectScopeSchema,
  serializeProjects,
  toFields,
  toScope,
  touchProject,
  withdrawProjectTasks,
} from "../../../projects/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../http/request.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

const FieldIdSchema = projectFieldIdSchema;

const PatchSchema = z
  .object({
    name: ProjectNameSchema.optional(),
    personalizationPrompt: ProjectPersonalizationSchema.optional(),
    remote: ProjectRemoteSchema.optional(),
    /** Per detail: its new definition and value, or null when it was removed. */
    fieldChanges: z
      .array(z.object({ id: FieldIdSchema, field: ProjectFieldSchema.nullable() }))
      .max(PROJECT_FIELDS_MAX * 2)
      .optional(),
    fieldOrder: z.array(FieldIdSchema).max(PROJECT_FIELDS_MAX).optional(),
    /**
     * When the member made the change. Each key (the name, the order, each
     * detail) takes it only when nothing newer set it since — the colleague who
     * changed it meanwhile was later, and wins.
     */
    changedAt: z.iso.datetime().optional(),
    // A manager's: who has access, with which role.
    access: ProjectAccessSchema.optional(),
    orgRole: ProjectRoleSchema.optional(),
    memberIds: MemberIdsSchema.optional(),
    members: ProjectMembersSchema.optional(),
    // The owner's alone.
    scope: ProjectScopeSchema.optional(),
  })
  .refine(
    (body) => (body.fieldChanges ?? []).every((change) => change.field === null || change.field.id === change.id),
    "a field change must name the field it carries",
  );

/**
 * Change a project. Its editors may rename it and edit its details; who has
 * access is its managers' to change, or a firm admin's who can see it (as for
 * every Back Office record); what it syncs is its owner's. The answer
 * names what was `applied`, so a machine whose offline edit lost reads the
 * project it gets back rather than assuming its value stuck.
 */
async function PATCHWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await assertProjectSync(caller);
    const id = parseOrThrow(UuidSchema, (await params).id, "project id");
    const rawBody = await readIntakeJson(req);
    const body = parseOrThrow(PatchSchema, rawBody, "project patch");

    const project = await loadVisibleProject(caller, id);
    if (project === null) throw new IntakeError(404, "not_found", "no such project");
    const sharing = body.access !== undefined || body.orgRole !== undefined || body.memberIds !== undefined || body.members !== undefined;
    const settings = sharing || body.scope !== undefined;
    if (body.scope !== undefined && project.ownerUserId !== caller.userId) {
      throw new IntakeError(403, "forbidden", "only the project's owner changes what it syncs");
    }
    const edits = !settings || [body.name, body.personalizationPrompt, body.remote, body.fieldChanges, body.fieldOrder].some((value) => value !== undefined);
    if (sharing && caller.orgRole !== "org:admin") await requireRole(caller, project.id, "manager", "this project");
    if (edits) await requireRole(caller, project.id, "editor", "this project");
    const current = new Map((await db.select().from(projectMembers).where(eq(projectMembers.projectId, project.id))).map((row) => [row.userId, row.role]));
    const members = await requestedMembers(caller.orgId, project.ownerUserId, body, current);
    await assertProjectSharing(
      caller.orgId,
      (members?.some((member) => !current.has(member.userId)) ?? false) || (body.access === "org" && project.access !== "org"),
    );

    const before = toScope(project.scope);
    const rawScope = z.object({ scope: z.object({ calendar: z.boolean().optional() }).optional() }).parse(rawBody).scope;
    const scope = body.scope ? { ...body.scope, calendar: rawScope?.calendar ?? before.calendar } : before;
    const now = new Date();
    const changedAt = body.changedAt === undefined ? null : new Date(body.changedAt);
    const stamp = (changedAt ?? now).toISOString();
    const fieldTimes = { ...project.fieldTimes };
    const applied: string[] = [];
    const wins = (key: string): boolean => {
      const current = fieldTimes[key];
      if (changedAt !== null && current !== undefined && changedAt.getTime() < Date.parse(current)) return false;
      applied.push(key);
      fieldTimes[key] = stamp;
      return true;
    };

    if (body.remote?.folders.some((folder) => folder.organizationId && folder.organizationId !== caller.orgId))
      throw new IntakeError(400, "invalid_request", "folder connections must belong to this firm");
    const remoteConfig = body.remote !== undefined && wins("remote") ? body.remote : project.remoteConfig;
    const name = body.name !== undefined && wins("name") ? body.name : project.name;
    const personalizationPrompt = scope.metadata
      ? body.personalizationPrompt !== undefined && wins("personalization") ? body.personalizationPrompt : project.personalizationPrompt
      : null;
    let fields = scope.metadata ? toFields(project.fields) : [];
    if (scope.metadata) {
      for (const change of body.fieldChanges ?? []) {
        if (!wins(`field:${change.id}`)) continue;
        const index = fields.findIndex((field) => field.id === change.id);
        if (change.field === null) {
          if (index >= 0) fields.splice(index, 1);
        } else if (index >= 0) {
          fields[index] = change.field;
        } else {
          fields.push(change.field);
        }
      }
      const fieldOrder = body.fieldOrder;
      if (fieldOrder !== undefined && wins("fieldOrder")) {
        const order = new Map(fieldOrder.map((fieldId, index) => [fieldId, index]));
        fields = fields
          .map((field, index) => ({ field, rank: order.get(field.id) ?? fieldOrder.length + index }))
          .sort((a, b) => a.rank - b.rank)
          .map((entry) => entry.field);
      }
      if (fields.length > PROJECT_FIELDS_MAX) {
        throw new IntakeError(400, "invalid_request", `a project has at most ${PROJECT_FIELDS_MAX} details`);
      }
    }

    await db.transaction(async (tx) => {
      const write = async () => {
        await tx
          .update(projects)
          .set({
            name,
            fields,
            personalizationPrompt,
            remoteConfig,
            fieldTimes: scope.metadata ? fieldTimes : Object.fromEntries(Object.entries(fieldTimes).filter(([key]) => key === "name" || key === "remote")),
            scope,
            ...(body.access === undefined ? {} : { access: body.access }),
            ...(body.orgRole === undefined ? {} : { orgRole: body.orgRole }),
            updatedAt: now,
          })
          .where(eq(projects.id, project.id));
        if (!scope.calendar) {
          await tx.delete(projectCalendars).where(eq(projectCalendars.projectId, project.id));
          await tx.delete(projectCalendarHistory).where(eq(projectCalendarHistory.projectId, project.id));
          await tx.delete(calendarReminders).where(eq(calendarReminders.projectId, project.id));
        }
        if (members !== undefined) await replaceMembers(tx, project.id, members);
      };
      // Who has it changes: its record says the same (projects/record-sharing.ts).
      await (sharing ? changeProjectSharing(tx, caller, project.id, write) : write());
    });

    // What left the scope leaves the platform: the member machines keep their
    // copies as they are, and nothing of it is held here any more. Documents
    // the reviews still shared review stay, with them.
    const dropped = (["notes", "recordings", "reviews"] as const).filter((kind) => before[kind] && !scope[kind]);
    if (dropped.length > 0) {
      await dropProjectFiles(project.id, (path) => dropped.some((kind) => kind === fileCategory(path)));
    }
    if (!scope.documents && (before.documents || (before.reviews && !scope.reviews))) {
      await dropUnreviewedDocuments(project.id, scope);
    }
    // Files may have come into view unchanged: machines list everything again.
    if (JSON.stringify(before) !== JSON.stringify(scope)) await nextFileSeq(db, project.id, 1, true);
    // Its tasks follow the switch: task records get their sharing derived again (task-records.ts), old rows are withdrawn.
    const records = body.scope !== undefined && await shareProjectTasks(caller, project.id);
    // Its calendar entries follow "share calendar" the same way, once they are records; its notes and reviews their switches.
    if (body.scope !== undefined) {
      await shareProjectTasks(caller, project.id, "calendarEntries");
      await shareProjectItems(caller, project.id);
    }
    if (!records && before.tasks && !scope.tasks) await withdrawProjectTasks(project.id);
    // Whoever gained or lost the project gets its tasks in their next pull.
    if (settings) await touchProject(project.id, { withTasks: !records });

    const updated = await loadVisibleProject(caller, project.id);
    return intakeJson({
      project: updated === null ? null : (await serializeProjects([updated], caller))[0],
      applied,
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

/**
 * The owner stops syncing the project. Its documents and tasks leave the
 * platform (task records stay, their owner's alone), and every other machine
 * that kept a copy drops it on its next pull (`hidden`). The owner's own machine keeps everything, as a local
 * project. Already stopped is fine: a retried request must not fail.
 */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "project id");

    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project || project.kind !== "project" || project.orgId !== caller.orgId) throw new IntakeError(404, "not_found", "no such project");
    if (project.ownerUserId !== caller.userId) {
      // Not the owner: as good as unknown when they cannot see it either.
      if ((await loadVisibleProject(caller, id)) === null) throw new IntakeError(404, "not_found", "no such project");
      throw new IntakeError(403, "forbidden", "only the project's owner stops syncing it");
    }
    if (project.deletedAt === null) {
      const now = new Date();
      // Its record, if any, is its owner's alone again.
      await db.transaction((tx) => changeProjectSharing(tx, caller, project.id, async () => {
        await tx.update(projects).set({ deletedAt: now, updatedAt: now, fields: [], fieldTimes: {} }).where(eq(projects.id, project.id));
        await tx.delete(projectMembers).where(eq(projectMembers.projectId, project.id));
      }, true));
      await dropProjectFiles(project.id);
      if (!(await shareProjectTasks(caller, project.id))) await withdrawProjectTasks(project.id);
      await shareProjectTasks(caller, project.id, "calendarEntries");
      await shareProjectItems(caller, project.id);
      await db.delete(projectCalendars).where(eq(projectCalendars.projectId, project.id));
      await db.delete(projectCalendarHistory).where(eq(projectCalendarHistory.projectId, project.id));
      await db.delete(calendarReminders).where(eq(calendarReminders.projectId, project.id));
    }
    return intakeJson({ ok: true });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

/** One project the caller sees, as the listing has it: who has access with which role, and the caller's own. */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    await assertProjectSync(caller);
    const project = await loadVisibleProject(caller, parseOrThrow(UuidSchema, (await params).id, "project id"));
    if (project === null) throw new IntakeError(404, "not_found", "no such project");
    return intakeJson({ project: (await serializeProjects([project], caller))[0] });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PATCH = withTenantRequest(PATCHWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
