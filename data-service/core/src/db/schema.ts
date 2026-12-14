// The firm-data tables (data-service/core/README.md): the same in Eigenwelt's
// platform, beside its own tables, and at a firm's own data service.
// Migrations: ../../migrations for a data service; the platform keeps its own.
// Foreign keys to the firm (orgs at the platform, data_dir_firms at a data
// service) are in the migrations, not here: they name a different table in each.
import { rowSecurityPolicies } from "./row-security.ts";
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  pgView,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

// No parent FK: deletion work must survive task/project/organization cascades.
export const objectDeletions = pgTable("object_deletions", {
  objectKey: text("object_key").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  leaseToken: uuid("lease_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
}, t => [index("object_deletions_available").on(t.availableAt), ...rowSecurityPolicies("object_deletions")]).enableRLS();

// Org team hub: each member syncs their own skills, workflows, plugins and MCP
// servers firm-wide; teammates browse (filter by member) and install. Gated by
// subscription features (admin_hub). Payload is a self-contained JSON document:
//   skill / workflow -> { files: [{ path, contentBase64 }] }  (folder bundle)
//   plugin           -> { files: [...] } (local dir) | { spec }  (url/npm)
//   mcp              -> { mcp: {...} }  (secret-stripped; key rides hub_secrets)
//   preset           -> arbitrary settings fragment (HIDDEN on platform; Pro)
//   review_set       -> { set: { name, description, tags, language, columns } }
//                       (a Tabular Review prompt set; installed as the member's own copy)
//   app              -> { files: [{ path, contentBase64 }] }  (a LegalWork app's
//                       sources, `app.json` at the root; hub/items.ts)
// `integration` and `preset` are retained (Postgres enums can't drop values):
// `integration` is legacy (migrated to `mcp`); `preset` is deferred to Pro.
export const hubItemKind = pgEnum("hub_item_kind", [
  "workflow",
  "integration",
  "preset",
  "skill",
  "mcp",
  "plugin",
  "review_set",
  "app",
]);

// Who gets an item (hub/kinds.ts): installed for everyone, or offered for members to add.
export const hubItemInstallation = pgEnum("hub_item_installation", ["automatic", "optional"]);

export const hubItems = pgTable(
  "hub_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      ,
    kind: hubItemKind("kind").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    createdByUserId: text("created_by_user_id").notNull(),
    payload: text("payload").notNull(), // JSON string (size-capped in the API)
    version: bigint("version", { mode: "number" }).notNull().default(1),
    // Admin-curated: pinned items surface first in the firm hub listing.
    pinned: boolean("pinned").notNull().default(false),
    installation: hubItemInstallation("installation").notNull().default("optional"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  // Per-AUTHOR uniqueness: two teammates can each share their own item of the
  // same name; re-sharing by the same author upserts (and bumps version).
  (t) => [
    unique("hub_items_org_author_kind_name").on(t.orgId, t.createdByUserId, t.kind, t.name),
    unique("hub_items_id_org").on(t.id, t.orgId),
    ...rowSecurityPolicies("hub_items"),
  ],
).enableRLS();
export type HubItemKind = (typeof hubItems.$inferSelect)["kind"];

// Optional encrypted secret attached to a hub item (copy-only sharing). NEVER
// stored in hub_items.payload (that stays secret-free); the ciphertext lives
// here, AES-256-GCM-encrypted (see secrets/crypto.ts). On install the
// key is delivered ONLY to members on `allow`, who write it into their own
// local config — after which the integration is fully local (sync-only, no
// runtime dependency on the platform).
export const hubSecrets = pgTable("hub_secrets", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: text("org_id")
    .notNull()
    ,
  hubItemId: uuid("hub_item_id").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  authTag: text("auth_tag").notNull(),
  keyVersion: integer("key_version").notNull().default(1),
  // JSON: "all" (any firm member may copy) or an array of clerk user ids.
  allow: text("allow").notNull().default('"all"'),
  createdByUserId: text("created_by_user_id").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique("hub_secrets_item").on(t.hubItemId),
  foreignKey({
    name: "hub_secrets_item_org_fk",
    columns: [t.hubItemId, t.orgId],
    foreignColumns: [hubItems.id, hubItems.orgId],
  }).onDelete("cascade"),
  ...rowSecurityPolicies("hub_secrets"),
]).enableRLS();

// Admin-managed storage. The complete configuration (including credentials)
// is encrypted; only lifecycle metadata is stored in plaintext.
export const orgStorageConnections = pgTable("org_storage_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: text("org_id").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  authTag: text("auth_tag").notNull(),
  keyVersion: integer("key_version").notNull(),
  version: integer("version").notNull().default(1),
  createdByUserId: text("created_by_user_id").notNull(),
  updatedByUserId: text("updated_by_user_id").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("org_storage_connections_org").on(t.orgId), ...rowSecurityPolicies("org_storage_connections")]).enableRLS();

// Org policies: settings and permissions a firm's
// admins set for every member, which LegalWork enforces. `entries` is the
// wire format of contract/org-policy.ts; every save takes the next
// revision and leaves a history row. Secret values (API keys of the firm's
// providers) never sit in `entries`: they are encrypted in their own table.
export const orgPolicies = pgTable("org_policies", {
  orgId: text("org_id").primaryKey(),
  revision: integer("revision").notNull(),
  entries: jsonb("entries").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  updatedByUserId: text("updated_by_user_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, () => rowSecurityPolicies("org_policies")).enableRLS();

export const orgPolicyRevisions = pgTable("org_policy_revisions", {
  orgId: text("org_id").notNull().references(() => orgPolicies.orgId, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  entries: jsonb("entries").$type<Record<string, unknown>>().notNull(),
  actorUserId: text("actor_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.revision] }), ...rowSecurityPolicies("org_policy_revisions")]).enableRLS();

// Bound to the firm and `policy:<ref>` (secrets/crypto.ts).
export const orgPolicySecrets = pgTable("org_policy_secrets", {
  orgId: text("org_id").notNull().references(() => orgPolicies.orgId, { onDelete: "cascade" }),
  ref: text("ref").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  authTag: text("auth_tag").notNull(),
  keyVersion: integer("key_version").notNull(),
  updatedByUserId: text("updated_by_user_id").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.ref] }), ...rowSecurityPolicies("org_policy_secrets")]).enableRLS();

export const intakeVisibility = pgEnum("intake_visibility", ["everyone", "assignee_and_admins"]);

export const intakeTaskStatus = pgEnum("intake_task_status", [
  "open",
  "in_progress",
  "done",
  "cancelled",
]);

export const intakeChannel = pgEnum("intake_channel", ["email", "api"]);

// A submission row is written for a rejected sender too, so the decision has to
// be a column rather than an implicit "the row exists" (see intake_submissions).
export const intakePermissionDecision = pgEnum("intake_permission_decision", [
  "allowed",
  "rejected",
]);

// Who wrote a task note: a member in the app, or an agent working for them (the
// LegalWork task tools). A label for the reader, asserted by the client — the
// author is the authenticated caller either way.
export const intakeNoteSource = pgEnum("intake_note_source", ["member", "agent"]);

// Where a task came from: triaged out of a submission at an intake address, or
// filed on a member's LegalWork machine and synced up with their account.
export const intakeTaskOrigin = pgEnum("intake_task_origin", ["intake", "desktop"]);

export const intakeTasks = pgTable(
  "intake_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      ,
    // Null for a task filed from LegalWork: it arrived at no address, and its
    // visibility follows intake_org_settings.desktop_visibility instead.
    endpointId: uuid("endpoint_id"),
    origin: intakeTaskOrigin("origin").notNull().default("intake"),
    // Null for a task a member typed by hand, and for one whose submission the
    // retention purge has already dropped — the task itself is the durable part.
    submissionId: uuid("submission_id"),
    // The member who filed it (by hand, or from LegalWork); null when triage
    // created it. A creator always sees their own task, whatever the visibility.
    createdByUserId: text("created_by_user_id"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: intakeTaskStatus("status").notNull().default("open"),
    // 0-4 per the wire contract; the route validates the range.
    priority: integer("priority").notNull().default(2),
    tags: jsonb("tags").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    dueDate: timestamp("due_date"),
    dueDateDay: date("due_date_day", { mode: "string" }),
    assigneeUserId: text("assignee_user_id"),
    // Why triage picked this assignee — shown to the firm, never to the sender.
    assignmentNote: text("assignment_note"),
    // The hub workflow triage chose, pinned to the version it saw: hub items are
    // re-shared in place, so the id alone would not identify what actually ran.
    workflowHubItemId: uuid("workflow_hub_item_id"),
    workflowVersion: bigint("workflow_version", { mode: "number" }),
    cloudRunId: text("cloud_run_id"),
    // Stamped by the desktop app when a member runs the workflow locally. The
    // run stays on their machine, so this pair is all the platform ever learns.
    lastLocalRunAt: timestamp("last_local_run_at"),
    lastLocalRunByUserId: text("last_local_run_by_user_id"),
    // Soft delete: the task sits in the trash until restored. Kept as a row so
    // the deletion reaches every synced machine as a change, not as a gap.
    deletedAt: timestamp("deleted_at"),
    // The LegalWork project (Akte) the task belongs to. Set, the project's
    // access decides who sees the task instead of the visibility rules.
    projectId: uuid("project_id").references(() => projects.id),
    // Taken back into a local project by its creator, or its project stopped
    // syncing: the content is gone and the row stays only so every synced
    // machine learns the task left (as `hidden`). A create with the same id
    // by its creator revives it.
    withdrawnAt: timestamp("withdrawn_at"),
    // Per-field last-writer-wins for the desktop sync: when each editable
    // field was last set (ISO). A patch whose `changedAt` for a field is older
    // than the time here is a stale offline edit and is not applied.
    fieldTimes: jsonb("field_times")
      .$type<Record<string, string>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("intake_tasks_org_created").on(t.orgId, t.createdAt),
    index("intake_tasks_org_assignee").on(t.orgId, t.assigneeUserId),
    // The desktop sync pulls "everything changed since", so it pages by this.
    index("intake_tasks_org_updated").on(t.orgId, t.updatedAt),
    index("intake_tasks_project").on(t.projectId),
    ...rowSecurityPolicies("intake_tasks"),
  ],
).enableRLS();

// Attachments written before object storage kept their bytes in the row, as does
// a long task description kept whole when its task became a record (task-records.ts).
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

export const intakeAttachments = pgTable(
  "intake_attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The task: its intake_tasks row or, for one filed as a record only, its record (migrations/0011).
    taskId: uuid("task_id").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    // Content hash, so a download can be integrity-checked and a duplicate
    // upload recognized without pulling the bytes back out.
    sha256: text("sha256").notNull(),
    // Null only for those older rows, which keep their bytes in `bytes`.
    objectKey: text("object_key"),
    legacyBytes: bytea("bytes"),
  },
  (t) => [index("intake_attachments_task").on(t.taskId), index("intake_attachments_object_key").on(t.objectKey), ...rowSecurityPolicies("intake_attachments")],
).enableRLS();

// The task's history: notes appended as the work moves on, never edited. Kept
// apart from intake_tasks.assignment_note, which is triage's reasoning and is
// written by triage alone — a note must not be able to overwrite it.
export const intakeTaskNotes = pgTable(
  "intake_task_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      ,
    // As intake_attachments.task_id (migrations/0011).
    taskId: uuid("task_id").notNull(),
    // The authenticated caller who wrote it, or on whose behalf an agent did.
    authorUserId: text("author_user_id").notNull(),
    source: intakeNoteSource("source").notNull().default("member"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("intake_task_notes_task_created").on(t.taskId, t.createdAt), ...rowSecurityPolicies("intake_task_notes")],
).enableRLS();

// --- LegalWork projects (Akten) synced with the firm -------------------------
// A project starts on a member's machine as a local folder. When its owner
// turns on sync, the machine creates it here under the id it already minted,
// and every machine that may see it keeps a copy of what its scope includes.
// Who may see it is `access`: the whole firm, or the owner plus the listed
// members. Admins are not implied — an Akte walled off from a colleague stays
// walled off from an admin too.
export const projectAccess = pgEnum("project_access", ["org", "members"]);
export type ProjectRole = "viewer" | "editor" | "manager";

export const projects = pgTable(
  "projects",
  {
    // Minted by the desktop, so a retried create is the same project.
    id: uuid("id").primaryKey(),
    // Shared storage infrastructure; a wiki has its own identity and no parent project.
    kind: text("kind").$type<"project" | "wiki">().notNull().default("project"),
    orgId: text("org_id")
      .notNull()
      ,
    ownerUserId: text("owner_user_id").notNull(),
    name: text("name").notNull(),
    // Project details as LegalWork keeps them:
    // each field keyed by its own id, merged per field.
    remoteConfig: jsonb("remote_config").$type<unknown>(),
    // Null until instructions are shared, so existing local prompts survive rollout.
    personalizationPrompt: text("personalization_prompt"),
    fields: jsonb("fields").$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    // What syncs: documents, notes, tasks, recordings, metadata (booleans).
    scope: jsonb("scope").$type<Record<string, boolean>>().notNull(),
    access: projectAccess("access").notNull().default("members"),
    // The firm's role when `access` is `org`: viewer, editor or manager.
    orgRole: text("org_role").$type<ProjectRole>().notNull().default("editor"),
    // Per-key last-writer-wins, as intake_tasks.field_times: `name`,
    // `personalization`, `fieldOrder` and `field:<id>`.
    fieldTimes: jsonb("field_times")
      .$type<Record<string, string>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    // Sync stopped by the owner. Kept so every machine learns it as `hidden`.
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    // Moves with anything a machine has to fetch again: the record, its
    // members, and its files.
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    // The project's file changes, counted: every document written or removed
    // takes the next number (project_files.seq, project_file_removals.seq),
    // under this row's lock, so the numbers follow the order of commits and a
    // machine asks for just what came after the last one it saw.
    fileSeq: bigint("file_seq", { mode: "number" }).notNull().default(0),
    // What the project carries changed (its scope, or which documents its
    // reviews review): a machine that last looked before this number lists
    // everything again, as files may have come into view unchanged.
    listingResetSeq: bigint("listing_reset_seq", { mode: "number" }).notNull().default(0),
    // The project's note and review changes, counted as `file_seq` counts its files (project_items.seq).
    itemSeq: bigint("item_seq", { mode: "number" }).notNull().default(0),
    // 2: a record with folder connections, its notes and reviews as items. Set when made, never changed.
    layout: integer("layout"),
  },
  (t) => [
    index("projects_org_updated").on(t.orgId, t.updatedAt),
    index("projects_org_kind_updated").on(t.orgId, t.kind, t.updatedAt),
    check("projects_kind_check", sql`${t.kind} in ('project', 'wiki')`),
    check("projects_org_role_check", sql`${t.orgRole} in ('viewer', 'editor', 'manager')`),
    ...rowSecurityPolicies("projects"),
  ],
).enableRLS();

export const projectCalendars = pgTable("project_calendars", {
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  id: uuid("id").notNull(), uid: text("uid").notNull(),
  revision: integer("revision").notNull(), operationHash: text("operation_hash").notNull(),
  data: jsonb("data").$type<unknown>().notNull(), updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.projectId, t.id] }), uniqueIndex("project_calendar_uid").on(t.projectId, t.uid), ...rowSecurityPolicies("project_calendars")]).enableRLS();

export const projectCalendarHistory = pgTable("project_calendar_history", {
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  id: uuid("id").notNull(), revision: integer("revision").notNull(),
  data: jsonb("data").$type<unknown>().notNull(), createdAt: timestamp("created_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.projectId, t.id, t.revision] }), ...rowSecurityPolicies("project_calendar_history")]).enableRLS();

export const calendarFeeds = pgTable("calendar_feeds", {
  hash: text("hash").primaryKey(), orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(), projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  snapshot: jsonb("snapshot").$type<unknown>(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, () => rowSecurityPolicies("calendar_feeds")).enableRLS();

export const calendarReminders = pgTable("calendar_reminders", {
  key: text("key").primaryKey(), projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  itemId: uuid("item_id").notNull(), assigneeUserId: text("assignee_user_id"), data: jsonb("data").$type<unknown>().notNull(),
  dueAt: timestamp("due_at").notNull(),
}, () => rowSecurityPolicies("calendar_reminders")).enableRLS();

export const calendarReminderDeliveries = pgTable("calendar_reminder_deliveries", {
  key: text("key").notNull().references(() => calendarReminders.key, { onDelete: "cascade" }), userId: text("user_id").notNull(),
  deliveredAt: timestamp("delivered_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.key, t.userId] }), ...rowSecurityPolicies("calendar_reminder_deliveries")]).enableRLS();

export const projectMembers = pgTable(
  "project_members",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    // Viewers read, editors also write, managers also change who has access.
    role: text("role").$type<ProjectRole>().notNull().default("editor"),
    addedAt: timestamp("added_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] }), index("project_members_user").on(t.userId),
    check("project_members_role_check", sql`${t.role} in ('viewer', 'editor', 'manager')`), ...rowSecurityPolicies("project_members")],
).enableRLS();

// The project's documents as they stand now. A path is unique regardless of
// case (`path_key`), because two of the platforms LegalWork runs on cannot
// hold `a.pdf` and `A.pdf` side by side.
export const projectFiles = pgTable(
  "project_files",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    pathKey: text("path_key").notNull(),
    path: text("path").notNull(),
    // Also the file's version: a write names the version it replaces.
    sha256: text("sha256").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    contentType: text("content_type").notNull(),
    updatedByUserId: text("updated_by_user_id").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    // A Tabular Review (`.legalwork/reviews/<id>.json`): the path keys of the
    // documents it reviews. With reviews shared and documents not, these are
    // the documents the project carries. Null for any other file.
    reviewSources: text("review_sources").array(),
    // projects.file_seq when this version was written.
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.pathKey] }), index("project_files_seq").on(t.projectId, t.seq), ...rowSecurityPolicies("project_files")],
).enableRLS();

// A document removed from a project, at which change (projects.file_seq), so
// a machine that asks what changed since learns it is gone. One row per path:
// written again, the path leaves this table.
export const projectFileRemovals = pgTable(
  "project_file_removals",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    pathKey: text("path_key").notNull(),
    path: text("path").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.pathKey] }), index("project_file_removals_seq").on(t.projectId, t.seq), ...rowSecurityPolicies("project_file_removals")],
).enableRLS();

// File contents, in chunks of one object each in object storage
// (storage/object-store.ts). Kept per project, never shared between projects: a
// member who knows a document's hash must not be able to read it into a
// project they can see.
export const projectBlobChunks = pgTable(
  "project_blob_chunks",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    objectKey: text("object_key").notNull(),
    // Null while the machine has an upload link but has not confirmed the
    // upload; the chunk counts only once confirmed.
    uploadedAt: timestamp("uploaded_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sha256, t.chunkIndex] }), index("project_blob_chunks_object_key").on(t.objectKey), ...rowSecurityPolicies("project_blob_chunks")],
).enableRLS();

// --- Legal storage: the firm's document management system (dms/) -----------
// Folders, files, revisions, trash and audit. A folder is its owner's, shared
// with the whole firm (`access` org, with `org_role`) or with members, each
// with a role; whoever may open a folder may open what is in it.
// Admins are not implied. Deleting moves to trash (`deleted_at`): a folder
// with everything in it, under one `deletion_id`.
export const dmsFolders = pgTable("dms_folders", {
  id: uuid("id").primaryKey(),
  orgId: text("org_id").notNull(),
  parentId: uuid("parent_id"),
  name: text("name").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  access: text("access").$type<"org" | "members">().notNull().default("members"),
  orgRole: text("org_role").$type<ProjectRole>().notNull().default("editor"),
  // A Back Office client or matter the folder is about.
  recordKind: text("record_kind").$type<"client" | "matter">(),
  recordId: text("record_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  deletedBy: text("deleted_by"),
  deletionId: uuid("deletion_id"),
}, (t) => [
  unique("dms_folders_org_id_id_key").on(t.orgId, t.id),
  foreignKey({ name: "dms_folders_parent_fkey", columns: [t.orgId, t.parentId], foreignColumns: [t.orgId, t.id] }).onDelete("cascade"),
  index("dms_folders_parent").on(t.parentId),
  index("dms_folders_org_owner").on(t.orgId, t.ownerUserId),
  uniqueIndex("dms_folders_live_name").on(t.parentId, sql`lower(${t.name})`).where(sql`${t.deletedAt} is null and ${t.parentId} is not null`),
  uniqueIndex("dms_folders_live_top_name").on(t.orgId, t.ownerUserId, sql`lower(${t.name})`).where(sql`${t.deletedAt} is null and ${t.parentId} is null`),
  check("dms_folders_access_check", sql`${t.access} in ('org', 'members')`),
  check("dms_folders_org_role_check", sql`${t.orgRole} in ('viewer', 'editor', 'manager')`),
  check("dms_folders_record_check", sql`(${t.recordKind} is null and ${t.recordId} is null) or (${t.recordKind} in ('client', 'matter') and ${t.recordId} is not null)`),
  ...rowSecurityPolicies("dms_folders"),
]).enableRLS();

export const dmsFolderMembers = pgTable("dms_folder_members", {
  folderId: uuid("folder_id").notNull(),
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role").$type<ProjectRole>().notNull(),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.folderId, t.userId] }),
  foreignKey({ columns: [t.orgId, t.folderId], foreignColumns: [dmsFolders.orgId, dmsFolders.id] }).onDelete("cascade"), index("dms_folder_members_user").on(t.orgId, t.userId),
  check("dms_folder_members_role_check", sql`${t.role} in ('viewer', 'editor', 'manager')`), ...rowSecurityPolicies("dms_folder_members")]).enableRLS();

export const dmsFiles = pgTable("dms_files", {
  id: uuid("id").primaryKey(),
  orgId: text("org_id").notNull(),
  folderId: uuid("folder_id").notNull(),
  name: text("name").notNull(),
  currentRevision: integer("current_revision").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  deletedBy: text("deleted_by"),
  deletionId: uuid("deletion_id"),
}, (t) => [index("dms_files_folder").on(t.folderId), unique("dms_files_org_id_id_key").on(t.orgId, t.id),
  foreignKey({ columns: [t.orgId, t.folderId], foreignColumns: [dmsFolders.orgId, dmsFolders.id] }).onDelete("cascade"),
  uniqueIndex("dms_files_live_name").on(t.folderId, sql`lower(${t.name})`).where(sql`${t.deletedAt} is null`),
  ...rowSecurityPolicies("dms_files")]).enableRLS();

// Every version a file ever had; append only (a trigger refuses the rest).
export const dmsRevisions = pgTable("dms_revisions", {
  orgId: text("org_id").notNull(),
  fileId: uuid("file_id").notNull(),
  number: integer("number").notNull(),
  sha256: text("sha256").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  contentType: text("content_type").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Made by restoring this earlier revision.
  restoredFrom: integer("restored_from"),
}, (t) => [primaryKey({ columns: [t.fileId, t.number] }),
  foreignKey({ columns: [t.orgId, t.fileId], foreignColumns: [dmsFiles.orgId, dmsFiles.id] }).onDelete("cascade"), index("dms_revisions_sha").on(t.orgId, t.sha256), ...rowSecurityPolicies("dms_revisions")]).enableRLS();

// File contents, content addressed per firm: one object per 8 MiB chunk
// (dms/storage.ts). `uploaded_by`: who uploaded these very bytes; for
// anyone else a chunk counts as there only when they can read a revision
// of that content.
export const dmsChunks = pgTable("dms_chunks", {
  orgId: text("org_id").notNull(),
  sha256: text("sha256").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  objectKey: text("object_key").notNull(),
  size: integer("size").notNull(),
  uploadedBy: text("uploaded_by").array().notNull(),
  uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.sha256, t.chunkIndex] }), ...rowSecurityPolicies("dms_chunks")]).enableRLS();

// A content the firm hashed itself, when the first revision named it.
export const dmsBlobs = pgTable("dms_blobs", {
  orgId: text("org_id").notNull(),
  sha256: text("sha256").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.sha256] }), ...rowSecurityPolicies("dms_blobs")]).enableRLS();

// Who did what in Legal storage. Append only; no foreign keys but its firm's (in the migration), so it outlives what it names.
export const dmsAudit = pgTable("dms_audit", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  orgId: text("org_id").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  userId: text("user_id").notNull(),
  action: text("action").notNull(),
  folderId: uuid("folder_id"),
  fileId: uuid("file_id"),
  revision: integer("revision"),
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  // The folder and the folders above it when it happened.
  ancestorIds: uuid("ancestor_ids").array().notNull().default(sql`'{}'::uuid[]`),
}, (t) => [index("dms_audit_ancestors").using("gin", t.ancestorIds), ...rowSecurityPolicies("dms_audit")]).enableRLS();

// The folders a project's owner shares with it: references to a folder in
// Legal storage or of a cloud storage. Folders on someone's computer never
// come here.
export const projectFolders = pgTable("project_folders", {
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  id: uuid("id").notNull(),
  orgId: text("org_id").notNull(),
  position: integer("position").notNull(),
  kind: text("kind").$type<"legal-storage" | "cloud">().notNull(),
  name: text("name").notNull(),
  folderId: uuid("folder_id"),
  remote: jsonb("remote").$type<unknown>(),
  addedBy: text("added_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.projectId, t.id] }),
  foreignKey({ columns: [t.orgId, t.folderId], foreignColumns: [dmsFolders.orgId, dmsFolders.id] }).onDelete("cascade"),
  check("project_folders_kind_check", sql`${t.kind} in ('legal-storage', 'cloud')`), ...rowSecurityPolicies("project_folders")]).enableRLS();

// A project's notes (Markdown, by file name) and Tabular Reviews (by their
// path under reviews/), each at the change that wrote it (projects.item_seq).
// A deleted one stays as a tombstone, so every machine learns it is gone.
export const projectItems = pgTable("project_items", {
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  orgId: text("org_id").notNull(),
  kind: text("kind").$type<"note" | "review">().notNull(),
  key: text("key").notNull(),
  body: text("body"),
  // Of the body: the version a write names as the one it replaces.
  sha256: text("sha256"),
  seq: bigint("seq", { mode: "number" }).notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.projectId, t.kind, t.key] }), index("project_items_seq").on(t.projectId, t.seq),
  check("project_items_kind_check", sql`${t.kind} in ('note', 'review')`), ...rowSecurityPolicies("project_items")]).enableRLS();

// Personal application defaults, scoped to membership. Chat overrides stay local.
export const desktopSettings = pgTable("desktop_settings", {
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(),
  revision: integer("revision").notNull().default(1),
  sandbox: jsonb("sandbox").$type<{ enabled: boolean; networkMode: "allow" | "block" | "approve" }>().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.orgId, t.userId] }), ...rowSecurityPolicies("desktop_settings")]).enableRLS();

export const backOfficeModels = pgTable("back_office_models", {
  orgId: text("org_id").primaryKey(),
  model: jsonb("model").notNull(), views: jsonb("views").notNull().default([]), revision: integer("revision").notNull().default(1),
  cursor: bigint("cursor", { mode: "number" }).notNull().default(0),
}, table => rowSecurityPolicies("back_office_models")).enableRLS();

export const backOfficeRecords = pgTable("back_office_records", {
  orgId: text("org_id").notNull(),
  id: uuid("id").notNull(), objectId: text("object_id").notNull(), data: jsonb("data").notNull(),
  revision: integer("revision").notNull(), seq: bigint("seq", { mode: "number" }).notNull(),
}, table => [primaryKey({ columns: [table.orgId, table.id] }), index("back_office_records_object").on(table.orgId, table.objectId), index("back_office_records_sync_seq").on(table.orgId, table.seq, table.id), ...rowSecurityPolicies("back_office_records")]).enableRLS();

// The record index, derived from each record's JSON by triggers (migrations/0006_back_office_record_index.sql).
const indexedRecord = (t: { orgId: AnyPgColumn; recordId: AnyPgColumn }) =>
  foreignKey({ columns: [t.orgId, t.recordId], foreignColumns: [backOfficeRecords.orgId, backOfficeRecords.id] }).onUpdate("cascade").onDelete("cascade");
export const backOfficeRecordIndex = pgTable("back_office_record_index", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(), objectId: text("object_id").notNull(),
  ownerId: text("owner_id"), container: text("container").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }), updatedAt: timestamp("updated_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }), follows: boolean("follows").notNull().default(false),
  // The last change a computer fetches the record for: its write or a change of who may read it (migrations/0009).
  syncSeq: bigint("sync_seq", { mode: "number" }).notNull().default(0),
  // For the record query: values.matter as the matter rule reads it, and values.name as stored (migrations/0010).
  matter: text("matter"), nameValue: jsonb("name_value"),
}, t => [primaryKey({ columns: [t.orgId, t.recordId] }), indexedRecord(t), index("back_office_record_index_object").on(t.orgId, t.objectId),
  index("back_office_record_index_object_record").on(t.orgId, t.objectId, t.recordId),
  index("back_office_record_index_owner").on(t.orgId, t.ownerId), index("back_office_record_index_container").on(t.orgId, t.container),
  index("back_office_record_index_sync").on(t.orgId, t.syncSeq, t.recordId), index("back_office_record_index_container_sync").on(t.orgId, t.container, t.syncSeq, t.recordId),
  ...rowSecurityPolicies("back_office_record_index")]).enableRLS();
export const backOfficeRecordRelations = pgTable("back_office_record_relations", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(), fieldId: text("field_id").notNull(), targetId: text("target_id").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId, t.fieldId, t.targetId] }), indexedRecord(t),
  index("back_office_record_relations_target").on(t.orgId, t.targetId, t.fieldId), ...rowSecurityPolicies("back_office_record_relations")]).enableRLS();
export const backOfficeRecordAccess = pgTable("back_office_record_access", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(),
  kind: text("kind").notNull(), principalId: text("principal_id").notNull(), role: text("role").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId, t.kind, t.principalId] }), indexedRecord(t),
  index("back_office_record_access_principal").on(t.orgId, t.kind, t.principalId),
  check("back_office_record_access_kind_check", sql`${t.kind} in ('user', 'group', 'firm')`),
  check("back_office_record_access_role_check", sql`${t.role} in ('view', 'edit', 'manage')`),
  ...rowSecurityPolicies("back_office_record_access")]).enableRLS();
export const backOfficeIndexState = pgTable("back_office_index_state", {
  orgId: text("org_id").primaryKey(), version: integer("version").notNull(), epoch: uuid("epoch").notNull().defaultRandom(),
}, () => rowSecurityPolicies("back_office_index_state")).enableRLS();
/** A change of who may read a record, with who could before (migrations/0009, sync-containers.ts). */
export const backOfficeAccessChanges = pgTable("back_office_access_changes", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(), seq: bigint("seq", { mode: "number" }).notNull(), readers: jsonb("readers").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId, t.seq] }), indexedRecord(t), index("back_office_access_changes_seq").on(t.orgId, t.seq),
  ...rowSecurityPolicies("back_office_access_changes")]).enableRLS();
/** The container a record left, at the write that moved it (migrations/0011, sync-containers.ts). */
export const backOfficeContainerMoves = pgTable("back_office_container_moves", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(), seq: bigint("seq", { mode: "number" }).notNull(), fromContainer: text("from_container").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId, t.seq] }), indexedRecord(t), index("back_office_container_moves_from").on(t.orgId, t.fromContainer, t.seq),
  ...rowSecurityPolicies("back_office_container_moves")]).enableRLS();
/** A backfill that has run for a firm, by name (migrations/0011). */
export const backOfficeBackfills = pgTable("back_office_backfills", {
  orgId: text("org_id").notNull(), name: text("name").notNull(), doneAt: timestamp("done_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.orgId, t.name] }), ...rowSecurityPolicies("back_office_backfills")]).enableRLS();
/** A record out of the signed history, with its files (migrations/0014): written once, at its first write since. */
export const backOfficeHistoryReleases = pgTable("back_office_history_releases", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId] }), ...rowSecurityPolicies("back_office_history_releases")]).enableRLS();
/** A record its owner erased (migrations/0014): kept while the firm is, so that nothing brings it back. */
export const backOfficeErasures = pgTable("back_office_erasures", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId] }), ...rowSecurityPolicies("back_office_erasures")]).enableRLS();
/** A sealed access key of another system the firm's server calls (migrations/0016, back-office/external.ts). */
export const backOfficeExternalSources = pgTable("back_office_external_sources", {
  orgId: text("org_id").notNull(), sourceKey: uuid("source_key").notNull(), address: text("address").notNull(),
  ciphertext: text("ciphertext").notNull(), iv: text("iv").notNull(), authTag: text("auth_tag").notNull(), keyVersion: integer("key_version").notNull(),
  updatedBy: text("updated_by").notNull(), updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.orgId, t.sourceKey] }), ...rowSecurityPolicies("back_office_external_sources")]).enableRLS();
/** Which record of ours each record of another system is, and which pass last saw it (migrations/0016). */
export const backOfficeExternalRecords = pgTable("back_office_external_records", {
  orgId: text("org_id").notNull(), sourceKey: uuid("source_key").notNull(), objectId: text("object_id").notNull(), externalId: text("external_id").notNull(),
  recordId: uuid("record_id").notNull(), seenPass: bigint("seen_pass", { mode: "number" }).notNull(), waiting: boolean("waiting").notNull().default(false),
}, t => [primaryKey({ columns: [t.orgId, t.sourceKey, t.objectId, t.externalId] }), unique("back_office_external_records_org_id_record_id_key").on(t.orgId, t.recordId),
  foreignKey({ columns: [t.orgId, t.recordId], foreignColumns: [backOfficeRecords.orgId, backOfficeRecords.id] }).onDelete("cascade"),
  ...rowSecurityPolicies("back_office_external_records")]).enableRLS();
/** The passes over another system's records, one at a time per source and type by lease (migrations/0016). */
export const backOfficeExternalPasses = pgTable("back_office_external_passes", {
  orgId: text("org_id").notNull(), sourceKey: uuid("source_key").notNull(), objectId: text("object_id").notNull(),
  passId: uuid("pass_id"), number: bigint("number", { mode: "number" }).notNull().default(0), full: boolean("full").notNull().default(false),
  heldPass: bigint("held_pass", { mode: "number" }), endedAt: timestamp("ended_at", { withTimezone: true, mode: "string" }),
  startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }), leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }),
  sliceUntil: timestamp("slice_until", { withTimezone: true, mode: "string" }), cursor: text("cursor"), lastCompletedStart: timestamp("last_completed_start", { withTimezone: true, mode: "string" }),
  lastFullAt: timestamp("last_full_at", { withTimezone: true, mode: "string" }), problem: text("problem"),
  problemAt: timestamp("problem_at", { withTimezone: true, mode: "string" }), heldRemovals: integer("held_removals"),
}, t => [primaryKey({ columns: [t.orgId, t.sourceKey, t.objectId] }), ...rowSecurityPolicies("back_office_external_passes")]).enableRLS();
/** A released record's plain versions, each insert and update (migrations/0014). */
export const backOfficeRecordVersions = pgTable("back_office_record_versions", {
  orgId: text("org_id").notNull(), recordId: uuid("record_id").notNull(), version: integer("version").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(), actor: jsonb("actor").notNull(),
  action: text("action").notNull(), data: jsonb("data").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.recordId, t.version] }),
  foreignKey({ columns: [t.orgId, t.recordId], foreignColumns: [backOfficeRecords.orgId, backOfficeRecords.id] }).onDelete("cascade"),
  ...rowSecurityPolicies("back_office_record_versions")]).enableRLS();
/** A record's billing state, once in hidden keys of its JSON, and the firm's last invoice number (migrations/0015). */
export const backOfficeTimeStates = pgTable("back_office_time_states", {
  orgId: text("org_id").notNull(), id: uuid("id").notNull(), kind: text("kind").notNull(), recordId: uuid("record_id"),
  workerId: text("worker_id"), matterId: text("matter_id"), projectId: text("project_id"), serviceDate: date("service_date", { mode: "string" }),
  status: text("status"), number: numeric("number", { mode: "number" }), data: jsonb("data").notNull(), revision: integer("revision").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.id] }), ...rowSecurityPolicies("back_office_time_states")]).enableRLS();

/** The firm's invoices by number, as the timesheet counts them (migrations/0015, back_office_invoice_number). */
export const backOfficeInvoiceNumbers = pgTable("back_office_invoice_numbers", {
  orgId: text("org_id").notNull(), number: numeric("number").notNull(), invoices: integer("invoices").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.number] }), ...rowSecurityPolicies("back_office_invoice_numbers")]).enableRLS();

export const nativeRecordLinks = pgTable("native_record_links", {
  present: boolean("present").notNull().default(true), generation: uuid("generation"),
  orgId: text("org_id").notNull(),
  kind: text("kind").notNull(), sourceId: uuid("source_id").notNull(), projectKey: text("project_key").notNull(), recordId: uuid("record_id").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.kind, t.sourceId, t.projectKey, t.recordId] }),
  foreignKey({ columns: [t.orgId,t.recordId], foreignColumns: [backOfficeRecords.orgId,backOfficeRecords.id] }).onDelete("cascade"),
  ...rowSecurityPolicies("native_record_links")]).enableRLS();

export const nativeLinkReceipts = pgTable("native_link_receipts", {
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(), stamp: uuid("stamp").notNull(), hash:text("hash").notNull(),
}, t => [primaryKey({ columns:[t.orgId,t.userId,t.stamp] }), ...rowSecurityPolicies("native_link_receipts")]).enableRLS();

export const backOfficeOperations = pgTable("back_office_operations", {
  orgId: text("org_id").notNull(),
  id: uuid("id").notNull(), userId: text("user_id").notNull(), hash: text("hash").notNull(),
  result: jsonb("result").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [primaryKey({ columns: [table.orgId, table.id] }), index("back_office_operations_access_epoch").on(table.orgId, sql`((${table.result}->>'cursor')::bigint) DESC`).where(sql`${table.result} ? 'reauthorize'`), ...rowSecurityPolicies("back_office_operations")]).enableRLS();

export const backOfficeAudit = pgTable("back_office_audit", {
  id: bigserial("id", { mode: "number" }).primaryKey(), orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(), operationId: uuid("operation_id").notNull(), data: jsonb("data").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, table => rowSecurityPolicies("back_office_audit")).enableRLS();

export const backOfficeFiles = pgTable("back_office_files", {
  orgId: text("org_id").notNull(),
  id: uuid("id").notNull(), recordId: uuid("record_id").notNull(), objectId: text("object_id").notNull(),
  fieldId: text("field_id").notNull(), data: jsonb("data").notNull(), objectKey: text("object_key").notNull(),
  createdBy: text("created_by").notNull(), uploadedAt: timestamp("uploaded_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.orgId, table.id] }), index("back_office_files_record").on(table.orgId, table.recordId), index("back_office_files_object_key").on(table.objectKey), ...rowSecurityPolicies("back_office_files")]).enableRLS();

export const backOfficeRevisionStreams = pgTable("back_office_revision_streams", {
  orgId: text("org_id").primaryKey(), streamId: uuid("stream_id").notNull().unique(),
  publicKey: text("public_key").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => rowSecurityPolicies("back_office_revision_streams")).enableRLS();

export const backOfficeRevisionKeys = pgTable("back_office_revision_keys", {
  orgId: text("org_id").primaryKey(),
  wrappedKey: jsonb("wrapped_key").notNull(),
}, table => rowSecurityPolicies("back_office_revision_keys")).enableRLS();

export const backOfficeRevisionEntries = pgTable("back_office_revision_entries", {
  orgId: text("org_id").notNull().references(() => backOfficeRevisionStreams.orgId),
  sequence: bigint("sequence", { mode: "number" }).notNull(), eventId: uuid("event_id").notNull().unique(),
  pendingId: bigint("pending_id", { mode: "number" }).unique(), proof: jsonb("proof").notNull(), sealed: jsonb("sealed").notNull(),
  authorizationBody: text("authorization_body").notNull(), authorizationTag: text("authorization_tag").notNull(),
}, table => [primaryKey({ columns: [table.orgId, table.sequence] }), check("back_office_revision_sequence_positive", sql`${table.sequence} > 0`),
  // One entity's revisions (migrations/0001_back_office_revision_entity_index.sql).
  index("back_office_revision_entries_entity").on(table.orgId, sql`(${table.proof}->>'entityKey')`, table.sequence),
  ...rowSecurityPolicies("back_office_revision_entries")]).enableRLS();

export const backOfficeRevisionPending = pgTable("back_office_revision_pending", {
  id: bigserial("id", { mode: "number" }).primaryKey(), orgId: text("org_id").notNull(),
  transactionId: bigint("transaction_id", { mode: "number" }).notNull(), entityType: text("entity_type").notNull(), entityId: text("entity_id").notNull(),
  previousData: jsonb("previous_data"), nextData: jsonb("next_data"), actor: jsonb("actor").notNull(), action: text("action").notNull(),
  modelRevision: integer("model_revision").notNull(), recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [index("back_office_revision_pending_transaction").on(table.orgId, table.transactionId, table.id), ...rowSecurityPolicies("back_office_revision_pending")]).enableRLS();

export const backOfficeRevisionStateNonces = pgTable("back_office_revision_state_nonces", {
  orgId: text("org_id").notNull(),
  entityKey: text("entity_key").notNull(), sequence: bigint("sequence", { mode: "number" }).notNull(),
  sealedNonce: jsonb("sealed_nonce").notNull(),
}, table => [primaryKey({ columns: [table.orgId, table.entityKey] }), ...rowSecurityPolicies("back_office_revision_state_nonces")]).enableRLS();

// --- Firm data at the firm (data-service/core/README.md) -------------------

// The directory: the facts about our records that firm-data code reads. Views
// over our tables here; tables of the same shape at a firm's own data service
// (data-service/self-hosted), which we keep current. Firm-data code reads these, never the
// tables they come from.
export const dataDirFirms = pgView("data_dir_firms", {
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
}).existing();

export const dataDirUsers = pgView("data_dir_users", {
  userId: text("user_id").notNull(),
  name: text("name"),
  email: text("email"),
}).existing();

export const dataDirMembers = pgView("data_dir_members", {
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role").notNull(),
}).existing();

export const dataDirTaskSources = pgView("data_dir_task_sources", {
  orgId: text("org_id").notNull(),
  endpointId: uuid("endpoint_id").notNull(),
  name: text("name").notNull(),
  visibility: intakeVisibility("visibility").notNull(),
  initialStatus: intakeTaskStatus("initial_status").notNull(),
  maxAttachmentBytes: bigint("max_attachment_bytes", { mode: "number" }).notNull(),
  maxSubmissionBytes: bigint("max_submission_bytes", { mode: "number" }).notNull(),
}).existing();

export const dataDirSubmissions = pgView("data_dir_submissions", {
  orgId: text("org_id").notNull(),
  id: uuid("id").notNull(),
  channel: intakeChannel("channel").notNull(),
  senderEmail: text("sender_email"),
  authResults: jsonb("auth_results"),
  rawPayload: jsonb("raw_payload").notNull(),
  permissionDecision: intakePermissionDecision("permission_decision").notNull(),
  permissionReason: text("permission_reason").notNull(),
  receivedAt: timestamp("received_at").notNull(),
}).existing();

export const dataDirTaskSettings = pgView("data_dir_task_settings", {
  orgId: text("org_id").notNull(),
  desktopVisibility: intakeVisibility("desktop_visibility").notNull(),
}).existing();
