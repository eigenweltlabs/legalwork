// The firm-data tables and the directory relations, by name: what a data
// service's database holds and what Eigenwelt's platform must hold alike.

/**
 * The tables the data service owns. Data code may name only these tables (and
 * the directory relations below) from the schema; every other table there
 * belongs to the control plane.
 */
export const DATA_TABLES = [
  "back_office_access_changes",
  "back_office_audit",
  "back_office_backfills",
  "back_office_container_moves",
  "back_office_erasures",
  "back_office_external_passes",
  "back_office_external_records",
  "back_office_external_sources",
  "back_office_files",
  "back_office_history_releases",
  "back_office_index_state",
  "back_office_invoice_numbers",
  "back_office_models",
  "back_office_operations",
  "back_office_record_access",
  "back_office_record_index",
  "back_office_record_relations",
  "back_office_record_versions",
  "back_office_records",
  "back_office_revision_entries",
  "back_office_revision_keys",
  "back_office_revision_pending",
  "back_office_revision_state_nonces",
  "back_office_revision_streams",
  "back_office_time_states",
  "calendar_feeds",
  "calendar_reminder_deliveries",
  "calendar_reminders",
  "desktop_settings",
  "dms_audit",
  "dms_blobs",
  "dms_chunks",
  "dms_files",
  "dms_folder_members",
  "dms_folders",
  "dms_revisions",
  "hub_items",
  "hub_secrets",
  "intake_attachments",
  "intake_task_notes",
  "intake_tasks",
  "native_link_receipts",
  "native_record_links",
  "object_deletions",
  "org_policies",
  "org_policy_revisions",
  "org_policy_secrets",
  "org_storage_connections",
  "project_blob_chunks",
  "project_calendar_history",
  "project_calendars",
  "project_file_removals",
  "project_files",
  "project_folders",
  "project_items",
  "project_members",
  "projects",
] as const;

/**
 * What the data service knows about the control plane's records: views over
 * our tables inside this platform, tables we keep current at a firm's own
 * data service. Same names and columns in both places.
 */
export const DIRECTORY_RELATIONS = [
  "data_dir_firms",
  "data_dir_members",
  "data_dir_submissions",
  "data_dir_task_settings",
  "data_dir_task_sources",
  "data_dir_users",
] as const;
