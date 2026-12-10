// Who may see a LegalWork project (Akte), and with which role, as SQL.
//
// Kept apart from the route modules because both the project routes and the
// intake task routes filter by it: a task of a project must never be seen by
// someone who could not see the project.

import { and, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";

import { db } from "../db/client.ts";
import { intakeTasks, projectMembers, projects, type ProjectRole } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";

export type ProjectCaller = { orgId: string; userId: string };
export type SyncResourceKind = "project" | "wiki";

const ROLES: readonly ProjectRole[] = ["viewer", "editor", "manager"];
export const roleRank = (role: ProjectRole) => ROLES.indexOf(role) + 1;

/**
 * THE PROJECT ACCESS FILTER, over `projects`. A project is visible to its
 * owner, to its listed members, and to the whole firm when its access says
 * so — never to an admin by virtue of being one. A stopped project is not
 * visible to anyone.
 */
export function projectVisible(caller: ProjectCaller, kind: SyncResourceKind = "project"): SQL | undefined {
  return and(
    eq(projects.kind, kind),
    eq(projects.orgId, caller.orgId),
    isNull(projects.deletedAt),
    or(
      eq(projects.access, "org"),
      eq(projects.ownerUserId, caller.userId),
      sql`exists (select 1 from ${projectMembers} where ${projectMembers.projectId} = ${projects.id} and ${projectMembers.userId} = ${caller.userId})`,
    ),
  );
}

/**
 * The caller's role on each of these projects, as a number: its owner
 * manages it; the firm has `org_role` when its access is `org`; a listed
 * member has their role. None for those they cannot see.
 */
export async function projectRoles(caller: ProjectCaller, ids: string[]): Promise<Map<string, ProjectRole>> {
  if (ids.length === 0) return new Map();
  const rank = (column: SQL) => sql`case ${column} when 'manager' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end`;
  const rows = await db.select({
    id: projects.id,
    rank: sql<number>`case when ${projects.ownerUserId} = ${caller.userId} then 3 else greatest(
      case when ${projects.access} = 'org' then ${rank(sql`${projects.orgRole}`)} else 0 end,
      coalesce((select ${rank(sql`m.role`)} from project_members m where m.project_id = ${projects.id} and m.user_id = ${caller.userId}), 0)) end`,
  }).from(projects).where(and(inArray(projects.id, ids), eq(projects.orgId, caller.orgId), isNull(projects.deletedAt)));
  return new Map(rows.flatMap((row) => {
    const role = ROLES[Number(row.rank) - 1];
    return role ? [[row.id, role]] : [];
  }));
}

/** Refuses a caller whose role on the project is below `needed`. */
export async function requireRole(caller: ProjectCaller, id: string, needed: ProjectRole, what = "this"): Promise<ProjectRole> {
  const role = (await projectRoles(caller, [id])).get(id);
  if (!role || roleRank(role) < roleRank(needed)) {
    throw new IntakeError(403, "forbidden", needed === "manager" ? `only a manager of ${what} changes who has access` : `you may only read ${what}`);
  }
  return role;
}

/** A task's project is visible to the caller and syncs tasks. Over `intake_tasks`. */
export function taskProjectVisible(caller: ProjectCaller): SQL {
  return sql`exists (select 1 from ${projects} where ${projects.id} = ${intakeTasks.projectId} and ${projectVisible(
    caller,
  )} and coalesce((${projects.scope}->>'tasks')::boolean, false))`;
}
