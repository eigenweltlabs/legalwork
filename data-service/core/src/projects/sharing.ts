// Who has access to a project or a folder of LegalWork storage, with which
// role, and where it sits: what projects and folders share. A grant on a
// folder reaches everything in it (projects/access.ts), so a change of a
// folder's access, or a move, is a change for everything in it too.

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { db, type Tx } from "../db/client.ts";
import { projectMembers, projects, type ProjectRole } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";
import { type ProjectCaller, requireRole } from "./access.ts";
import { checkedMemberIds } from "./wire.ts";

export const ProjectRoleSchema = z.enum(["viewer", "editor", "manager"]);
export const ProjectMembersSchema = z.array(z.object({ userId: z.string().min(1).max(255), role: ProjectRoleSchema }).strict()).max(500);
export type ProjectMember = { userId: string; role: ProjectRole };

/** The people a request names, with their roles; older LegalWork names plain ids, who edit. */
export async function requestedMembers(orgId: string, ownerUserId: string, body: { members?: ProjectMember[]; memberIds?: string[] }): Promise<ProjectMember[] | undefined> {
  const named = body.members ?? body.memberIds?.map((userId) => ({ userId, role: "editor" as const }));
  if (named === undefined) return undefined;
  const ids = await checkedMemberIds(orgId, ownerUserId, named.map((member) => member.userId));
  const roles = new Map(named.map((member) => [member.userId, member.role]));
  return ids.map((userId) => ({ userId, role: roles.get(userId) ?? "editor" }));
}

export async function loadMembers(projectIds: string[]): Promise<Map<string, ProjectMember[]>> {
  const byProject = new Map<string, ProjectMember[]>();
  if (projectIds.length === 0) return byProject;
  const rows = await db.select({ projectId: projectMembers.projectId, userId: projectMembers.userId, role: projectMembers.role })
    .from(projectMembers).where(inArray(projectMembers.projectId, projectIds)).orderBy(projectMembers.userId);
  for (const row of rows) byProject.set(row.projectId, [...(byProject.get(row.projectId) ?? []), { userId: row.userId, role: row.role }]);
  return byProject;
}

export async function replaceMembers(tx: Tx, projectId: string, members: ProjectMember[]): Promise<void> {
  await tx.delete(projectMembers).where(eq(projectMembers.projectId, projectId));
  if (members.length > 0) await tx.insert(projectMembers).values(members.map((member) => ({ projectId, ...member })));
}

/**
 * The folder something goes in: one the caller sees and may edit. Moving a
 * folder, it is never the folder itself or one inside it.
 */
export async function checkedParent(caller: ProjectCaller, parentId: string | null, moving?: string): Promise<string | null> {
  if (parentId === null) return null;
  const [parent] = await db.select({ id: projects.id, kind: projects.kind }).from(projects)
    .where(and(eq(projects.id, parentId), eq(projects.orgId, caller.orgId)));
  if (!parent || parent.kind !== "folder") throw new IntakeError(404, "not_found", "no such folder");
  await requireRole(caller, parentId, "editor", "that folder");
  if (moving !== undefined && (moving === parentId || (await descendantIds(moving)).includes(parentId)))
    throw new IntakeError(400, "invalid_request", "a folder can't go into itself");
  return parentId;
}

/** Everything in a folder, to every depth. */
export async function descendantIds(id: string, tx: Pick<Tx, "execute"> = db): Promise<string[]> {
  const result = await tx.execute<{ id: string }>(sql`with recursive inside(id, depth) as (
      select p.id, 1 from projects p where p.parent_id = ${id}
      union all
      select p.id, i.depth + 1 from projects p join inside i on p.parent_id = i.id where i.depth < 64
    ) select id from inside`);
  return result.rows.map((row) => row.id);
}

/**
 * A folder's access or place changed: so did who sees what is in it. Its
 * contents count as changed, so every machine lists them again and takes in,
 * or lets go of, what came into or out of its view.
 */
export async function touchDescendants(tx: Tx, id: string, now: Date): Promise<void> {
  const inside = await descendantIds(id, tx);
  if (inside.length > 0) await tx.update(projects).set({ updatedAt: now }).where(inArray(projects.id, inside));
}
