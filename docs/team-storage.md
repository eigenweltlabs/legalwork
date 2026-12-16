# Team file storage

Admins can add a connection for the firm in Settings → Integrations → File storage, promote an existing personal connection with **Make available to team**, or manage the same catalog in the platform's File storage page. Members receive the connections automatically; no installation is required. All seven providers use the same catalog and existing agent tools.

The platform owns configuration, credentials, permissions and revisions. LegalWork holds team credentials in memory, renews authorization on a 30-second lease and discards them after a failed sync, sign-out or firm switch. Enabled roots refresh every 30 seconds while the view is open. Credential updates, pauses, read-only changes and removals propagate through the same feed. Previously downloaded workspace copies remain local.

Files travel directly between the member's app and the connected storage. Internal network shares still require the member's device to have network/VPN access. Personal connections remain local and independent.

## Rollout

Deploy the platform storage API and database migration first. It requires the platform's existing versioned `HUB_SECRET_ENC_KEY` key ring. Team storage is gated by the `admin_hub` entitlement, and only current firm admins can change the catalog. Team synchronization ships with the file storage integrations.

## Verification

- `pnpm --filter legalwork-server test`: 607 passed, 17 optional tests skipped.
- `pnpm --filter @legalwork/app test`: 413 passed.
- Server/app type checks and builds, and `pnpm --filter @legalwork/app test:i18n`: passed.
- Platform integration suite plus `scripts/storage-fixtures/team-sync-check.ts`: real PostgreSQL migrations, encrypted storage, desktop tokens, two LegalWork workspace identities and a disposable MinIO bucket. Verified admin configuration, member auto-sync, agent list/search/read/write, read-only propagation and removal. Clerk's external membership service is substituted in this isolated test.

Run the cross-project test from the platform checkout with `TEST_DATABASE_URL`, `LEGALWORK_TEAM_SYNC_CHECK` pointing to this checkout's `scripts/storage-fixtures/team-sync-check.ts`, and optionally `LEGALWORK_BUN_BIN`; then `pnpm --filter platform test:integration`. MinIO defaults to the storage fixture on port 19290. Override it using `STORAGE_TEST_S3_ENDPOINT`, `STORAGE_TEST_S3_ACCESS_KEY` and `STORAGE_TEST_S3_SECRET_KEY`.

UI checks use synthetic catalog responses; the cross-project test exercises the actual APIs. Visual evidence is kept outside the source changes.

## Google and Microsoft team storage

Google Drive, OneDrive for work or school, OneDrive Personal and SharePoint team
entries share the location and its policy; **each member signs in** with their
own account. LegalWork reuses the member's single connector account, including
own-app OAuth, and never falls back to an admin's account. Only the server owner
or their managed agent can use it. Multiple locations reuse one account. Write
operations require the team entry's permission, the desktop's per-provider write
switch, and the provider's granted permission. Folder IDs and Microsoft
library/drive IDs identify the selected location consistently across members.
Google folder links are also accepted. Optional and automatic installations use
the existing team installation policy.

One account shared with the whole firm ("Use a shared team account") is not
offered: one person's delegated sign-in used by everyone hides who did what from
the provider, gives everyone the account's full permissions outside LegalWork,
and conflicts with per-user licensing. **Share with team** shares only the
location; the server refuses `sharingMode: "team"` with
`storage_shared_account_unsupported` and never sends an account's sign-in to the
platform. The platform reads an entry saved that way earlier as each member
signing in and drops its grant at the next save, so such a location is used with
the member's own account.

Files travel directly between the device and Google/Microsoft. Updated desktops
send `X-LegalWork-Storage-Capabilities: native-cloud-sharing-v1`; older desktops
do not receive these entries, so adding a cloud share cannot break their storage
feed. No account enumeration, background Nango discovery, content proxy or sync
is added.

Verification uses synthetic provider responses and disposable PostgreSQL firms;
no real account was used. Screenshots are kept outside the repositories.
