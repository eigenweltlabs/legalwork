// The firm-data tables (data-service/core/README.md): the same in Eigenwelt's
// platform, beside its own tables, and at a firm's own data service.
// Migrations: ../../migrations for a data service; the platform keeps its own.
// Foreign keys to the firm (orgs at the platform, data_dir_firms at a data
// service) are in the migrations, not here: they name a different table in each.
import { rowSecurityPolicies } from "./row-security.ts";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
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
  pgEnum,
  pgTable,
  pgView,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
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

// Attachments written before object storage kept their bytes in the row.
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

export const intakeAttachments = pgTable(
  "intake_attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => intakeTasks.id, { onDelete: "cascade" }),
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
    taskId: uuid("task_id")
      .notNull()
      .references(() => intakeTasks.id, { onDelete: "cascade" }),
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
    // A folder is one of LegalWork storage's folders: its loose files are its documents.
    kind: text("kind").$type<"project" | "wiki" | "folder">().notNull().default("project"),
    // The folder a folder or project is in, in LegalWork storage. Whoever may see
    // a folder sees what is in it (projects/access.ts).
    parentId: uuid("parent_id").references((): AnyPgColumn => projects.id, { onDelete: "set null" }),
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
  },
  (t) => [
    index("projects_org_updated").on(t.orgId, t.updatedAt),
    index("projects_org_kind_updated").on(t.orgId, t.kind, t.updatedAt),
    check("projects_kind_check", sql`${t.kind} in ('project', 'wiki', 'folder')`),
    check("projects_org_role_check", sql`${t.orgRole} in ('viewer', 'editor', 'manager')`),
    index("projects_parent").on(t.parentId),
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
