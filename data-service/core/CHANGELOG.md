# Changelog: @teameigenweltlabs/data-service-core

Every version is released from `dev` with the tag `data-service-core-v<version>` (data-service/RELEASING.md). A version with a migration needs the same change as a platform migration where the platform takes it (model-api `docs/data-service.md`, "Taking a new version").

## Unreleased

- **Back Office record index.** Each Back Office record's links, access list, owner, dates and container (`core` for now) are kept as rows beside its JSON, for access rules, matter–project links, queries and sync by container later on. Nothing reads them yet; no route, payload or behaviour changes. Triggers on `back_office_records` and `back_office_models` keep them in the same transaction as every write; the signed history, its capture and its commit guard are unchanged. A firm's existing records are indexed by its next Back Office transaction (`back_office_index_ensure`, under the firm's row security and revision lock).
- **Migration** `0006_back_office_record_index.sql`: tables `back_office_record_index`, `back_office_record_relations`, `back_office_record_access` and `back_office_index_state` with their row security and grants, functions `back_office_index_time`, `back_office_index_records`, `back_office_index_ensure`, `back_office_record_indexed` and `back_office_model_indexed`, and triggers `back_office_record_index`, `back_office_model_index` and `back_office_model_index_update`. No data is rewritten. Platform: the same as its own migration, with its role names and its firm table for `back_office_index_state.org_id`; the tables are not part of a firm's move (each side rebuilds them).

- **A change of the firm's record sync switch is signed history.** `records.sync` also turns Back Office sync on or off, so saving a policy that changes it enters the Back Office signed history as `policy.permissions`, as a change of a `backOffice.*` key does; the history's `policy`/`permissions` state holds it beside them. `records.sync` is new in this version, so no firm's history lacks it yet.
- **Migration** `0007_records_sync_policy_history.sql`: function `back_office_revision_policy_capture` also captures `records.sync`. No data is rewritten. Platform: the same function change as its own migration, together with the same change to its policy save and history state.

## 0.3.1

- **Event streams end spread over two minutes.** `/api/sync/events` ended every stream 14 minutes after it opened. Machines that connected together (after a deploy or a restart) therefore came back together each time, every one with a resync. A stream now ends between 12 and 14 minutes after it opened. No migration.

## 0.3.0

- **Apps carry the secrets their publisher shares.** A hub item of kind `app` may now hold an encrypted key, as MCP integrations do: `POST /api/hub` with `secret: { value, allow }`, `POST /api/hub/:id/secret` and `DELETE /api/hub/:id/secret` take it (before, `400` "credentials may only be attached to MCP integrations"). LegalWork sends one JSON value of named secrets, each with the hosts it may be sent to; the data service seals it in `hub_secrets` like any other key and never reads into it. The payload stays secret-free. No migration. Platform: takes it with this version, since its hub routes are this package's.

## 0.2.0

The first release since 0.1.0. Its migrations run in order; going back to 0.1.0 takes the backup taken before them (data-service/RELEASING.md).

- Sync v2 routes for projects and wikis: `POST …/sync/plan` and `POST …/sync/commit`, up to 500 files per request (legalwork#501). No migration.
- **Back Office history of one record no longer reads the firm's whole chain.** A page of a record's or the model's history reads that record's revisions, those of the project links naming it and of the records it refers to, through a new index; it no longer loads every record of the firm. Exports and saved-view histories keep verifying the whole chain on every request. What is verified when: `docs/back-office-revisions.md`, "What a shared history read verifies".
- **Migration** `0001_back_office_revision_entity_index.sql`: index `back_office_revision_entries_entity` on `(org_id, proof->>'entityKey', sequence)`. No new column, no backfill. Platform: the same index as its own migration.
- **Pokes for the desktop state.** `/api/sync/events` passes the kinds `models`, `entitlements`, `settings` and `storage` (`{"models":true}` …), so a desktop can stop polling those parts of the platform's `GET /api/desktop/state`. `models` and `entitlements` come from the platform's own tables and triggers. Desktops that do not know a kind ignore it.
- **Migration** `0002_desktop_state_pokes.sql`: triggers `desktop_settings_sync_poke` (`settings`) and `org_storage_connections_sync_poke` (`storage`). Platform: the same two triggers as its own migration.
- **LegalWork apps in the Firm Hub.** A hub item of the new kind `app` holds an app's source files (`{ files: [{ path, contentBase64 }] }`, `app.json` at the root, shared under the manifest's `id`). `POST /api/hub` checks that shape (`invalid_payload`, `invalid_app_manifest`, `app_id_mismatch`); `GET /api/hub?kind=app` lists them. `GET /api/hub?all=1` leaves them out, so a LegalWork from before apps never gets a kind it does not know.
- **Migration** `0003_hub_apps.sql`: the value `app` in the enum `hub_item_kind`. Platform: the same value as its own migration.
- **Drive connections for the team.** A team storage connection may be of kind `drive`: a network share (`server`, `share`, `path`) or a sync app's folder (`service`, `path`), which each member's computer finds itself; never a folder on one computer. `GET /api/storage-connections/sync` lists them only for desktops that send `X-LegalWork-Storage-Drive-Connections: v1`, as older desktops refuse a feed with a kind they do not know. No migration. Platform: the same schema and header.
- **Legal storage and projects as records.** The firm's document management system: folders with members and roles (`viewer`, `editor`, `manager`), files with every revision, content-addressed chunks, trash and an audit (`/api/dms/folders`, `/api/dms/files`, `/api/dms/blobs`, `/api/dms/trash`). A project is a record with roles for the firm and its members, its folder connections (`/api/projects/:id/folders`) and its notes and Tabular Reviews (`/api/projects/:id/items`). Design: LegalWork `docs/projects-and-legal-storage.md`.
- **Migrations** `0004_drive_folders.sql` and `0005_legal_storage.sql`: the roles (`projects.org_role`, `project_members.role`), `projects.item_seq` and `projects.layout`, and the tables `dms_folders`, `dms_folder_members`, `dms_files`, `dms_revisions`, `dms_chunks`, `dms_blobs`, `dms_audit`, `project_folders` and `project_items` with their row security. Platform: the same changes as its own migrations.

## 0.1.0

- First release.
