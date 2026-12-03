// Who may see a LegalWork project (Akte), a wiki or a folder of LegalWork
// storage, and with which role, as SQL.
//
// Kept apart from the route modules because both the project routes and the
// intake task routes filter by it: a task of a project must never be seen by
// someone who could not see the project.

import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";

import { db } from "../db/client.ts";
import { intakeTasks, projects, type ProjectRole } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";

export type ProjectCaller = { orgId: string; userId: string };
export type SyncResourceKind = "project" | "wiki" | "folder";

const ROLES: readonly ProjectRole[] = ["viewer", "editor", "manager"];
export const roleRank = (role: ProjectRole) => ROLES.indexOf(role) + 1;

/**
 * The caller's best grant on one row, as a number: 0 none, 1 viewer, 2 editor,
 * 3 manager. Its owner manages it; the firm has `org_role` when its access is
 * `org`; a listed member has their role. Over the row aliased `a`.
 */
function grantRank(caller: ProjectCaller): SQL {
  const rank = (column: SQL) => sql`case ${column} when 'manager' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end`;
  return sql`case when a.owner_user_id = ${caller.userId} then 3 else greatest(
    case when a.access = 'org' then ${rank(sql`a.org_role`)} else 0 end,
    coalesce((select ${rank(sql`m.role`)} from project_members m where m.project_id = a.id and m.user_id = ${caller.userId}), 0)) end`;
}

/**
 * The caller's role on the row `row` (an id column or value): the best grant on
 * it or on any folder it is in, since whoever may see a folder sees what is in
 * it. A folder whose sync stopped grants nothing.
 */
function inheritedRank(caller: ProjectCaller, row: SQL): SQL {
  return sql`(with recursive chain(id, parent_id, depth) as (
      select p.id, p.parent_id, 0 from projects p where p.id = ${row}
      union all
      select q.id, q.parent_id, c.depth + 1 from projects q join chain c on q.id = c.parent_id where c.depth < 64
    )
    select coalesce(max(${grantRank(caller)}), 0) from chain join projects a on a.id = chain.id
    where a.org_id = ${caller.orgId} and a.deleted_at is null)`;
}

/**
 * THE PROJECT ACCESS FILTER, over `projects`. A project, wiki or folder is
 * visible to its owner, to its listed members, and to the whole firm when its
 * access says so, and so is everything in a folder visible to the caller;
 * never to an admin by virtue of being one. A stopped one is not visible to anyone.
 */
export function projectVisible(caller: ProjectCaller, kind: SyncResourceKind = "project"): SQL | undefined {
  return and(
    eq(projects.kind, kind),
    eq(projects.orgId, caller.orgId),
    isNull(projects.deletedAt),
    sql`${inheritedRank(caller, sql`${projects.id}`)} > 0`,
  );
}

/** The caller's role on each of these rows, inherited from their folders too; none for those they cannot see. */
export async function projectRoles(caller: ProjectCaller, ids: string[]): Promise<Map<string, ProjectRole>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: projects.id, rank: sql<number>`${inheritedRank(caller, sql`${projects.id}`)}` })
    .from(projects).where(and(inArray(projects.id, ids), eq(projects.orgId, caller.orgId)));
  return new Map(rows.flatMap((row) => {
    const role = ROLES[Number(row.rank) - 1];
    return role ? [[row.id, role]] : [];
  }));
}

/** Refuses a caller whose role on the row is below `needed`. */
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
