import { and, asc, eq, gt, not, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../db/client.ts";
import { projectMembers, projects } from "../../../db/schema.ts";
import { limitedFolders, serializeFolders } from "../../../drive/wire.ts";
import { projectVisible } from "../../../projects/access.ts";
import { checkedParent, ProjectMembersSchema, ProjectRoleSchema, requestedMembers } from "../../../projects/sharing.ts";
import { assertProjectSharing, loadVisibleProject, MemberIdsSchema, ProjectAccessSchema, ProjectNameSchema } from "../../../projects/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 100;
const QuerySchema = z.object({ updatedSince: z.iso.datetime().nullable(), cursor: UuidSchema.nullable() });

/**
 * The folders of Legal storage the caller sees, changed since a time, in
 * pages; with `hidden`, those changed since that are no longer in view (their
 * access, or a folder's they are in, changed, or they were removed). The
 * first page also names every folder above those, by name only (`limited`).
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const search = new URL(req.url).searchParams;
    const query = parseOrThrow(QuerySchema, { updatedSince: search.get("updatedSince"), cursor: search.get("cursor") }, "query");
    const since = query.updatedSince === null ? null : new Date(query.updatedSince);
    const rows = await db.select().from(projects).where(and(
      projectVisible(caller, "folder"),
      since === null ? undefined : gt(projects.updatedAt, since),
      query.cursor === null ? undefined : sql`(${projects.updatedAt}, ${projects.id}) > (select p.updated_at, p.id from ${projects} as p where p.id = ${query.cursor} and p.org_id = ${caller.orgId} and p.kind = 'folder')`,
    )).orderBy(asc(projects.updatedAt), asc(projects.id)).limit(PAGE_SIZE + 1);
    const page = rows.slice(0, PAGE_SIZE);
    let hidden: string[] | undefined;
    if (since !== null && query.cursor === null) {
      const gone = await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.orgId, caller.orgId), eq(projects.kind, "folder"), gt(projects.updatedAt, since),
        not(sql`coalesce(${projectVisible(caller, "folder")}, false)`),
      ));
      hidden = gone.map((row) => row.id);
    }
    return intakeJson({
      folders: await serializeFolders(page, caller),
      nextCursor: rows.length > PAGE_SIZE ? (page[page.length - 1]?.id ?? null) : null,
      ...(hidden === undefined ? {} : { hidden }),
      ...(query.cursor === null ? { limited: await limitedFolders(caller) } : {}),
    });
  } catch (err) { return intakeErrorResponse(err); }
}

const CreateSchema = z.object({
  id: UuidSchema, name: ProjectNameSchema, parentId: UuidSchema.nullable().default(null),
  access: ProjectAccessSchema.default("members"), orgRole: ProjectRoleSchema.default("editor"),
  memberIds: MemberIdsSchema.optional(), members: ProjectMembersSchema.optional(),
}).strict();

/**
 * A folder of Legal storage, under the id the member's computer minted,
 * in the folder named (one the caller may edit) or at the top. A new folder
 * is its maker's alone, apart from who has access to the folder it is in.
 * The same id again is the same folder.
 */
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const body = parseOrThrow(CreateSchema, await readIntakeJson(req), "folder");
    const members = await requestedMembers(caller.orgId, caller.userId, body) ?? [];
    const parentId = await checkedParent(caller, body.parentId);
    await assertProjectSharing(caller.orgId, members.length > 0 || body.access === "org");
    const now = new Date();
    const created = await db.transaction(async (tx) => {
      const inserted = await tx.insert(projects).values({
        id: body.id, kind: "folder", orgId: caller.orgId, ownerUserId: caller.userId, parentId,
        name: body.name, access: body.access, orgRole: body.orgRole, scope: { documents: true },
        fieldTimes: { name: now.toISOString() }, createdAt: now, updatedAt: now,
      }).onConflictDoNothing().returning({ id: projects.id });
      if (inserted.length === 0) {
        const [visible] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, body.id), projectVisible(caller, "folder")));
        if (!visible) throw new IntakeError(409, "duplicate", "that folder id is taken");
        return false;
      }
      if (members.length > 0) await tx.insert(projectMembers).values(members.map((member) => ({ projectId: body.id, ...member })));
      return true;
    });
    const folder = await loadVisibleProject(caller, body.id, "folder");
    if (folder === null) throw new IntakeError(404, "not_found", "no such folder");
    return intakeJson({ folder: (await serializeFolders([folder], caller))[0] }, created ? 201 : 200);
  } catch (err) { return intakeErrorResponse(err); }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
