import { and, asc, eq, gt, not, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../db/client.ts";
import { projectMembers, projects } from "../../db/schema.ts";
import { projectVisible } from "../../projects/access.ts";
import { checkedMemberIds, loadVisibleProject, MemberIdsSchema, ProjectAccessSchema, ProjectNameSchema } from "../../projects/wire.ts";
import { serializeWikis } from "../../wikis/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../http/request.ts";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 100;
const QuerySchema = z.object({ updatedSince: z.iso.datetime().nullable(), cursor: UuidSchema.nullable() });

/** Independent shared wikis, with the same cursor and revocation signals as projects. */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const search = new URL(req.url).searchParams;
    const query = parseOrThrow(QuerySchema, { updatedSince: search.get("updatedSince"), cursor: search.get("cursor") }, "query");
    const since = query.updatedSince === null ? null : new Date(query.updatedSince);
    const rows = await db.select().from(projects).where(and(
      projectVisible(caller, "wiki"),
      since === null ? undefined : gt(projects.updatedAt, since),
      query.cursor === null ? undefined : sql`(${projects.updatedAt}, ${projects.id}) > (select p.updated_at, p.id from ${projects} as p where p.id = ${query.cursor} and p.org_id = ${caller.orgId} and p.kind = 'wiki')`,
    )).orderBy(asc(projects.updatedAt), asc(projects.id)).limit(PAGE_SIZE + 1);
    const page = rows.slice(0, PAGE_SIZE);
    let hidden: string[] | undefined;
    if (since !== null && query.cursor === null) {
      const gone = await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.orgId, caller.orgId), eq(projects.kind, "wiki"), gt(projects.updatedAt, since),
        not(sql`coalesce(${projectVisible(caller, "wiki")}, false)`),
      ));
      hidden = gone.map((row) => row.id);
    }
    return intakeJson({
      wikis: await serializeWikis(page, caller),
      nextCursor: rows.length > PAGE_SIZE ? (page[page.length - 1]?.id ?? null) : null,
      capabilities: { wikiSharing: 1 },
      ...(hidden === undefined ? {} : { hidden }),
    });
  } catch (err) { return intakeErrorResponse(err); }
}

const CreateSchema = z.object({
  id: UuidSchema, name: ProjectNameSchema, access: ProjectAccessSchema, memberIds: MemberIdsSchema.default([]),
}).strict();

/** The UUID belongs to the wiki itself; there is no containing project or remote connector. */
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const body = parseOrThrow(CreateSchema, await readIntakeJson(req), "wiki");
    const memberIds = await checkedMemberIds(caller.orgId, caller.userId, body.memberIds);
    const now = new Date();
    const created = await db.transaction(async (tx) => {
      const inserted = await tx.insert(projects).values({
        id: body.id, kind: "wiki", orgId: caller.orgId, ownerUserId: caller.userId,
        name: body.name, access: body.access, scope: { documents: true },
        fieldTimes: { name: now.toISOString() }, createdAt: now, updatedAt: now,
      }).onConflictDoNothing().returning({ id: projects.id });
      const [row] = await tx.select().from(projects).where(eq(projects.id, body.id)).for("update");
      if (!row || row.kind !== "wiki" || row.orgId !== caller.orgId || row.deletedAt !== null) {
        throw new IntakeError(409, "duplicate", "that wiki id is taken; use a new id to share again");
      }
      if (inserted.length > 0) {
        if (memberIds.length > 0) await tx.insert(projectMembers).values(memberIds.map((userId) => ({ projectId: body.id, userId })));
        return true;
      }
      const [visible] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, row.id), projectVisible(caller, "wiki")));
      if (!visible) throw new IntakeError(409, "duplicate", "that wiki id is taken");
      return false;
    });
    const wiki = await loadVisibleProject(caller, body.id, "wiki");
    if (wiki === null) throw new IntakeError(404, "not_found", "no such wiki");
    return intakeJson({ wiki: (await serializeWikis([wiki], caller))[0] }, created ? 201 : 200);
  } catch (err) { return intakeErrorResponse(err); }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
