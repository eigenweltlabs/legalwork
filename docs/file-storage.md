# Connected file storage

Settings → Integrations → **File storage** manages storage connections for
every project. Each enabled connection appears as a named root in Memory Drive
in each project.
The settings page provides provider cards, add/edit forms, a read-only connection
test, read/write access, pause/resume, and disconnect. Disconnecting removes the
configuration only; it does not delete source files.

## Providers

| Type | Configuration and authentication | Directory behavior |
| --- | --- | --- |
| Network share (SMB) | Network address, share name, optional folder prefix/domain, port (445 default), username/password. SMB 2.1/3 with required signing and optional required encryption. | Direct directory listing and native filename matching. |
| WebDAV | HTTP(S) endpoint, optional username/password. Works with standards-compliant WebDAV file servers. | Depth-one PROPFIND for browsing; explicit filename search walks descendants. |
| S3-compatible | Bucket, region, optional endpoint/prefix/path-style, access key + secret and optional session token; alternatively server AWS credentials. | ListObjectsV2 with `/` delimiter and continuation tokens. Covers AWS S3 and compatible APIs such as MinIO. |
| Azure Blob Storage | Account, container, optional endpoint/prefix, account key or container SAS. | Hierarchical blob listing with continuation tokens. |
| Google Cloud Storage | Bucket, project, prefix, optional service-account JSON; otherwise server application-default credentials. Custom endpoint for emulators. | Objects list with delimiter and page tokens. |
| SFTP | Host, port, username, absolute root, mandatory SHA256 host fingerprint; password or SSH private key with optional passphrase. | Direct children over SSH. Existing-file replacement uses the OpenSSH POSIX rename extension. |
| FTP / FTPS | Host, port, login, root, explicit TLS (default), implicit TLS, or plain FTP. | Direct FTP directory listing. Certificate validation remains enabled for FTPS. |

Cloud roots target existing buckets/containers. Folder creation uses zero-byte
directory markers. Account-based Drive/Dropbox/OneDrive connectors remain in the
existing Connectors tab. SMB connects directly without mounting the share. Local folders and NFS are not providers in this tab. Older local-folder connection records are ignored and
removed on the next settings write; their source files are untouched.

When using Bun, FTPS requires a server built/run with **Bun 1.4.2+**. The desktop's
Node runtime is also supported. Bun 1.3.9 intermittently
truncated successful TLS directory transfers in reference-service tests. The
same client passed 2,000 consecutive listings on Bun 1.4.2; release builds now
use that version, and older servers return an explicit FTPS runtime error.

## Memory Drive behavior

Root metadata comes from the local configuration store without touching any
provider. Expanding a folder fetches that folder only. S3, Azure and GCS use
provider pagination; SMB, WebDAV, SFTP and FTP return a direct-directory
listing and paginate it into 100-item UI pages. A provider failure is shown on
the affected folder with Retry, and does not block other roots.

Select a writable folder to upload multiple files, drop files onto it, or create
a child folder. New uploads reject existing names. Opening a file downloads a working
copy under `.legalwork/storage-downloads/` in the workspace and opens it in the
existing document sidebar, with the usual live editing tools and external-app
controls. Text, DOCX, XLSX and PPTX use the existing editors; PDF, image, audio
and video have previews. Office-format fidelity follows those editors.

Edits and editor/agent automatic saves update the working copy. **Save…** offers
**Save to [connection]** to publish it back, or **Save local copy…** to keep a
separate named file in the workspace. Local save never changes the connected
file; existing local names are protected. Read-only sources can still be edited
as local copies when the workspace permits writing. Working copies are retained
so drafts survive closing the viewer. **Open latest from [connection]** saves the current working copy locally and opens a fresh copy of the source, allowing recovery after a conflict.

Uploads and downloads stream through disk with bounded buffers; the artificial
50 MiB transfer limit is removed. Provider limits still apply (S3 currently uses
single PUT, with the provider's 5 GB limit). The legacy base64 API alone retains
a 50 MiB inline-response limit. The UI and agent use streaming/working-copy
endpoints. Preview/editor capabilities remain those of the existing viewers;
large text is paged by the agent without buffering the entire text in memory.
These connections are not automatically indexed in LegalMemory.

Every edit includes the version read when opening the file. S3/Azure use ETags,
GCS uses generations, and WebDAV requires a strong ETag for editing and also
checks a content hash to catch implementations that reuse ETags for rapid edits. A WebDAV
server without one remains browsable and supports new-file uploads.
SMB, SFTP and FTP saves compare content hashes before replacement. SMB/SFTP/FTP
stage replacements before renaming, and this server serializes mutations of
each connected path. SFTP servers lacking POSIX rename preserve the original
and reject replacement rather than truncating it. File-server protocols cannot
provide atomic compare-and-swap against external writers; an external change
between the final hash check and rename can still race. Cloud preconditions
provide stronger concurrency guarantees. Conflicts retain the editor's draft,
which remains in the workspace copy. Closing or reloading a dirty editor
requires an explicit discard.

## SMB and RA-MICRO shares

For a path like `\\OFFICE-PC\RA-MICRO\Documents`, enter address `OFFICE-PC`,
share `RA-MICRO`, prefix `Documents`, and the account that can access that share.
Enter the Windows domain separately when required. Signing is always required;
SMB 3 encryption can be required in Settings. NTLMv2 accounts are supported;
Kerberos-only authentication, DFS referrals and SMB 1 are not implemented.
Use the actual share address rather than a DFS namespace.

The agent's native `name` search uses SMB QUERY_DIRECTORY and reports
`search.scope: "folder"`. It matches names in the selected directory, with
100-result pages; it does not claim recursive or full-text search. The agent can
search multiple configured connections and must identify each folder searched.
SMB junctions/reparse points are excluded, and Windows traversal, device names,
alternate data streams and wildcard file paths are rejected.

This provides file access to shared RA-MICRO folders. It does not interpret
RA-MICRO databases, matter metadata or application-level permissions, and does
not register new files in E-Akte. Actual RA-MICRO/Windows installations were not
available for testing. Use share/account permissions appropriate to the files.
Staged replacements require directory rename/delete permissions and inherit
that directory's ACL, like a new uploaded file; external writers can still race
the final content check. Busy/locked files fail without truncating the original.

The pinned `smb3-client` dependency is alpha software. The checked-in pnpm patch
adds native search patterns, no-follow metadata, exclusive staging and replace
rename, fixes Samba directory continuation and no-match handling, and corrects
stream backpressure and initial credit accounting. It also applies idle timeouts
and releases cancelled streams/credit waiters. Both server and Electron package
include the patched dependency. Reference tests use real Samba 4.17.12 with
required SMB 3 encryption; a separate SMB 2.1 share verified required signing.

## Ownership and credentials

Only a host/owner can list or manage connection settings. Workspace viewers can
browse/download; collaborators can upload/edit when both the server and the
connection permit writes. Provider permissions also apply. Configuration is
kept outside the workspace in `file-storage.json` next to the server
configuration, or at `LEGALWORK_STORAGE_STORE` when set.

Personal connections are global: every saved connection appears in every
workspace and can be edited or removed from any of them. Each record keeps the
`workspaceId` of the workspace where it was added; it only keys the
connection's sign-in grant in `storage-oauth.vault`. Records saved per
workspace by earlier versions are read the same way without migration. Copies
with the same id are one connection; the newest wins and the next write drops
the others. Equal names (ignoring case) get a number in file order, for example
`Tresorit (2)`, until one is renamed. Personal cloud accounts (Google Drive,
OneDrive, SharePoint) stay limited to the owner and their managed agent. Team
connections, optional team installations and linked project folders stay per
workspace. The `storage.allowPersonal` firm policy hides personal connections in
every workspace.

The store uses atomic writes and mode `0600`. Credentials are stored on the
server as plaintext protected by filesystem permissions, not in browser
storage or workspace exports. API responses expose only the names of configured
secret fields; omitted secrets are preserved on edit, and explicit empty strings
clear them. Provider errors are sanitized to avoid returning credentials or
signed URLs. Protect the server account and use narrowly scoped provider
credentials. Connection testing lists a root and never writes a probe file;
success confirms read access, not write permission.

## API

All routes are under `/workspace/:id/storage` and use the existing LegalWork
authentication and role model.

| Method/path | Purpose |
| --- | --- |
| `GET /` | Owner: redacted connection settings |
| `POST /`, `PUT /:storageId` | Owner: add/update a connection |
| `POST /test?connectionId=…` | Owner: test submitted settings, retaining existing secrets when omitted |
| `DELETE /:storageId` | Owner: disconnect |
| `GET /roots` | Enabled root metadata, no provider access |
| `GET /:storageId/capabilities` | Read/write access and supported native search modes |
| `GET /:storageId/search?mode=…&query=…&path=…&cursor=…` | Scoped native search with provider pagination or truncation |
| `POST /:storageId/filename-search` | Literal, case-insensitive filename search across descendants: `{query, path?, cursor?}`; returns matches, `scanned`, and `nextCursor` while unfinished |
| `GET /:storageId/children?path=…&cursor=…` | One folder page, optional continuation cursor |
| `POST /:storageId/checkout` | Stream a source into a workspace working copy: `{path}`; returns local path, version, size and write capabilities |
| `POST/PUT /:storageId/content?path=…&version=…` | Raw streaming upload/create or versioned replacement |
| `POST /:storageId/from-workspace` | Publish `{path, localPath, mode, version?, contentType?}` from a workspace file |
| `POST /:storageId/local-copy` | Keep `{localPath, targetPath}` exclusively inside the workspace; does not write the source |
| `GET /:storageId/file?path=…` | Base64 content, content type, version and writable flag |
| `POST /:storageId/file` | New upload: `{path, dataBase64, contentType}` |
| `PUT /:storageId/file` | Edit: same body plus required `version` |
| `POST /:storageId/folders` | Create a folder: `{path}` |

Paths are relative to the connection root; empty path denotes the root for
listing only. Absolute paths, traversal, empty segments, backslashes and control
characters are rejected. Upload/edit operations are audited using the existing
workspace audit system.

## Google Drive metadata and reads

Whole-account Google Drive file reads and downloads use the final provider identity directly. Stale display ancestors do not define a folder boundary for that connection. Ordinary ID reads make two metadata requests, before and after content transfer, and compare file versions and shortcut target identities. Shortcuts additionally refresh their target metadata. Plain-name reads retain path resolution. Folder views and linked project scopes always resolve the complete ancestry, including after a download; mutations still validate their source and destination paths.

My Drive metadata is loaded only when needed for account browsing, personal-root path resolution or folder-reference namespaces. Existing folder namespaces remain compatible. Account-wide ancestry lookups, where required for browsing and mutations, use batches of at most eight concurrent requests and validate every parent edge in order. Failed lookups are inspected in path order, so later provider errors do not bypass earlier scope failures. Explicit folder views retain sequential resolution. There is no shared metadata cache or extended authorization lease.

## Provider-side sidebar copies

Memory Drive dragging retains `mode: "copy"`. The shared transfer endpoint selects `StorageAdapter.copyFile` for files in a same-connection copy when the adapter implements it. This branch does not create staging files, download source or destination content, or upload bytes. Folder copies enumerate a complete metadata snapshot, create the destination folder structure (including empty folders), and copy each file through the provider. File-count progress advances only after a copy is confirmed. Truncated listings are rejected before creating destinations.

Google Drive uses `files.copy` with `supportsAllDrives`. Native Google documents retain their provider format and title; the viewer's Office-export extension is not added to the native title. Returned metadata is checked against the expected destination and filename, plus binary size and MD5 checksum when supplied. OneDrive and SharePoint use the asynchronous `driveItem/copy` operation with conflict behavior set to fail where supported. The server waits for completion, then verifies the new file's metadata. Monitor URLs are restricted to HTTPS Microsoft endpoints; requests carry no OAuth token and redirects are never followed automatically.

Cross-connection copies and adapters without native copy support retain the verified streaming path. Native failures never trigger a streaming retry: copies may already exist or remain queued in the provider. The original is preserved, and the caller receives `storage_transfer_incomplete` with instructions to refresh both folders. Native copy does not alter the existing version-checked move or delete paths.

Provider references: [Google Drive files.copy](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/copy), [Microsoft driveItem copy](https://learn.microsoft.com/en-us/graph/api/driveitem-copy), [Microsoft copy monitoring](https://learn.microsoft.com/en-us/graph/long-running-actions-overview).

## Agent access

The bundled agent uses one tool set across all providers and multiple connections:

| Tool | Purpose |
| --- | --- |
| `storage_list_connections` | Discover enabled connections in the task's workspace; returns `connection_id`, name, type and write access without scanning files |
| `storage_get_capabilities` | Discover a connection's supported operations and native search modes |
| `storage_list_folder` | Read one folder page; pass its cursor to continue |
| `storage_search` | Default `path` mode finds text anywhere in full file paths, including matter/client folders, on every provider; native modes remain available. Each connection returns its own page or error |
| `storage_search_filenames` | Find filename text across descendants on any provider, using metadata listings; separate continuation cursor per connection |
| `storage_read_file` | Read bounded UTF-8 text or download a document into the workspace for existing document tools |
| `storage_write_file` | Create from text/a workspace file, or replace using the version returned by a read |
| `storage_rename` | Rename a file or folder within its current folder |
| `storage_create_folder` | Create a folder within a writable connection |
| `storage_transfer` | Move or copy a file or folder within or between connections; requires explicit mode, destination connection ID and existing destination folder path (empty for its root) |

Every file result retains its connection ID and root-relative path. Identical
filenames in different connections remain distinct. Binary files are downloaded
to `.legalwork/storage-downloads/`; editing this copy does not update the source
until `storage_write_file` succeeds. Read-only connections and viewer permissions
apply to agent writes just as they do to the sidebar. Provider credentials are
never included in tool results.

For matter questions, the agent searches connected firm records first. It uses
`storage_search` with `mode=path` for identifiers whose folder location is unknown,
then reads the matching documents before describing the work performed. This
metadata scan matches literal text case-insensitively; it does not read contents
or discover empty folders. Each page reports `scanned`, `complete`, and an optional
`nextCursor`. Continue unfinished connections before reporting no matches.
`storage_search_filenames` still matches only filenames, as does the sidebar.
A completed scan with no matches means no matching file paths were found in the
searched sources, not that the matter does not exist. Session history is reserved
for explicit chat-history requests; app databases, logs and disconnected-source
caches are not substitutes for connected records.

Optional team discovery stays quiet before this running app has loaded shared
connections for the signed-in firm. Failures no longer add a warning to personal
storage or agent discovery in that state. A failed refresh after shared
connections were loaded still reports their unavailability and discards their
credentials; explicitly requested admin changes still report errors.

| Provider | Native search exposed |
| --- | --- |
| S3-compatible, Azure Blob | `path_prefix`: case-sensitive start of a relative object path, with continuation pages |
| Google Cloud Storage | `path_prefix`, plus literal filename `name` matching via `matchGlob`, with continuation pages |
| WebDAV | `name` and/or `content` when discovered through RFC 5323; optional operators are probed if schema discovery is unavailable |
| SMB | `name`: native literal filename matching in immediate children of the supplied folder, with 100-result pages |
| SFTP, FTP/FTPS | No standard search; browse folders |

Native search respects the configured connection root and optional folder scope. It
does not build a LegalMemory index, extract matter/entity metadata, perform RAG,
or silently crawl folders. WebDAV content search follows the connected system's
semantics. WebDAV has no standard continuation cursor: partial or capped results
are marked `truncated`, and the agent must narrow the query. An unavailable or
unsupported source is an explicit per-connection error, never an empty success.

Memory Drive's **Search filenames** searches LegalMemory and every enabled
storage connection, including unopened folders. Results are grouped by connection
and show their relative path; opening a match uses the same workspace-copy viewer
as browsing. Search remains available when only external storage is connected.

The sidebar and `storage_search_filenames` use literal, case-insensitive substring
matching. S3, Azure and GCS enumerate flat metadata pages; directory protocols
walk folder listings. No file contents are downloaded or indexed. Each request
checks at most ten listing pages and returns at most 100 matches. An empty page
with `nextCursor` is unfinished. The sidebar continues until a display page is
ready or the source is exhausted; **Load more** continues longer result sets.
Changing the query stops the previous scan. Ordinary browsing remains lazy.
Large or distant connections can take longer; failures remain visible per source.
Listings are live, so concurrent external changes can affect pagination; refresh
to rerun the search. These filename scans are distinct from provider-native
content search and LegalMemory's indexed search.

Filename-search regression checks (2026-09-10):

- `pnpm --filter legalwork-server test`: 601 passed, 17 skipped.
- `pnpm --filter @legalwork/app test`: 413 passed.
- With the reference services running, `LEGALWORK_STORAGE_INTEGRATION=1 NODE_EXTRA_CA_CERTS=/tmp/legalwork-storage-fixtures/ftps-cert.pem pnpm --filter legalwork-server exec bun test src/file-storage.e2e.test.ts src/file-storage/filename-search.test.ts src/opencode-plugins/legalwork-storage-tools.test.ts`: 28 passed on Bun 1.4.2.
- Server build, app typecheck, `test:i18n`, and `pnpm build:ui` passed.
- Native Electron verification: mixed-source filename results, S3 result opening
  in the existing sidebar, spreadsheet rendering, and local/remote save choices.

## References and verification

The adapters follow the providers' reference APIs and use their maintained SDKs:

- [SMB QUERY_DIRECTORY](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-smb2/10906442-294c-46d3-8515-c277efe1f752) and [smb3-client](https://github.com/euricojardim/smb3-client)
- [S3 ListObjectsV2](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html)
- [Azure Blob hierarchical listing](https://learn.microsoft.com/en-us/azure/storage/blobs/storage-blobs-list-javascript)
- [GCS objects.list](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/list)
- [WebDAV RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html) and [webdav-client](https://github.com/perry-mitchell/webdav-client)
- [WebDAV SEARCH RFC 5323](https://www.rfc-editor.org/rfc/rfc5323.html)
- [ssh2-sftp-client](https://github.com/theophilusx/ssh2-sftp-client)
- [basic-ftp](https://github.com/patrickjuchli/basic-ftp)

See [reference fixture setup](../scripts/storage-fixtures/README.md) for MinIO,
Azurite, fake-gcs-server, Samba, WsgiDAV, AsyncSSH and FTP/FTPS services, integration
tests, an isolated dev app with seeded documents, and their backing data locations.
The dev app makes actual protocol requests to running reference services: MinIO,
WsgiDAV, AsyncSSH, and pyftpdlib. Azure and GCS tests use Azurite and
fake-gcs-server emulators, not live cloud accounts. This verifies protocol behavior
against those implementations; live-cloud credentials, IAM policies, and deployment
behavior still require testing with the target account. The normal API test suite
also uses controlled HTTP fixtures for edge cases such as weak ETags and oversized
files. WebDAV SEARCH discovery, native query construction and partial results
use HTTP contract fixtures; WsgiDAV does not implement SEARCH. Agent tests cover
multiple sources, per-source failures/cursors and workspace path confinement.
The live reference tests also run agent create/read/edit/download/save-back flows
over all eight protocol variants, including 51 MiB transfers, explicit local/remote saves and conflict retention. These test fixtures are separate from the dev
app connections.

Validation on Bun 1.4.2 (September 9–10, 2026):

| Check | Result |
| --- | --- |
| `pnpm --filter legalwork-server test` | 595 passed; 17 optional tests skipped |
| `pnpm --filter @legalwork/app test` | 410 passed |
| `pnpm --filter @legalwork/desktop test` | 101 passed; 1 skipped |
| Reference fixtures with `LEGALWORK_STORAGE_INTEGRATION=1` | 18 passed, covering seven provider types and both FTP/FTPS |
| Working-copy/path tests | 3 passed; workspace escape, interrupted downloads, existing-file protection, Windows names |
| WebDAV SEARCH and agent contract tests | 10 passed; multiple sources, partial failures, cursors, scoped queries and document save-back |
| Server/app typechecks, app `test:i18n`, and `node scripts/i18n-audit.mjs --ci` | Passed |
| `pnpm test:e2e` | Passed with an isolated workspace and OpenCode sidecar |
| Server `build`, `build:bin`, and `pnpm build:ui` | Passed; existing UI chunk-size warnings remain |
| Built Node modules with TypeScript stripping disabled | Imported successfully; seven adapters verified, including encrypted SMB with a 51 MiB hash check and versioned writes |
| Built storage plugin + running OpenCode engine | All seven tools registered with argument schemas; packaged Node plugin searched SMB and GCS together and read the SMB working copy |
| Compiled server HTTP smoke test | All six roots listed/read successfully |

Browser verification covered adding/testing/editing settings while retaining
hidden credentials, lazy nested folder requests, sidebar upload and folder
creation, text and DOCX saves verified in the source files, stale-write
conflicts retaining drafts, unsaved-change confirmation, and read-only FTPS. Sidebar regression checks cover opening storage tabs outside
a chat, source isolation, tab deduplication, transcript refreshes, and cancellation
of tab close/switch with an unsaved draft. The September 10 follow-up also verified a 51 MiB upload through the browser file picker, SMB text local-save/source-unchanged followed by explicit publish, a CSV cell edit published through the shared Save menu, a DOCX edit verified in the Samba source, and opening the latest source into a fresh working copy.


The disconnect regression now covers the active Electron profile, immediate
revocation within an existing turn, and failures reported by the running engine.
Large LegalMemory JSON pages and storage tool results retain line breaks so the
agent can search saved output. The checks use synthetic data.

To exercise the real engine with deterministic local MCP/model fixtures, run
`pnpm --filter legalwork-server build`, then
`LEGALWORK_OPENCODE_BIN=/path/to/opencode pnpm --filter legalwork-server exec bun ../../scripts/storage-fixtures/agent-lifecycle-check.ts`.
The check verifies a large result, grep of its saved output, and a rejected call
following disconnect with no second request reaching the MCP fixture.

Validation: `pnpm --filter legalwork-server test` (613 passed, 17 optional tests
skipped), `pnpm --filter @legalwork/app test` (413 passed),
`node --test apps/desktop/electron/runtime.test.mjs` (17 passed), server build,
server/app typechecks, and the real-engine check above passed.

Matter-search follow-up validation:

- `pnpm --filter legalwork-server test`: 622 passed, 11 optional tests skipped.
- `pnpm --filter @legalwork/app test`: 413 passed; server build and app typecheck passed.
- `LEGALWORK_STORAGE_INTEGRATION=1 NODE_EXTRA_CA_CERTS=/tmp/legalwork-storage-fixtures/ftps-cert.pem pnpm --filter legalwork-server exec bun test src/file-storage.e2e.test.ts` (Bun 1.4.2): 18 passed against all eight reference services, including recursive agent path searches.
- Two manual replays with the original model and live connected storage: an existing matter was found via path search and source documents were read; an absent identifier finished after connection discovery and one complete path scan, without searching session history or internal app data. Python was used only to extract downloaded Word documents. These observations are not a deterministic model-routing guarantee. Private transcripts and corpus files are not included here.
- In the normal dev profile, Settings and Memory Drive returned no initial team-sync warning, personal storage remained searchable, and LegalMemory remained disconnected.

Viewer/navigation follow-up validation:

- `pnpm --filter @legalwork/app test`: 416 passed, including independent pane state and migration of saved layouts.
- `pnpm --filter @legalwork/app typecheck` and `pnpm build:ui`: passed; existing bundle warnings remain.
- Native Electron: opened nested storage and workspace files with the viewer to the left of navigation; switched sidebars, closed/reopened each pane, and resized/reopened the viewer. Expanded storage folders, the workspace folder, and viewer width were retained. Navigation panes stay mounted after their first use; expanded folders are retained during these interactions, not across an app restart.

Local/Team installation follow-up:

- File storage uses the same Local/Team scope control as the other integrations. Local lists personal and installed team connections; Team lists the firm's shared catalog. Optional connections are installed per workspace. Admins can instead add a connection automatically for everyone from LegalWork or the platform. Existing shared connections retain their automatic behavior.
- Uninstalling an optional connection removes its root and rejects subsequent file/search calls. Shared credentials are never copied into the local installation record. Changes to installed team configuration continue to sync; missing optional discovery stays quiet.
- `pnpm --filter @legalwork/app test`: 417 passed. `pnpm --filter legalwork-server test` on Bun 1.4.2: 624 passed, 11 optional tests skipped. App/server typechecks, app `test:i18n`, server build and `pnpm build:ui` passed. An initial Bun 1.3.9 run timed out starting the unrelated OAuth fixture; the complete rerun passed.
- The platform's cross-repository integration suite passed all 35 tests against real PostgreSQL and MinIO, including optional install/uninstall, agent search/read revocation, automatic policy enforcement and local promotion. Native Electron verified the scope tabs and empty state; synthetic UI fixtures verified member/admin controls.

Optional S3 request headers:

- Local and Team S3 forms accept one `Name: value` per line. Headers use the secret store, stay redacted in settings/agent metadata, preserve omitted values on edits, and support explicit removal. Team values are included in the platform's encrypted configuration. The SDK applies headers before signing every S3 request, including search, reads, streamed writes and retries.
- Duplicate/malformed headers and overrides of SDK-managed signing, transport or conditional-save headers are rejected. Other providers are unchanged.
- Verification: `pnpm --filter legalwork-server test` on Bun 1.4.2: 626 passed, 11 optional tests skipped. `pnpm --filter @legalwork/app test`: 417 passed. App/server typechecks, app `test:i18n`, server build and `pnpm build:ui` passed. The platform integration suite also exercises real PostgreSQL and MinIO through LegalWork, including signed custom headers in agent search/read/write. Controlled HTTP fixtures verify headers on each operation and retry. UI form checks use synthetic settings.

Tresorit compatibility has been reviewed against its [API reference](https://github.com/tresorit/s3-api#technical-limitations), but has not been verified against a live Tresorit deployment. For existing files, set the optional header to `X-Return-Missing-Metadata: true` and enable path-style URLs. The adapter already uses single-request uploads; Tresorit limits these to 5 GB. Its documentation describes recursive root-only REST listing and no empty folder creation. Prefix/delimiter listing, initial discovery latency, streamed payload support and conditional overwrites still need target verification before advertising the complete Memory Drive and agent-search flow as supported.

## Box

Box connections use a personal sign-in and appear in Memory Drive. Leave the folder empty to use all files, or choose a Box folder link or ID. Read-only connections request `root_readonly`; writable connections request `root_readwrite`. Existing file previews, local copies, uploads, remote saves and agent tools use the same storage interface.

The adapter supports marker-based folder listing and native filename/content search within the selected folder. Box's search index can take time to reflect changes; a broad search may require narrowing after Box's 10,000-result limit. Transfers of 20 MiB or more use upload sessions with checksums and conditional commits.

Box requires a confidential application secret, so authorization goes through the platform's Box broker with a PKCE-bound desktop callback. The app secret is never bundled with LegalWork. Personal access and rotating refresh tokens stay in the encrypted local vault and are not synchronized with team settings. The broker does not persist them or transfer documents.

For a separately hosted broker, set `LEGALWORK_STORAGE_BOX_OAUTH_URL` to its `/api/storage-oauth/box/` endpoint and `LEGALWORK_STORAGE_BOX_CLIENT_ID` to the matching application ID.

Validation: `pnpm --filter legalwork-server test`, server/app typechecks and app tests. Opt-in live checks: set `LEGALWORK_OAUTH_TEST_DIR` to a private directory, then run `bun scripts/storage-fixtures/oauth-live.ts box` and `bun scripts/storage-fixtures/oauth-transfer-live.ts box`. These create synthetic files in the connected test account.
