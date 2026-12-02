// PostgreSQL RLS is an organization boundary. Project/member permissions remain
// in application ACLs. Keep these declarations aligned with migration 0047.
import { sql } from "drizzle-orm";
import { pgPolicy, pgRole } from "drizzle-orm/pg-core";

const tenantRole = pgRole("model_api_tenant").existing();
const serviceRole = pgRole("model_api_service").existing();

export const tenantPolicies: Record<string, string> = {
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
  "back_office_operations": "org_id = nullif(current_setting('app.org_id', true), '')",
  "back_office_audit": "org_id = nullif(current_setting('app.org_id', true), '')",
  "orgs": "clerk_org_id = nullif(current_setting('app.org_id', true), '')",
  "usage_windows": "org_id = nullif(current_setting('app.org_id', true), '')",
  "users": "clerk_user_id = nullif(current_setting('app.user_id', true), '') OR EXISTS (SELECT 1 FROM memberships AS parent WHERE parent.user_id = users.clerk_user_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "memberships": "org_id = nullif(current_setting('app.org_id', true), '')",
  "virtual_keys": "org_id = nullif(current_setting('app.org_id', true), '')",
  "credit_grants": "org_id = nullif(current_setting('app.org_id', true), '')",
  "credit_sync_entries": "org_id = nullif(current_setting('app.org_id', true), '')",
  "hub_items": "org_id = nullif(current_setting('app.org_id', true), '')",
  "hub_secrets": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM hub_items AS parent WHERE parent.id = hub_secrets.hub_item_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "alerts": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_model_choices": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_storage_connections": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_policies": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_policy_revisions": "org_id = nullif(current_setting('app.org_id', true), '')",
  "org_policy_secrets": "org_id = nullif(current_setting('app.org_id', true), '')",
  "intake_org_settings": "org_id = nullif(current_setting('app.org_id', true), '')",
  "intake_endpoints": "org_id = nullif(current_setting('app.org_id', true), '')",
  "intake_submissions": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM intake_endpoints AS parent WHERE parent.id = intake_submissions.endpoint_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "intake_tasks": "org_id = nullif(current_setting('app.org_id', true), '') AND (intake_tasks.endpoint_id IS NULL OR EXISTS (SELECT 1 FROM intake_endpoints AS parent WHERE parent.id = intake_tasks.endpoint_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))) AND (intake_tasks.submission_id IS NULL OR EXISTS (SELECT 1 FROM intake_submissions AS parent WHERE parent.id = intake_tasks.submission_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))) AND (intake_tasks.project_id IS NULL OR EXISTS (SELECT 1 FROM projects AS parent WHERE parent.id = intake_tasks.project_id AND parent.org_id = nullif(current_setting('app.org_id', true), '')))",
  "intake_attachments": "EXISTS (SELECT 1 FROM intake_tasks AS parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "intake_task_notes": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM intake_tasks AS parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "intake_api_keys": "org_id = nullif(current_setting('app.org_id', true), '') AND EXISTS (SELECT 1 FROM intake_endpoints AS parent WHERE parent.id = intake_api_keys.endpoint_id AND parent.org_id = nullif(current_setting('app.org_id', true), ''))",
  "member_usage": "org_id = nullif(current_setting('app.org_id', true), '')",
  "usage_requests": "org_id = nullif(current_setting('app.org_id', true), '')",
  "usage_audit": "org_id = nullif(current_setting('app.org_id', true), '')",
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
  "data_services": "org_id = nullif(current_setting('app.org_id', true), '')",
  "data_token_revocations": "org_id = nullif(current_setting('app.org_id', true), '')",
  "data_handover": "org_id = nullif(current_setting('app.org_id', true), '')",
  "data_handover_files": "org_id = nullif(current_setting('app.org_id', true), '')",
  "data_workflows": "org_id = nullif(current_setting('app.org_id', true), '')",
  "desktop_settings": "org_id = nullif(current_setting('app.org_id', true), '') AND user_id = nullif(current_setting('app.user_id', true), '')"
};

export function rowSecurityPolicies(table: string) {
  const policies = [pgPolicy("service_access", { for: "all", to: serviceRole, using: sql`true`, withCheck: sql`true` })];
  // The SECURITY DEFINER capture trigger runs as the migration owner, which
  // is a member of the service role. FORCE RLS remains enabled, including for
  // that owner. Tenants have neither this membership nor table privileges.
  if (table === "object_deletions") policies.push(pgPolicy("capture_insert", {
    for: "insert", to: "public", withCheck: sql`pg_has_role(current_user, 'model_api_service', 'MEMBER')`,
  }));
  const predicate = tenantPolicies[table];
  if (predicate) policies.push(pgPolicy("tenant_isolation", { for: table === "users" ? "select" : "all", to: tenantRole,
    using: sql.raw(predicate), ...(table === "users" ? {} : { withCheck: sql.raw(predicate) }) }));
  return policies;
}
