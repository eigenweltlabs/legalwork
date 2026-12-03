// Who may see a LegalWork project (Akte), as SQL.
//
// Kept apart from the route modules because both the project routes and the
// intake task routes filter by it: a task of a project must never be seen by
// someone who could not see the project.

import { and, eq, isNull, or, type SQL, sql } from "drizzle-orm";

import { intakeTasks, projectMembers, projects } from "../db/schema.ts";

export type ProjectCaller = { orgId: string; userId: string };
export type SyncResourceKind = "project" | "wiki";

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

/** A task's project is visible to the caller and syncs tasks. Over `intake_tasks`. */
export function taskProjectVisible(caller: ProjectCaller): SQL {
  return sql`exists (select 1 from ${projects} where ${projects.id} = ${intakeTasks.projectId} and ${projectVisible(
    caller,
  )} and coalesce((${projects.scope}->>'tasks')::boolean, false))`;
}
