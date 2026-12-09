# Changelog: @teameigenweltlabs/data-service-core

Every version is released from `dev` with the tag `data-service-core-v<version>` (data-service/RELEASING.md). A version with a migration needs the same change as a platform migration where the platform takes it (model-api `docs/data-service.md`, "Taking a new version").

## 0.5.0 (not released)

- **LegalWork apps in the Firm Hub.** A hub item of the new kind `app` holds an app's source files (`{ files: [{ path, contentBase64 }] }`, `app.json` at the root, shared under the manifest's `id`). `POST /api/hub` checks that shape (`invalid_payload`, `invalid_app_manifest`, `app_id_mismatch`); `GET /api/hub?kind=app` lists them. `GET /api/hub?all=1` leaves them out, so a LegalWork from before apps never gets a kind it does not know.
- **Migration** `0003_hub_apps.sql`: the value `app` in the enum `hub_item_kind`. Platform: the same value as its own migration. Going back to 0.4.0 needs no change (it refuses the kind and never lists it).

## 0.4.0 (not released)

- **Pokes for the desktop state.** `/api/sync/events` passes the kinds `models`, `entitlements`, `settings` and `storage` (`{"models":true}` …), so a desktop can stop polling those parts of the platform's `GET /api/desktop/state`. `models` and `entitlements` come from the platform's own tables (its migration 0064). Desktops that do not know a kind ignore it.
- **Drive connections for the team.** A team storage connection may be of kind `drive`: a network share (`server`, `share`, `path`) or a sync app's folder (`service`, `path`), which each member's computer finds itself; never a folder on one computer. `GET /api/storage-connections/sync` lists them only for desktops that send `X-LegalWork-Storage-Drive-Connections: v1`, as older desktops refuse a feed with a kind they do not know. No migration. Platform: the same schema and header.
- **Migration** `0002_desktop_state_pokes.sql`: triggers `desktop_settings_sync_poke` (`settings`) and `org_storage_connections_sync_poke` (`storage`). Platform: the same two triggers as its own migration.

## 0.3.0 (not released)

- **Back Office history of one record no longer reads the firm's whole chain.** A page of a record's or the model's history reads that record's revisions, those of the project links naming it and of the records it refers to, through a new index; it no longer loads every record of the firm. Exports and saved-view histories keep verifying the whole chain on every request. What is verified when: `docs/back-office-revisions.md`, "What a shared history read verifies".
- **Migration** `0001_back_office_revision_entity_index.sql`: index `back_office_revision_entries_entity` on `(org_id, proof->>'entityKey', sequence)`. No new column, no backfill; going back to 0.2.0 or 0.1.0 needs no change (the older versions ignore the index). Platform: the same index as its own migration.

## 0.2.0 (not released)

- Sync v2 routes for projects and wikis: `POST …/sync/plan` and `POST …/sync/commit`, up to 500 files per request (legalwork#501). No migration.

## 0.1.0

- First release.
