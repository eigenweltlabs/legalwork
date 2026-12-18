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
 * Following (docs/project-sync.md, "Sharing"): the caller's rank on a project
 * through its Back Office record, 0 to 2. A record that follows opens its
 * project to whoever reads one of the records its type's relation names
 * (`matters` by default) directly: as its owner, or by a firm or person entry.
 * Their role there, at most editor. One link deep, from the record index.
 */
function followRank(caller: ProjectCaller): SQL {
  const field = sql`select case when o.value ? 'accessRule' then case when o.value->'accessRule'->'follow' ? 'objectId' then null
      else o.value->'accessRule'->'follow'->>'fieldId' end else 'matters' end
    from back_office_models m cross join lateral jsonb_array_elements(m.model->'objects') o where m.org_id = p.org_id and o.value->>'id' = 'projects'`;
  const direct = sql`case when t.owner_id = ${caller.userId} then 3 else (select coalesce(max(case a.role when 'manage' then 3 when 'edit' then 2 when 'view' then 1 else 0 end), 0)
    from back_office_record_access a where a.org_id = t.org_id and a.record_id = t.record_id
      and ((a.kind = 'firm' and a.principal_id = t.org_id) or (a.kind = 'user' and a.principal_id = ${caller.userId}))) end`;
  return sql`(case when ${projects.kind} = 'project' then coalesce((select max(least(2, ${direct}))
    from back_office_record_index p
    join back_office_record_relations r on r.org_id = p.org_id and r.record_id = p.record_id and r.field_id = (${field})
    join back_office_record_index t on t.org_id = r.org_id
      and t.record_id = case when r.target_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then r.target_id::uuid end
    where p.org_id = ${caller.orgId} and p.record_id = ${projects.id} and p.object_id = 'projects' and p.follows), 0) else 0 end)`;
}

/**
 * THE PROJECT ACCESS FILTER, over `projects`. A project is visible to its
 * owner, to its listed members, to the whole firm when its access says so,
 * and to whoever its record lets in by following (followRank) — never to an
 * admin by virtue of being one. A stopped project is not visible to anyone.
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
      kind === "project" ? sql`${followRank(caller)} > 0` : undefined,
    ),
  );
}

/**
 * The caller's role on each of these projects, as a number: its owner
 * manages it; the firm has `org_role` when its access is `org`; a listed
 * member has their role; following gives viewer or editor. None for those
 * they cannot see.
 */
export async function projectRoles(caller: ProjectCaller, ids: string[]): Promise<Map<string, ProjectRole>> {
  if (ids.length === 0) return new Map();
  const rank = (column: SQL) => sql`case ${column} when 'manager' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end`;
  const rows = await db.select({
    id: projects.id,
    rank: sql<number>`case when ${projects.ownerUserId} = ${caller.userId} then 3 else greatest(
      case when ${projects.access} = 'org' then ${rank(sql`${projects.orgRole}`)} else 0 end,
      coalesce((select ${rank(sql`m.role`)} from project_members m where m.project_id = ${projects.id} and m.user_id = ${caller.userId}), 0),
      ${followRank(caller)}) end`,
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
