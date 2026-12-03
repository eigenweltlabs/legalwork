import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../../db/client.ts";
import { projectMembers, projects } from "../../../../db/schema.ts";
import { serializeFolders } from "../../../../drive/wire.ts";
import { projectVisible, requireRole } from "../../../../projects/access.ts";
import { checkedParent, ProjectMembersSchema, ProjectRoleSchema, replaceMembers, requestedMembers, touchDescendants } from "../../../../projects/sharing.ts";
import { dropProjectFiles } from "../../../../projects/storage.ts";
import { assertProjectSharing, loadVisibleProject, MemberIdsSchema, ProjectAccessSchema, ProjectNameSchema } from "../../../../projects/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";

export const dynamic = "force-dynamic";
type RouteParams = { params: Promise<{ id: string }> };

/** One folder, checked again: whether the caller still sees it, and with which role. */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    const folder = await loadVisibleProject(caller, parseOrThrow(UuidSchema, (await params).id, "folder id"), "folder");
    if (folder === null) throw new IntakeError(404, "not_found", "no such folder");
    return intakeJson({ folder: (await serializeFolders([folder], caller))[0] });
  } catch (err) { return intakeErrorResponse(err); }
}

const PatchSchema = z.object({
  name: ProjectNameSchema.optional(), changedAt: z.iso.datetime().optional(), parentId: UuidSchema.nullable().optional(),
  access: ProjectAccessSchema.optional(), orgRole: ProjectRoleSchema.optional(),
  memberIds: MemberIdsSchema.optional(), members: ProjectMembersSchema.optional(),
}).strict();

/**
 * Editors rename a folder. Managers (of the folder, or of a folder it is in)
 * change who has access and with which role, and move it; that changes who
 * sees everything in it, so everything in it counts as changed.
 */
async function PATCHWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "folder id");
    const body = parseOrThrow(PatchSchema, await readIntakeJson(req), "folder patch");
    const folder = await loadVisibleProject(caller, id, "folder");
    if (folder === null) throw new IntakeError(404, "not_found", "no such folder");
    const sharing = body.access !== undefined || body.orgRole !== undefined || body.memberIds !== undefined || body.members !== undefined || body.parentId !== undefined;
    await requireRole(caller, id, sharing ? "manager" : "editor", "this folder");
    const parentId = body.parentId === undefined ? undefined : await checkedParent(caller, body.parentId, id);
    const members = await requestedMembers(caller.orgId, folder.ownerUserId, body);
    const current = new Set((await db.select({ userId: projectMembers.userId }).from(projectMembers).where(eq(projectMembers.projectId, id))).map((row) => row.userId));
    await assertProjectSharing(caller.orgId, (members?.some((member) => !current.has(member.userId)) ?? false) || (body.access === "org" && folder.access !== "org"));
    const applied = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(projects).where(eq(projects.id, id)).for("update");
      if (!locked || locked.deletedAt !== null) throw new IntakeError(404, "not_found", "no such folder");
      const now = new Date();
      const stamp = body.changedAt ?? now.toISOString();
      const fieldTimes = { ...locked.fieldTimes };
      const nameWins = body.name !== undefined && (fieldTimes.name === undefined || Date.parse(stamp) >= Date.parse(fieldTimes.name));
      if (nameWins) fieldTimes.name = stamp;
      await tx.update(projects).set({
        name: nameWins ? body.name : locked.name, fieldTimes, updatedAt: now,
        ...(body.access === undefined ? {} : { access: body.access }),
        ...(body.orgRole === undefined ? {} : { orgRole: body.orgRole }),
        ...(parentId === undefined ? {} : { parentId }),
      }).where(eq(projects.id, id));
      if (members !== undefined) await replaceMembers(tx, id, members);
      if (sharing) await touchDescendants(tx, id, now);
      return nameWins ? ["name"] : [];
    });
    const updated = await loadVisibleProject(caller, id, "folder");
    return intakeJson({ folder: updated === null ? null : (await serializeFolders([updated], caller))[0], applied });
  } catch (err) { return intakeErrorResponse(err); }
}

/**
 * A folder removed from LegalWork storage: its files go, and every computer
 * that had it lets it go. Only an empty folder goes; what is in it goes first.
 * Editors remove folders, as they remove files. A retry is fine.
 */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "folder id");
    const [folder] = await db.select().from(projects).where(and(eq(projects.id, id), eq(projects.kind, "folder"), eq(projects.orgId, caller.orgId)));
    if (!folder) throw new IntakeError(404, "not_found", "no such folder");
    if (folder.deletedAt === null) {
      const [visible] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, id), projectVisible(caller, "folder")));
      if (!visible) throw new IntakeError(404, "not_found", "no such folder");
      await requireRole(caller, id, "editor", "this folder");
      const [inside] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.parentId, id), isNull(projects.deletedAt))).limit(1);
      if (inside) throw new IntakeError(409, "conflict", "remove what is in the folder first");
      const now = new Date();
      await db.update(projects).set({ deletedAt: now, updatedAt: now, fieldTimes: {} }).where(eq(projects.id, id));
      await db.delete(projectMembers).where(eq(projectMembers.projectId, id));
    }
    await dropProjectFiles(id);
    return intakeJson({ ok: true });
  } catch (err) { return intakeErrorResponse(err); }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PATCH = withTenantRequest(PATCHWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
