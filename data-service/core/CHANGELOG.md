# Changelog: @teameigenweltlabs/data-service-core

Every version is released from `dev` with the tag `data-service-core-v<version>` (data-service/RELEASING.md). A version with a migration needs the same change as a platform migration where the platform takes it (model-api `docs/data-service.md`, "Taking a new version").

## 0.3.3 (not released)

- **Azure Blob Storage as object storage, keyless.** With `STORAGE_AZURE_ACCOUNT_URL` and `STORAGE_AZURE_CONTAINER` instead of `STORAGE_S3_*`, files live in an Azure container. The data service signs in with its managed identity and signs links with a user delegation key. An upload link is a Put Block of one fixed block, so LegalWork's plain PUT works without `x-ms-blob-type`, on both sync versions. The link requires that operation and the chunk's Content-Length (signed `srh`/`srq`, service version 2026-04-06+), so storage refuses another size as with S3. The block is committed when the data service first reads, sizes or copies the object. Download links force a download (`rscd=attachment`). Failed requests are retried after 1 and 3 seconds, not the SDK's 4 and 12. Links are signed with the held user delegation key while a new one is fetched, which may take 10 seconds at most. `STORAGE_AZURE_CONNECTION_STRING` is for tests against Azurite. Nothing changes for S3 and Google Cloud Storage. New dependencies `@azure/storage-blob` and `@azure/identity`, loaded only when Azure is configured. No migration.
- **The firm's data service checks its storage with one read.** At every poll it read a `.health` object that was never there; on Azure that took two requests, both answered 404. It now writes `.health` when it is missing, and then reads it once per poll on every storage. The check gives up after 5 seconds and reports the storage as down, so a poll does not wait for storage that does not answer. Only the image (`data-service/self-hosted`); nothing changes for the platform. No migration.

## 0.3.2 (not released)

- **Policy key `chat.promptSuggestions`** (Customization, default or enforced): whether LegalWork suggests a follow-up message after a reply. A boolean; apps that do not know it ignore it. No migration.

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
