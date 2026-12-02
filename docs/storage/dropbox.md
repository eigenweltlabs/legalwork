# Dropbox

Connect Dropbox in Settings → Integrations → File storage. Save a connection, then choose **Sign in**. An optional folder path limits browsing and search to that folder. Team connections share configuration; each person signs in separately on their own device.

Sign-in uses PKCE and a loopback callback. Dropbox matches redirect URIs exactly, port included, so LegalWork's Dropbox app registers `http://localhost:48984/callback` through `http://localhost:48999/callback` plus the earlier `http://localhost:53687/callback`. Each account tries these ports in its own order (`apps/server/src/loopback-ports.ts`), so up to 17 people can sign in at the same time on a shared Windows host.

Files open through the existing Memory Drive workspace-copy flow. Uploads use upload sessions, and remote saves use Dropbox revisions to reject stale edits. The standard storage tools expose native filename and content search. Search availability and indexing follow Dropbox's account and plan capabilities.

Validation: `bun test apps/server/src/file-storage/oauth/session.test.ts`, app tests, i18n and server/app typechecks. Real-provider smoke testing covers folder creation, listing, upload, read, edit, stale-save conflicts, download and native search, using synthetic files only. Reproduce with `LEGALWORK_OAUTH_TEST_DIR=/private/path bun scripts/storage-fixtures/oauth-live.ts dropbox` and complete the browser sign-in. The smoke test leaves its clearly named review folder in the account.

References: [OAuth](https://developers.dropbox.com/oauth-guide), [HTTP API](https://www.dropbox.com/developers/documentation/http/documentation), [team root handling](https://www.dropbox.com/developers/reference/path-root-header-modes).
