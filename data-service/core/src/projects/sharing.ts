// Who has access to a project, with which role.

import { eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { db, type Tx } from "../db/client.ts";
import { projectMembers, type ProjectRole } from "../db/schema.ts";
import { checkedMemberIds } from "./wire.ts";

export const ProjectRoleSchema = z.enum(["viewer", "editor", "manager"]);
export const ProjectMembersSchema = z.array(z.object({ userId: z.string().min(1).max(255), role: ProjectRoleSchema }).strict()).max(500);
export type ProjectMember = { userId: string; role: ProjectRole };

/**
 * The people a request names, with their roles. Older LegalWork names plain ids:
 * who is a member keeps their role, who is new edits.
 */
export async function requestedMembers(orgId: string, ownerUserId: string, body: { members?: ProjectMember[]; memberIds?: string[] },
  current: ReadonlyMap<string, ProjectRole> = new Map()): Promise<ProjectMember[] | undefined> {
  const named = body.members ?? body.memberIds?.map((userId): ProjectMember => ({ userId, role: current.get(userId) ?? "editor" }));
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
