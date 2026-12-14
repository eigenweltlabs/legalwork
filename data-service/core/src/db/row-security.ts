// Row security for the firm-data tables: Postgres keeps every query of a
// firm's request to that firm's rows. Project and member permissions stay in
// the application. A host that keeps its own tables in the same database
// declares their predicates with declareTenantPolicies(); the migrations
// create the policies, and these declarations describe them.
import { sql } from "drizzle-orm";
import { pgPolicy, pgRole } from "drizzle-orm/pg-core";
import { databaseRoles } from "./roles.ts";

/** Each firm-data table's tenant predicate, as the data service's migrations create it. */
export const dataTenantPolicies: Readonly<Record<string, string>> = {
  "back_office_revision_streams": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_revision_keys": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_revision_entries": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_revision_pending": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_revision_state_nonces": "org_id = nullif(current_setting('app.org_id', true), '')",
  "native_record_links": "org_id = nullif(current_setting('app.org_id', true), '')",
  "native_link_receipts": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_files": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_models": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_records": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_record_index": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_record_relations": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_record_access": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_index_state": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_access_changes": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_container_moves": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_backfills": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_erasures": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_external_sources": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_external_records": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_external_passes": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_history_releases": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_record_versions": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_time_states": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_invoice_numbers": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_operations": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_audit": "org_id = nullif(current_setting('app.org_id', true), '')",
  "hub_items": "org_id = nullif(current_setting('app.org_id', true), '')",
  "hub_secrets": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM hub_items AS parent WHERE parent.id = hub_secrets.hub_item_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "org_storage_connections": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_policies": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_policy_revisions": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_policy_secrets": "org_id = nullif(current_setting('app.org_id', true), '')",
  "intake_tasks": "org_id = nullif(current_setting('app.org_id', true), '') AND (intake_tasks.endpoint_id IS NULL OR EXISTS (SELECT 1 FROM data_dir_task_sources AS parent WHERE parent.endpoint_id = intake_tasks.endpoint_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))) AND (intake_tasks.submission_id IS NULL OR EXISTS (SELECT 1 FROM data_dir_submissions AS parent WHERE parent.id = intake_tasks.submission_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))) AND (intake_tasks.project_id IS NULL OR EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = intake_tasks.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), '')))",
  "intake_attachments": "EXISTS (SELECT 1 FROM intake_tasks AS parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = nullif(current_setting('app.org_id', true), '')) OR EXISTS (SELECT 1 FROM back_office_records AS parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "intake_task_notes": "org_id = nullif(current_setting('app.org_id', true), '') AND (EXISTS (SELECT 1 FROM intake_tasks AS parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = nullif(current_setting('app.org_id', true), '')) OR EXISTS (SELECT 1 FROM back_office_records AS parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = nullif(current_setting('app.org_id', true), '')))",
  "projects": "org_id = nullif(current_setting('app.org_id', true), '')",
  "project_calendars": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_calendars.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "project_calendar_history": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_calendar_history.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "calendar_feeds": "org_id = nullif(current_setting('app.org_id', true), '') AND (calendar_feeds.project_id IS NULL OR EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = calendar_feeds.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), '')))",
  "calendar_reminders": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = calendar_reminders.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "calendar_reminder_deliveries": "EXISTS (SELECT 1 FROM calendar_reminders AS parent WHERE parent.key = calendar_reminder_deliveries.key)",
  "project_members": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_members.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "project_files": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_files.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "project_file_removals": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_file_removals.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "project_blob_chunks": "EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_blob_chunks.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "dms_folders": "org_id = nullif(current_setting('app.org_id', true), '')",
  "dms_folder_members": "org_id = nullif(current_setting('app.org_id', true), '')",
  "dms_files": "org_id = nullif(current_setting('app.org_id', true), '')",
  "dms_revisions": "org_id = nullif(current_setting('app.org_id', true), '')",
  "dms_chunks": "org_id = nullif(current_setting('app.org_id', true), '')",
  "dms_blobs": "org_id = nullif(current_setting('app.org_id', true), '')",
  "dms_audit": "org_id = nullif(current_setting('app.org_id', true), '')",
  "project_folders": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_folders.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "project_items": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = project_items.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "desktop_settings": "org_id = nullif(current_setting('app.org_id', true), '') AND user_id = nullif(current_setting('app.user_id', true), '')"
};

/** A predicate for every command, or one that tenants may only read under. */
export type TenantPolicy = string | { select: string };

const hostPolicies: Record<string, TenantPolicy> = {};

/** A host's own tables, or a firm-data table whose predicate names the host's tables instead of the directory. */
export function declareTenantPolicies(policies: Record<string, TenantPolicy>): void {
  Object.assign(hostPolicies, policies);
}

export function tenantPolicy(table: string): TenantPolicy | undefined {
  return hostPolicies[table] ?? dataTenantPolicies[table];
}

export function rowSecurityPolicies(table: string) {
  const { tenant, service } = databaseRoles();
  const policies = [pgPolicy("service_access", { for: "all", to: pgRole(service).existing(), using: sql`true`, withCheck: sql`true` })];
  // The SECURITY DEFINER capture trigger runs as the migration owner, which
  // is a member of the service role. FORCE RLS remains enabled, including for
  // that owner. Tenants have neither this membership nor table privileges.
  if (table === "object_deletions") policies.push(pgPolicy("capture_insert", {
    for: "insert", to: "public", withCheck: sql`pg_has_role(current_user, ${sql.raw(`'${service}'`)}, 'MEMBER')`,
  }));
  const policy = tenantPolicy(table);
  const to = pgRole(tenant).existing();
  if (typeof policy === "string") policies.push(pgPolicy("tenant_isolation", { for: "all", to, using: sql.raw(policy), withCheck: sql.raw(policy) }));
  else if (policy) policies.push(pgPolicy("tenant_isolation", { for: "select", to, using: sql.raw(policy.select) }));
  return policies;
}
