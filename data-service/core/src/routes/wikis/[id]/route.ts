import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../db/client.ts";
import { projectMembers, projects } from "../../../db/schema.ts";
import { projectVisible } from "../../../projects/access.ts";
import { dropProjectFiles } from "../../../projects/storage.ts";
import { checkedMemberIds, loadVisibleProject, MemberIdsSchema, ProjectAccessSchema, ProjectNameSchema } from "../../../projects/wire.ts";
import { serializeWikis } from "../../../wikis/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
type RouteParams = { params: Promise<{ id: string }> };

/** A fresh access check when attaching or resuming a local wiki copy. */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    // Desktop sync checks access before each upload and after each download.
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    const wiki = await loadVisibleProject(caller, parseOrThrow(UuidSchema, (await params).id, "wiki id"), "wiki");
    if (wiki === null) throw new IntakeError(404, "not_found", "no such wiki");
    return intakeJson({ wiki: (await serializeWikis([wiki], caller))[0] });
  } catch (err) { return intakeErrorResponse(err); }
}

const PatchSchema = z.object({
  name: ProjectNameSchema.optional(), changedAt: z.iso.datetime().optional(),
  access: ProjectAccessSchema.optional(), memberIds: MemberIdsSchema.optional(),
}).strict();

/** Members edit the name; the owner controls the audience. */
async function PATCHWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "wiki id");
    const body = parseOrThrow(PatchSchema, await readIntakeJson(req), "wiki patch");
    const memberIds = body.memberIds === undefined ? undefined : await checkedMemberIds(caller.orgId, caller.userId, body.memberIds);
    const applied = await db.transaction(async (tx) => {
      await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).for("update");
      const [wiki] = await tx.select().from(projects).where(and(eq(projects.id, id), projectVisible(caller, "wiki")));
      if (!wiki) throw new IntakeError(404, "not_found", "no such wiki");
      if ((body.access !== undefined || body.memberIds !== undefined) && wiki.ownerUserId !== caller.userId) {
        throw new IntakeError(403, "forbidden", "only the wiki's owner changes who sees it");
      }
      const now = new Date();
      const stamp = body.changedAt ?? now.toISOString();
      const fieldTimes = { ...wiki.fieldTimes };
      const nameWins = body.name !== undefined && (fieldTimes.name === undefined || Date.parse(stamp) >= Date.parse(fieldTimes.name));
      if (nameWins) fieldTimes.name = stamp;
      await tx.update(projects).set({
        name: nameWins ? body.name : wiki.name, fieldTimes, updatedAt: now,
        ...(body.access === undefined ? {} : { access: body.access }),
      }).where(eq(projects.id, id));
      if (memberIds !== undefined) {
        await tx.delete(projectMembers).where(eq(projectMembers.projectId, id));
        if (memberIds.length > 0) await tx.insert(projectMembers).values(memberIds.map((userId) => ({ projectId: id, userId })));
      }
      return nameWins ? ["name"] : [];
    });
    const wiki = await loadVisibleProject(caller, id, "wiki");
    return intakeJson({ wiki: wiki === null ? null : (await serializeWikis([wiki], caller))[0], applied });
  } catch (err) { return intakeErrorResponse(err); }
}

/** Stop sharing, retaining a tombstone for machines that need to discard their team copy. */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "wiki id");
    await db.transaction(async (tx) => {
      const [wiki] = await tx.select().from(projects).where(eq(projects.id, id)).for("update");
      if (!wiki || wiki.kind !== "wiki" || wiki.orgId !== caller.orgId) throw new IntakeError(404, "not_found", "no such wiki");
      if (wiki.ownerUserId !== caller.userId) {
        const [visible] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, id), projectVisible(caller, "wiki")));
        if (!visible) throw new IntakeError(404, "not_found", "no such wiki");
        throw new IntakeError(403, "forbidden", "only the wiki's owner stops sharing it");
      }
      if (wiki.deletedAt === null) {
        const now = new Date();
        await tx.update(projects).set({ deletedAt: now, updatedAt: now, fieldTimes: {} }).where(eq(projects.id, id));
        await tx.delete(projectMembers).where(eq(projectMembers.projectId, id));
      }
    });
    // Repeat cleanup on retries too, in case an earlier response failed during storage cleanup.
    await dropProjectFiles(id);
    return intakeJson({ ok: true });
  } catch (err) { return intakeErrorResponse(err); }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PATCH = withTenantRequest(PATCHWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
