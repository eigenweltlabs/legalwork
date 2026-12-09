# Changelog: @teameigenweltlabs/data-service-core

Every version is released from `dev` with the tag `data-service-core-v<version>` (data-service/RELEASING.md). A version with a migration needs the same change as a platform migration where the platform takes it (model-api `docs/data-service.md`, "Taking a new version").

## 0.4.0 (not released)

- **Azure Blob Storage as object storage, keyless.** With `STORAGE_AZURE_ACCOUNT_URL` and `STORAGE_AZURE_CONTAINER` instead of `STORAGE_S3_*`, files live in an Azure container. The data service signs in with its managed identity and signs links with a user delegation key. An upload link is a Put Block of one fixed block, so LegalWork's plain PUT works without `x-ms-blob-type`, on both sync versions. The link requires that operation and the chunk's Content-Length (signed `srh`/`srq`, service version 2026-04-06+), so storage refuses another size as with S3. The block is committed when the data service first reads, sizes or copies the object. Download links force a download (`rscd=attachment`). `STORAGE_AZURE_CONNECTION_STRING` is for tests against Azurite. Nothing changes for S3 and Google Cloud Storage. New dependencies `@azure/storage-blob` and `@azure/identity`, loaded only when Azure is configured. No migration.
- **Pokes for the desktop state.** `/api/sync/events` passes the kinds `models`, `entitlements`, `settings` and `storage` (`{"models":true}` …), so a desktop can stop polling those parts of the platform's `GET /api/desktop/state`. `models` and `entitlements` come from the platform's own tables (its migration 0064). Desktops that do not know a kind ignore it.
- **Migration** `0002_desktop_state_pokes.sql`: triggers `desktop_settings_sync_poke` (`settings`) and `org_storage_connections_sync_poke` (`storage`). Platform: the same two triggers as its own migration.

## 0.3.0 (not released)

- **Back Office history of one record no longer reads the firm's whole chain.** A page of a record's or the model's history reads that record's revisions, those of the project links naming it and of the records it refers to, through a new index; it no longer loads every record of the firm. Exports and saved-view histories keep verifying the whole chain on every request. What is verified when: `docs/back-office-revisions.md`, "What a shared history read verifies".
- **Migration** `0001_back_office_revision_entity_index.sql`: index `back_office_revision_entries_entity` on `(org_id, proof->>'entityKey', sequence)`. No new column, no backfill; going back to 0.2.0 or 0.1.0 needs no change (the older versions ignore the index). Platform: the same index as its own migration.

## 0.2.0 (not released)

- Sync v2 routes for projects and wikis: `POST …/sync/plan` and `POST …/sync/commit`, up to 500 files per request (legalwork#501). No migration.

## 0.1.0

- First release.
