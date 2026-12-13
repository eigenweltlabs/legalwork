import { projectFieldSchema } from "../contract/index.ts";
import { ProjectRemoteSchema, type ProjectRemoteConfig } from "./remote-config.ts";
// LegalWork projects (Akten) synced with the firm: wire shapes, the rules for
// what a project may carry, and what happens to its tasks when that changes.
//
// Every read goes through the access filter in projects/access.ts, in SQL:
// a project walled off from a colleague must never leave the database for
// them, so no route filters after the fetch.

import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";

import { db } from "../db/client.ts";
import { intakeTaskNotes, intakeTasks, projectCalendars, projectFiles, projectFolders, projectMembers, projects } from "../db/schema.ts";
import { CalendarItemSchema } from "../calendar/schema.ts";
import { calendarRecordAttachments } from "../back-office/calendar-records.ts";
import { type ProjectCaller, projectRoles, projectVisible, requireRole, type SyncResourceKind } from "./access.ts";
import { loadMembers, type ProjectMember } from "./sharing.ts";
import type { ProjectRole } from "../db/schema.ts";
import { deleteAttachmentsOfTasks } from "../tasks/attachment-storage.ts";
import { dropProjectFiles } from "./storage.ts";
import { getOrgPolicy } from "../org-policy/service.ts";
import { recordSync } from "../back-office/policy.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller, loadOrgMembers } from "../host/index.ts";

// --- Shapes -------------------------------------------------------------------

/** What a project's sync carries. Chats never sync with a project. */
export const ProjectScopeSchema = z.object({
  documents: z.boolean(),
  notes: z.boolean(),
  tasks: z.boolean(),
  recordings: z.boolean(),
  metadata: z.boolean(),
  /**
   * Tabular Reviews, and with them the documents they review even when
   * `documents` is off. LegalWork versions from before send no value: none.
   */
  reviews: z.boolean().default(false),
  calendar: z.boolean().default(true),
});
export type ProjectScope = z.infer<typeof ProjectScopeSchema>;

export const ProjectAccessSchema = z.enum(["org", "members"]);

/** One project detail, as LegalWork keeps it in the project's own folder. */
export const ProjectFieldSchema = projectFieldSchema;
export type ProjectField = z.infer<typeof ProjectFieldSchema>;
export const PROJECT_FIELDS_MAX = 50;

export const ProjectNameSchema = z.string().trim().min(1).max(200);
export const ProjectPersonalizationSchema = z.string().max(12_000).trim();
export const MemberIdsSchema = z.array(z.string().min(1).max(255)).max(500);

export type ProjectRow = typeof projects.$inferSelect;

export type ProjectWire = {
  id: string;
  name: string;
  ownerUserId: string;
  /** The caller's relation to it: only an owner changes what it syncs. */
  role: "owner" | "member";
  /** The caller's role: viewers read, editors write, managers share. */
  permission: ProjectRole;
  access: "org" | "members";
  /** The firm's role when `access` is `org`. */
  orgRole: ProjectRole;
  memberIds: string[];
  members: ProjectMember[];
  /** 2: a record with folder connections, its notes and reviews as items; null before. */
  layout: number | null;
  scope: ProjectScope;
  fields: ProjectField[];
  personalizationPrompt: string | null;
  remote: ProjectRemoteConfig | null;
  createdAt: string;
  updatedAt: string;
};

/** A stored scope read back; anything unreadable counts as "not synced". */
export function toScope(value: Record<string, boolean>): ProjectScope {
  return {
    documents: value.documents === true,
    notes: value.notes === true,
    tasks: value.tasks === true,
    recordings: value.recordings === true,
    metadata: value.metadata === true,
    reviews: value.reviews === true,
    calendar: value.calendar !== false,
  };
}

export function toFields(value: unknown[]): ProjectField[] {
  return value.flatMap((entry) => {
    const parsed = ProjectFieldSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export async function loadMemberIds(projectIds: string[]): Promise<Map<string, string[]>> {
  const byProject = new Map<string, string[]>();
  if (projectIds.length === 0) return byProject;
  const rows = await db
    .select({ projectId: projectMembers.projectId, userId: projectMembers.userId })
    .from(projectMembers)
    .where(inArray(projectMembers.projectId, projectIds))
    .orderBy(projectMembers.userId);
  for (const row of rows) byProject.set(row.projectId, [...(byProject.get(row.projectId) ?? []), row.userId]);
  return byProject;
}

/** Each row's members with roles, and the caller's role on it. */
export async function sharingOf(rows: ProjectRow[], caller: ProjectCaller) {
  const members = await loadMembers(rows.map((row) => row.id));
  const roles = await projectRoles(caller, rows.map((row) => row.id));
  return (row: ProjectRow) => ({
    permission: roles.get(row.id) ?? "viewer",
    access: row.access,
    orgRole: row.orgRole,
    memberIds: (members.get(row.id) ?? []).map((member) => member.userId),
    members: members.get(row.id) ?? [],
  });
}

export async function serializeProjects(rows: ProjectRow[], caller: ProjectCaller): Promise<ProjectWire[]> {
  const sharing = await sharingOf(rows, caller);
  return rows.map((row) => {
    const scope = toScope(row.scope);
    return {
      id: row.id,
      name: row.name,
      ownerUserId: row.ownerUserId,
      role: row.ownerUserId === caller.userId ? "owner" : "member",
      ...sharing(row),
      layout: row.layout,
      scope,
      // Details off: they stay on each machine and the platform holds none.
      fields: scope.metadata ? toFields(row.fields) : [],
      personalizationPrompt: scope.metadata ? row.personalizationPrompt : null,
      remote: row.remoteConfig == null ? null : ProjectRemoteSchema.parse(row.remoteConfig),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

// --- Access -------------------------------------------------------------------

/** One project by id, access-filtered: null covers "no such project" and "not yours to see". */
export async function loadVisibleProject(caller: ProjectCaller, id: string, kind: SyncResourceKind = "project"): Promise<ProjectRow | null> {
  const [row] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, id), projectVisible(caller, kind)))
    .limit(1);
  return row ?? null;
}

/** A project the caller sees, with at least `role` on it. */
export async function projectFor(caller: DataCaller, id: string, role: ProjectRole): Promise<ProjectRow> {
  await assertProjectSync(caller);
  const project = await loadVisibleProject(caller, id);
  if (project === null) throw new IntakeError(404, "not_found", "no such project");
  if (role !== "viewer") await requireRole(caller, project.id, role, "this project");
  return project;
}

/** A folder the project shares with its people (project_folders), as LegalWork reads it. */
export const toConnection = (row: typeof projectFolders.$inferSelect) => ({
  id: row.id, position: row.position, kind: row.kind, name: row.name, folderId: row.folderId, remote: row.remote,
  addedByUserId: row.addedBy, updatedAt: row.updatedAt.toISOString(),
});

// --- Change propagation --------------------------------------------------------

/**
 * Something every machine with the project has to fetch again. Its tasks move
 * too when `withTasks`: whoever gained or lost the project then gets its tasks
 * in their next delta pull, as changed or as `hidden`.
 */
export async function touchProject(id: string, options: { withTasks?: boolean } = {}): Promise<void> {
  const now = new Date();
  await db.update(projects).set({ updatedAt: now }).where(eq(projects.id, id));
  if (options.withTasks) await db.update(intakeTasks).set({ updatedAt: now }).where(eq(intakeTasks.projectId, id));
}

/**
 * The tasks of a project leave it, when the project stops syncing or stops
 * syncing its tasks. Tasks filed in LegalWork leave the platform: their
 * content goes, and each row stays as a marker so every machine that had the
 * task forgets it (the owner's machine keeps them as its own). A task that
 * arrived at the firm's inbox stays the firm's, back on the firm's task list.
 */
export async function withdrawProjectTasks(projectId: string): Promise<void> {
  const rows = await db
    .select({ id: intakeTasks.id, origin: intakeTasks.origin })
    .from(intakeTasks)
    .where(and(eq(intakeTasks.projectId, projectId), isNull(intakeTasks.withdrawnAt)));
  const inbox = rows.filter((row) => row.origin === "intake").map((row) => row.id);
  if (inbox.length > 0) {
    await db.update(intakeTasks).set({ projectId: null, updatedAt: new Date() }).where(inArray(intakeTasks.id, inbox));
  }
  await withdrawTasks(rows.filter((row) => row.origin !== "intake").map((row) => row.id));
}

/** Empty a task out, keeping the row as the marker a synced machine forgets it by. */
export async function withdrawTasks(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const now = new Date();
  await deleteAttachmentsOfTasks(ids);
  await db.delete(intakeTaskNotes).where(inArray(intakeTaskNotes.taskId, ids));
  await db
    .update(intakeTasks)
    .set({
      title: "",
      description: "",
      tags: [],
      assignmentNote: null,
      projectId: null,
      withdrawnAt: now,
      updatedAt: now,
    })
    .where(inArray(intakeTasks.id, ids));
}

// --- Files --------------------------------------------------------------------

export type ProjectFileCategory = "documents" | "notes" | "recordings" | "reviews";

/**
 * Which part of the scope a path belongs to, by its top folder: LegalWork
 * keeps notes under `Notes/`, saves recordings under `recordings/` and syncs
 * its Tabular Reviews under `.legalwork/reviews/`.
 */
export function fileCategory(path: string): ProjectFileCategory {
  if (REVIEW_DATA_PATH.test(path)) return "reviews";
  const top = path.split("/")[0].toLowerCase();
  if (top === "notes") return "notes";
  if (top === "recordings") return "recordings";
  return "documents";
}

/** A Tabular Review itself, as opposed to the snapshot of one of its earlier runs. */
export function isReviewPath(path: string): boolean {
  return REVIEW_DATA_PATH.test(path) && !path.startsWith(".legalwork/reviews/history/");
}

/**
 * Whether the scope carries a file. A document goes with the reviews too,
 * when they are shared and one of them reviews it (`reviewed`: path keys,
 * from reviewedDocuments).
 */
export function scopeAllows(scope: ProjectScope, path: string, reviewed: ReadonlySet<string> = new Set(), attached: ReadonlySet<string> = new Set()): boolean {
  if (scope.calendar && attached.has(pathKey(path))) return true;
  const category = fileCategory(path);
  if (category === "documents") return scope.documents || (scope.reviews && reviewed.has(pathKey(path)));
  return scope[category];
}

/** The documents a project's reviews review, by path key, as each review named them when it was uploaded. */
export async function reviewedDocuments(projectId: string): Promise<Set<string>> {
  const rows = await db
    .select({ sources: projectFiles.reviewSources })
    .from(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), isNotNull(projectFiles.reviewSources)));
  return new Set(rows.flatMap((row) => row.sources ?? []));
}

/** Exact files carried by shared reviews or calendar attachments. */
export async function reviewedFor(projectId: string, scope: ProjectScope): Promise<Set<string>> {
  return scope.reviews && !scope.documents ? reviewedDocuments(projectId) : new Set();
}

export async function attachedFor(projectId: string, scope: ProjectScope): Promise<Set<string>> {
  const paths = new Set<string>();
  if (scope.calendar) {
    // Once the firm's calendar entries are records, theirs (calendar-records.ts).
    const records = await calendarRecordAttachments(projectId);
    if (records) return new Set(records.map(pathKey));
    const rows = await db.select({ data: projectCalendars.data }).from(projectCalendars).where(eq(projectCalendars.projectId, projectId));
    for (const row of rows) {
      const item = CalendarItemSchema.parse(row.data);
      if (!item.deletedAt) for (const path of item.attachmentPaths) paths.add(pathKey(path));
    }
  }
  return paths;
}

/**
 * With documents out of the scope, a document no shared review reviews any
 * more leaves the platform: after the scope changed, or a review did.
 */
export async function dropUnreviewedDocuments(projectId: string, scope: ProjectScope): Promise<void> {
  if (scope.documents) return;
  const reviewed = await reviewedFor(projectId, scope), attached = await attachedFor(projectId, scope);
  await dropProjectFiles(projectId, (path) => fileCategory(path) === "documents" && !reviewed.has(pathKey(path)) && !attached.has(pathKey(path)));
}

/**
 * LegalWork's own data that goes with a project's documents: each Tabular
 * Review (`<review>.json`) and the snapshots of its earlier runs
 * (`history/<review>-<run>.json`). Hidden, so older LegalWork versions skip it.
 */
const REVIEW_DATA_PATH = /^\.legalwork\/reviews\/(?:[0-9a-f-]{36}|history\/[0-9a-f-]{36}-[0-9a-f-]{36})\.json$/;

/**
 * A project-relative path as it may be stored: NFC, `/`-separated, no empty,
 * `.` or `..` segment, no hidden (dot) segment — LegalWork never syncs those,
 * but for its review data — and no control characters or backslashes. Null
 * when it is none of that.
 */
export function normalizeProjectPath(input: string): string | null {
  const path = input.normalize("NFC");
  if (REVIEW_DATA_PATH.test(path)) return path;
  if (path.length === 0 || path.length > 1024 || /[\\\x00-\x1f\x7f]/.test(path)) return null;
  const parts = path.split("/");
  if (parts.length > 32) return null;
  if (parts.some((part) => part.length === 0 || part.length > 255 || part.startsWith("."))) return null;
  return path;
}

/** The key a path is unique by: case does not tell two documents apart. */
export function pathKey(path: string): string {
  return path.toLowerCase();
}

/** Members must be the firm's; the owner is implied and not listed. */
export async function checkedMemberIds(orgId: string, ownerUserId: string, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)].filter((id) => id !== ownerUserId);
  if (unique.length === 0) return unique;
  const members = new Set((await loadOrgMembers(orgId)).map((member) => member.userId));
  if (unique.some((id) => !members.has(id))) {
    throw new IntakeError(400, "invalid_request", "every member must belong to this firm");
  }
  return unique;
}

/**
 * The firm's `sharing.projects` policy, when a member shares a project, adds
 * people to it or opens it to the whole firm. What is shared already stays
 * shared, and taking people off is always allowed. Once the firm set
 * `records.sync`, that alone decides (assertProjectSync).
 */
export async function assertProjectSharing(orgId: string, shares: boolean): Promise<void> {
  if (!shares) return;
  const { entries } = await getOrgPolicy(orgId);
  if (!entries["records.sync"] && entries["sharing.projects"]?.value.allow === false)
    throw new IntakeError(403, "org_policy_sharing_disabled", "your firm does not allow sharing projects");
}

/**
 * Whether the firm keeps this member's projects at all (`records.sync`): with
 * sync off no project is stored at the firm or served from it, shared or
 * private. Its owner may still stop syncing one (DELETE).
 */
export async function assertProjectSync(caller: DataCaller): Promise<void> {
  const state = recordSync((await getOrgPolicy(caller.orgId)).entries, caller.plan.entitled).projects;
  if (state === "off") throw new IntakeError(403, "org_policy_sharing_disabled", "your firm has turned off sync");
  if (state === "unsubscribed") throw new IntakeError(403, "not_entitled", "storing projects at the firm requires an active subscription");
}

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
