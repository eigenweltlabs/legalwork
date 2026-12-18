# Projects and Legal storage (design)

Status: in progress on `claude/global-files`. Replaces the "project is a folder"
model of this branch. Nothing here has shipped; `0004_drive_folders.sql` never
left this branch, so it is replaced, not migrated.

## The model in one paragraph

A **project** is a database item: name, details, instructions, people, notes,
Tabular Reviews, tasks, calendar, and a list of **folder connections**. A
folder connection is only a reference to a folder somewhere: Legal storage,
SharePoint / OneDrive / Google Drive (connector), or a folder on this
computer. The first connection is the project's **main folder**. The project's
name is independent of any folder name. **Legal storage** is the firm's
document management system (DMS): folders, files, revisions, trash, audit,
folder permissions. It knows nothing about projects. Matters and clients live
in the Back Office; a Legal storage folder may reference one.

## 1. Legal storage at the firm (data service)

Module `data-service/core/src/dms/`, routes `data-service/core/src/routes/dms/**`,
migration `0005_legal_storage.sql` (replaces `0004_drive_folders.sql`).

### Tables

- `dms_folders(id uuid pk, org_id, parent_id uuid null, name, owner_user_id,
  access 'org'|'members' default 'members', org_role 'viewer'|'editor'|'manager'
  default 'editor', record_kind null|'client'|'matter', record_id text null,
  created_at, updated_at, deleted_at null, deleted_by null, deletion_id uuid null)`.
  Live names are unique per parent, case-insensitively.
- `dms_folder_members(folder_id, user_id, role, added_at)`.
- `dms_files(id uuid pk, org_id, folder_id, name, current_revision int,
  created_at, updated_at, deleted_at, deleted_by, deletion_id)`. Live names
  unique per folder, case-insensitively.
- `dms_revisions(file_id, number, sha256, size, content_type, created_by,
  created_at, restored_from int null)`, pk `(file_id, number)`. **Append only**:
  a trigger rejects UPDATE and DELETE.
- `dms_chunks(org_id, sha256, chunk_index, object_key, size, uploaded_at)`,
  pk `(org_id, sha256, chunk_index)`. Content addressed per firm, so copies,
  moves and restores never upload again. Never deleted while a revision names
  the sha (and no purge exists yet), so every revision stays readable.
- `dms_audit(id bigserial, org_id, at, user_id, action, folder_id, file_id,
  revision, details jsonb)`. **Append only** (trigger). Actions:
  `folder.create|rename|move|share|link|delete|restore`,
  `file.upload|rename|move|delete|restore|revision.restore`, `file.download`.

### Storage backbone

Bytes go only through `ObjectStore` (`data-service/core/src/storage/object-store.ts`:
put, get, copy, remove, uploadLink, downloadLink). DMS code never imports the
S3 SDK. S3 is today's only implementation; an Azure Blob store implements the
same interface (SAS links for uploadLink/downloadLink). Uploads: 8 MiB chunks,
presigned PUT to `uploads/dms/<org>/<sha>/<index>/<uuid>`, confirmed by copy to
`dms/<org>/<sha>/<index>/<uuid>`. Max file size 256 MiB (as projects).

### Permissions

Rank = max over the folder and its ancestors of: owner → manager; `access='org'`
→ `org_role`; member → member role. Viewer reads and downloads. Editor also
uploads, creates folders, renames, moves within what they edit, deletes to
trash, restores. Manager also changes sharing and the Back Office link. Files
take their folder's rank. Org admins get no implicit access. Folders above
something visible that the caller cannot see come back as **name only**
(`limited`): id, name, parent only.

### HTTP API (all JSON, data token auth, `/api/dms`)

| Route | Does |
| --- | --- |
| `GET /folders?parent=<id>` (no parent = top) | `{ folder?: DmsFolder, path: DmsCrumb[], folders: DmsFolder[], files: DmsFile[] }`. Top also returns name-only folders that lead to shared items. A name-only folder lists only its children that lead on. |
| `GET /folders?recordKind=client\|matter&recordId=<id>` | `DmsRecordFolders`: `{ record, folders: { folder, path }[] }`, the live folders naming that record that the caller may open (never a name-only one), sorted by path, at most 100. An older service answers the top listing; the local server reads that as none. |
| `GET /folders/:id` | `{ folder, path, inherited: DmsInherited[] }` |
| `POST /folders` `{ id?, parentId, name }` | create (editor on parent; top: anyone) |
| `PATCH /folders/:id` `{ name?, parentId?, access?, orgRole?, members?, record? }` | rename/move (editor; move needs editor on both), sharing and record (manager) |
| `DELETE /folders/:id` | to trash with everything in it (one `deletion_id`) |
| `POST /folders/:id/restore` | from trash (name taken → `name (2)`) |
| `GET /folders/:id/tree` | everything visible below, for mirrors: `{ folders: {id, path}[], files: {id, path, revision, sha256, size, updatedAt}[] }` (paths relative, `/`-joined) |
| `POST /folders/:id/access` `{ userIds }` | `{ access: { userId, role: DmsRole | null }[] }`: who of these can open it (anyone who can see the folder may ask) |
| `GET /folders/:id/audit?cursor=` | manager only, newest first |
| `POST /blobs/:sha256` `{ size }` | `{ chunks: { index, url?, present }[] }` (≤4 links per call, like projects) |
| `POST /blobs/:sha256/:index` | confirm a chunk |
| `POST /files` `{ folderId, name, sha256, size, contentType?, ifRevision? }` | new file, or a new revision of the live file with that name. Existing file without matching `ifRevision` → 409 `{ file }`. |
| `GET /files/:id` | `{ file, revisions: DmsRevision[], path }` |
| `GET /files/:id/content?revision=` | `{ size, sha256, links: string[] }` (audit `file.download`) |
| `PATCH /files/:id` `{ name?, folderId? }` | rename / move |
| `DELETE /files/:id?ifRevision=` | to trash |
| `POST /files/:id/restore` | from trash |
| `POST /files/:id/revisions/:n/restore` | new revision with revision n's content |
| `POST /files/:id/copy` `{ folderId, name? }` | copy (same chunks) |
| `GET /trash` | deleted folders/files the caller may edit, newest first: `{ items: DmsTrashItem[] }` (a deleted folder once, not its contents) |

Types live in `packages/types/src/legal-storage.ts` (wire contract, shared with
the local server and the app).

## 2. Projects at the firm

Migration `0002_project_items.sql`. Projects lose everything the folder model
added (`kind='folder'`, `parent_id`, `org_role`, member roles): sharing is
project scoped again, `access` org|members with `memberIds`, exactly as on
`origin/dev`.

- `project_folders(project_id, id uuid, position int, kind 'legal-storage'|'cloud',
  name, folder_id uuid null, remote jsonb null, added_by, updated_at, deleted_at)`:
  the connections the owner shares with the project. Folders on someone's
  computer never go to the firm. `GET/PUT /api/projects/:id/folders`
  (PUT replaces the list; editor). From template 13 the firm keeps them as
  Back Office records (`folderConnections`, docs/back-office.md, "Folder
  connections") once a project has its record; these routes then answer from
  the records.
- `project_items(project_id, kind 'note'|'review', key text, body text, seq bigint,
  updated_by, updated_at, deleted_at)`, pk `(project_id, kind, key)`. Notes are
  Markdown, keyed by their file name (`<title>-<8hex>.md`); reviews keyed by
  their path under `reviews/` (`<uuid>.json`, `history/<uuid>-<uuid>.json`).
  `GET /api/projects/:id/items?since=<seq>` → `{ items, seq }` (deleted ones as
  tombstones). `PUT /api/projects/:id/items` `{ kind, key, body, ifSeq? }` →
  409 `{ item }` when `ifSeq` is stale. `DELETE ...items?kind&key&ifSeq`.
  Replaced from template 12: notes and reviews are Back Office records, and
  these routes answer `409 update_required` ("Update LegalWork to keep syncing
  notes and Tabular Reviews."); the firm moved their rows once (`projectItems`).

Project file sync (`project_files`) stays only for projects made before this
change (legacy layout).

## 3. Projects on this computer (local server)

### Record

`ProjectDetails` (`<home>/.legalwork/project.json`) gains `layout: 2` and
`folders: ProjectFolder[]` (type in `packages/types/src/workspace.ts`):

```ts
type ProjectFolder = {
  id: string;                       // uuid, stable
  kind: "legal-storage" | "cloud" | "local";
  name: string;                     // the folder's name when linked (display)
  folderId?: string;                // legal-storage: DMS folder id
  remote?: ProjectRemoteFolder;     // cloud: connector reference (existing schema)
  path?: string;                    // local: absolute path on this computer
  shared: boolean;                  // shared with the project's people (never for local)
};
```

Layout 2 projects have **no content folder** (`contentPath` unset). The home
`<Projects>/<ws_id>` is only the engine's folder: `.opencode/`, `.legalwork/`,
and `Notes/` (notes live here now). Tabular Reviews stay in
`.opencode/legalwork/reviews/`. Both sync as Back Office records (`notes`,
`reviews`, `reviewRuns`; docs/back-office.md, "Notes and Tabular Reviews"),
no longer as `project_items`. Projects without `layout: 2` keep working as before (legacy):
their content folder shows as their main folder, read-only in shape. They
move to layout 2 as §9 describes.

### Creating

`POST /workspaces/local` gains `folders?: ProjectFolderInput[]`
(`{ kind: "legal-storage", folderId } | { kind: "legal-storage-new", parentId?: string | null, name } | { kind: "local", path } | { kind: "cloud", remote }`).
None given → the default, as on dev: the project's own plain folder on this
computer, `<home>/files`, whether or not it is signed in to a firm. Create
project shows no folder until one is added. The new project is layout 2. A
bare `folderPath` (older callers, Templates → workflows, a desktop config
import) is layout 2 too: the folder is registered as before and then
converted like a legacy project (§9), so it is the main connection and what
an older app kept for it there carries over.

### Connections API (local server, `/workspace/:id/project/folders/v2`)

- `GET` → `{ folders: ProjectFolderStatus[] }` (connection + `localPath?`
  (where the agent reads it) + `location` label + `state: "ready"|"online"|"syncing"|"copying"|"no-access"|"missing"|"offline"`).
- `POST` `{ folder: ProjectFolderInput }` add; `DELETE /:folderId`; `POST /:folderId/main` make main.
- `POST /:folderId/here` `{ path }`: where this computer has the folder: a
  colleague's drive or sync-app folder (kept on this computer only), or the
  owner's own `local` folder after a move or rename.
- `POST /:folderId/copy-to-legal-storage` `{ parentId: string | null, name }`:
  creates the Legal storage folder, uploads everything (recursively, skipping
  hidden and temp files), seeds the mirror with what it uploaded, replaces the
  connection in place (same id and position). The original folder is untouched.
  Allowed for `local` and `cloud`.

### Agent access and mirrors

Each connection resolves to a folder on this computer: `local` → its path;
`legal-storage` → its mirror. The engine gets an `external_directory` allow
rule for each resolved path (`buildLegalworkRuntimeSettings`), and the app
state reminder lists the project's folders (name, kind, path) so the agent
knows where to look. A `cloud` connection to connected storage (SharePoint,
OneDrive, Google Drive via a connector) is never copied to this computer: it
shows as `online` when this computer has that connection
(`file-storage/cloud-connections.ts`), else `no-access`. The agent browses and
reads it with the storage tools (`project:<id>`), works on a downloaded copy
and saves back with `storage_write_file`. Whoever wants its files on disk
uses the service's own sync app and connects that folder instead (a `local`
connection in a sync app). A `cloud` connection to a colleague's drive or
sync-app folder (`legalwork:shared-folder`) opens where this computer has
that folder (§4).

Legal storage mirror (`apps/server/src/legal-storage/mirror.ts`): one mirror
per Legal storage folder per computer at `<runtime dir>/Legal storage/<name> (<id8>)/`.
A connection whose folder lies inside an already mirrored folder uses that
mirror's subfolder, so no folder is synced twice, whichever projects link it.
A mirror is kept while any project on this computer connects it (or a folder
inside), and removed after a last push when none does. Sync: on start, every
60 s, on local changes (watcher, debounced) and before a chat turn
(`POST /workspace/:id/project/folders/v2/sync`). Three-way per file against
the last synced revision (local state in `runtime.sqlite`, table
`legal_storage_mirror_files`): only remote changed → download; only local
changed → upload as a new revision (`ifRevision`); both → keep the firm's,
upload ours beside it as `<name> (<member's name>, <YYYY-MM-DD HH.MM>).<ext>`;
local delete → trash at the firm, but more than 10 at once (and more than half
the folder) wait until the user allows them (`.../allow-deletions`); remote
delete → remove locally (if unchanged here, else re-upload). A folder the user
may only view uploads nothing: a file changed here goes back to the firm's and
the change stays here beside it, named as in a conflict.
Hidden files, `~$*` and `.DS_Store` are skipped.

### Sharing (project scoped)

The project's Share dialog: people (Everyone in your firm / members) as on
`origin/dev`, and "What is shared" as there: first **Folder connections**
(each with its switch, on by default: colleagues get the connection, never a
copy or new access), then reviews, notes, recordings, calendar, tasks and
details (no documents row: the connections replace it). Recordings are the
project's, never a folder's: the recorder keeps finished linked recordings in
step with `<project home>/recordings/<id>/` (files plus `recording.json`,
never paths), which syncs with the firm's project file storage
(`project_files`, scope `recordings`); a colleague's recorder takes them in
as the project's, marked `sharedBy`. One gone from either side leaves the
other (a computer's own recording only leaves the project). Always in sight
below it: each folder only on this computer, which cannot be shared, with
**Copy into Legal storage…**, and who can't open an included Legal storage
folder. A local folder in a sync app's
folder or on a network drive can be shared: it goes to the firm as a `cloud`
connection whose remote is a shared-folder reference
(`legalwork:shared-folder`, service or server/share plus path, never files),
and a colleague's computer opens it where it has the same folder, else
"missing". Matching (`shared-folders.ts` `locateSharedFolder`): only the same
service (OneDrive and SharePoint as one: Windows names a synced SharePoint
library OneDrive's); Google Drive's top folder (My Drive, Shared drives) in
any language, so the path below it is compared. A folder is used on its own
(`at`) only when it is surely that folder: its marker names the connection,
or it is at a place that is the same for everyone (a share, a SharePoint
library, a Google shared drive: `certainPlace`). Else a folder that may be it
is offered (`found`, "This may be it"), e.g. one of that name in a personal
area. The marker: the owner's computer writes `.legalwork-folder.json`
(connection ids) into each folder a synced project shares from a drive or sync
app, in its sync round, so folders shared before markers get one too (best
effort; a dot file, so never synced or copied as a document). On Windows it
also gets the hidden attribute (`windows-native` `setFileHidden`), there and
on each colleague's computer where the folder resolves; a rewrite (by
rename: Node can't overwrite a hidden file in place) is hidden again. Hidden
in sight is preferred over synced: a sync app that skips hidden files leaves
the folder to be found by where it is. Tresorit Drive drops the attribute once
the file is uploaded, so there it stays visible, and it syncs (tested
2026-12-09: VM's Tresorit Drive → Mac's Tresorit folder in ~10 s).
A colleague's hand-chosen folder must match by place or by marker. The owner
whose own `local` folder was moved or renamed picks it again (`POST …/:id/here`,
same id; shared, it must still be on a drive or in a sync app, and the new
place is pushed). Which sync apps carry the marker (research 2026-12-09;
"hidden" means a leading dot or, on Windows, the hidden attribute; none keeps
the attribute on other computers, so each hides it there itself):
Nextcloud yes (default since 2018); Dropbox yes; Tresorit Drive yes (tested,
attribute dropped on upload); Google Drive for desktop dot files yes, hidden
attribute unknown; OneDrive unclear (Microsoft says hidden files don't sync,
users report they do); ownCloud no by default; Box Drive and Synology Drive
never. Without it the folder is found by where it is. Further limits: a
read-only folder takes no marker, and a DFS path and the server behind it are
not matched. For each shared Legal storage folder
the dialog asks the firm who of the project's people can open it
(`POST /folders/:id/access`) and notes: "Ben can't open “Acme”. Share the
folder in Legal storage too." with **Share folder…** (the folder's own share
dialog). Other shared folders show an ⓘ that opens a note on click: LegalWork
can't see who can open them, so the owner makes sure they can.

A colleague's computer registers an arriving project as layout 2 with the
shared connections, pulls notes and reviews, and mirrors the Legal storage
folders it may open (others show "No access").

## 4. Files page = Legal storage DMS

The `firm` root is served by `legalStorageAdapter` (a `StorageAdapter` over
`/api/dms`), not a local mirror. The old full-tree `Drive` mirror
(`drive-sync.ts`), project folders in listings, the "Local projects" root and
"Make this a project" go away. New on the Files page for Legal storage:
**Versions** (list, download, restore) per file, **Trash** (restore), folder
**Share…** and **Link to client** / **Link to matter** backed by the DMS. Opening a file
uses the existing working copy flow (check out, save back as a new revision).

## 5. Local server routes the app calls

Existing Files routes keep their shape for the `firm` storage id
(`/workspace/:id/storage/firm/children|file|content|folders|rename|transfer|...`,
`folder-sharing`, `folder-link`); entries carry the DMS id in `StorageEntry.id`.
New:

| Route | Does |
| --- | --- |
| `GET /workspace/:id/storage/record-folders?directoryId=&objectId=&recordId=` | `{ folders: RecordFolder[] }`: the folders naming a client or matter, for the Create project dialog. Legal storage's (only for a record of the firm's directory; none when the firm is unreachable or older), then folders on drives here from `drive_folder_links` in runtime.sqlite (written by `folder-link`, noted when a drive listing shows a folder's `.legalwork-folder.json`; each row checked against that file before answering, stale rows dropped). Drives are never searched. |
| `GET /workspace/:id/storage/firm/versions?path=` | `{ fileId, revisions: DmsRevision[] }` |
| `POST /workspace/:id/storage/firm/versions/restore` `{ path, revision }` | `{ revision: DmsRevision }` |
| `POST /workspace/:id/storage/firm/versions/open` `{ path, revision }` | saves that revision to a temp copy and returns `{ localPath }` for the app to open read-only |
| `GET /workspace/:id/storage/firm/trash` | `{ items: DmsTrashItem[] }` |
| `POST /workspace/:id/storage/firm/trash/restore` `{ kind, id }` | `{ ok: true }` |
| `GET /workspace/:id/project/folders/v2` (all `:folderId` below are `:connectionId`) | `{ layout: 2 \| "legacy", folders: ProjectFolderStatus[] }` |
| `POST /workspace/:id/project/folders/v2` `{ folder: ProjectFolderInput }` | `{ folders }` |
| `DELETE /workspace/:id/project/folders/v2/:folderId` | `{ folders }` |
| `POST /workspace/:id/project/folders/v2/:folderId/main` | `{ folders }` |
| `PATCH /workspace/:id/project/folders/v2/:folderId` `{ shared }` | `{ folders }` |
| `POST /workspace/:id/project/folders/v2/:folderId/copy-to-legal-storage` `{ parentId, name }` | `{ folders }` |
| `POST /workspace/:id/project/folders/v2/sync` | `{ ok: true }` |
| `GET /workspace/:id/project/folders/v2/access` | `{ gaps: ProjectFolderAccessGap[] }` for the project's people |

`POST /workspaces/local` takes `folders?: ProjectFolderInput[]` (see §3).

## 6. Review outcome (binding; overrides the sections above where they differ)

Firm:
- Keep `0004_drive_folders.sql` as applied. New `0005_legal_storage.sql`
  creates the DMS tables plus `project_folders` and `project_items`, deletes
  `kind='folder'` project rows (dev data only) and drops `projects.parent_id`.
  Project roles (`org_role`, member `role`) stay: projects are shared with
  roles, project scoped. Drive routes (`/api/drive/**`) go away.
- Every new table: `org_id`, FORCE RLS with the `tenant_isolation` and
  `service_access` policies and grants, like the existing tables.
  `dms_revisions` gets `org_id`. Append-only triggers follow
  `back_office_revision_immutable`. `dms_audit` has no foreign keys.
- Names: NFC-normalized; one live name per parent across folders and files
  (lock the parent row `FOR UPDATE`, check both tables). Top-level folder
  names are unique per owner only, never across the firm (no leak of private
  names). Moves take a per-firm advisory lock and refuse cycles.
- Trash: the rank walk includes deleted rows; restoring an item whose parent
  is still in trash → 409 naming that folder. Ids are kept on restore.
- Chunks: `POST /blobs/:sha` takes `{ size }` (size 0 allowed) and answers in
  the project route's shape `{ uploads: { index, url }[] }`; a chunk counts as
  present only when the caller uploaded it or can read a revision with that
  sha. The first revision naming a sha makes the server hash the chunks
  (`dms_blobs(org_id, sha256, size, verified_at)`); a mismatch → 422.
- `POST /files` and `DELETE /files/:id` take `ifSha256` (current revision's
  sha). `POST /files` without it means create only (409 if a live file has
  that name). 409s use the `{ code, message, file }` envelope.
- Sharing is `PUT /folders/:id/sharing` (`DmsSharingInput`); `PATCH` only
  renames, moves and sets `record`. No `POST /files/:id/copy`.
- Limited (name-only) folders stay (the user chose the SharePoint way); they
  are `DmsLimitedFolder`, no owner or members.
- `project_items`: per-project counter under the project row lock (as
  `nextFileSeq`); the conditional token is the body's sha256 (`ifSha256`);
  raise the body limit for these routes (reviews exceed 64 KiB).
- `project_folders`: per connection, `PUT /api/projects/:id/folders/:connectionId`
  and `DELETE`, `GET /api/projects/:id/folders`.

Local server:
- Layout 2 keeps `contentPath` = the main connection's local path (mirror or
  local folder), updated when the main folder changes, so the ~80 callers and
  the engine permission rules keep working. A main folder whose mirror is not
  ready yet (Legal storage or cloud) has `<home>/files` as content path; what
  is saved there moves into the mirror once it is ready.
- No new sync engine: Legal storage mirrors run `syncProjectFiles` over a DMS
  `StorageAdapter` (version = sha256, recursive paths from `/tree`), one
  serialized queue per mirror root that merges timer, watcher, before-chat and
  copy triggers. 403 counts as a file-level failure; a viewer's mirror is
  read-only for the agent (read/list allowed, edit denied).
- Mirror folders are named by id: `<runtime dir>/Legal storage/<folderId>/`.
  Linking an ancestor of a mirrored folder: push the child, then retire it.
  Remove a mirror only with nothing pending, held or conflicting.
- Notes and reviews sync with the existing notes and review sync code over an
  items `StorageAdapter` (version = body sha256).
- Routes take `:connectionId`. Cloud input is `{ kind: "cloud", connectionId, path }`.
- Copy into Legal storage: local and cloud folders (a cloud folder is
  downloaded through its connection once; the original stays untouched); idempotent (re-run skips
  what is already there by name and sha); the connection shows `copying`
  while it runs.

## 7. Decisions taken without the user (review in the morning)

1. Notes and reviews: local files in the engine folder, rows at the firm.
2. ~~Existing projects are not migrated.~~ Replaced (the user wants one
   model): legacy projects move to layout 2 in four steps, §9.
3. Default folder: the project's own folder on this computer, `<home>/files`
   (no folder is made in Legal storage unless one is chosen).
4. ~~Cloud connections are mirrored like Legal storage folders.~~ Replaced
   (the user's call): connected storage stays online, reached through its
   connection; it can still be copied into Legal storage.
5. No purge/retention yet: trash and revisions are kept forever.
6. No admin takeover of an owner's folders yet (an owner who leaves keeps them).
7. The audit log is written and shown to a folder's managers under **Activity…**.

## 8. State and known limits (built 2026-12-03/04, not deployed)

Tested live with two synthetic colleagues (Anna, Ben) against the local dev
firm: project creation with the default Legal storage folder (dialog and
onboarding), mirror sync both ways with revisions, Versions (restore), Trash
(restore), sharing a project with the access note and **Share folder…**, the
colleague's mirror starting once the folder is shared, notes as project items
both ways, Copy into Legal storage (nested folder reuses the parent mirror),
engine access rules for every connected folder, a cloud folder on a local
WebDAV share (sync both ways, Copy into Legal storage), Files page New folder,
Rename and Share with roles (a viewer can't write), a private project staying
invisible to colleagues, and an agent turn against a local stand-in model:
the agent got the project's folders in its context and wrote a file into the
Legal storage main folder, which reached the firm. Not run live: a real
SharePoint or Google Drive account, a computer without a firm.

Known limits:
- Tabular Reviews sync as items with portable document references
  (`lw-folder:<connectionId>/<path>`); a reference into a folder a colleague
  doesn't have stays unavailable for them.
- Online connected storage is not tested live with SharePoint or Google Drive accounts.
- Projects made before this change move to layout 2 only when not at the
  firm (§9, steps 1–2 built); those at the firm, shared or not, wait for the
  guided migration (step 3).
- Admin takeover of a departed owner's folders and a purge
  or retention policy are not built.
- `0005_legal_storage.sql` deletes `kind='folder'` project rows and drops
  `projects.parent_id`: safe because 0004 and 0005 ship together in core
  0.2.0, so no firm database ever holds 0004's folder rows.

## 9. Moving legacy projects to folder connections

The user decided (2026-12-09) that only layout 2 remains. Four steps:

1. **No new legacy projects.** Built. Every creation path makes layout 2: the
   dialogs, onboarding and the Word add-in send `folders`; a bare
   `folderPath` on `POST /workspaces/local` is registered and then converted
   as in step 2 (`migrateLegacyProject(…, { created: true })`), so the same
   folder again is still the same project.
2. **Automatic migration on the owner's computer.** Built
   (`apps/server/src/project-legacy-migration.ts`), for every legacy project
   that is **not at the firm**: no sync link on this computer, no
   `syncProjectId` in its record, no pending offer. Not projects (wikis, the
   assistant, time keeping) never move. It runs once per project in the
   background after start (`startEmbeddedServer`, `cli.ts`), when project
   homes are prepared and the engine runs; the engine's rules follow through
   `connectionsChanged`. No file moves:
   - the content folder → the main `local` connection (same path; `shared`
     when it is on a network drive or in a sync app, as `resolveFolderInput`);
   - `localFolders` → `local` connections (same ids);
   - `remote.folders` storage links (not taken off here) → `cloud`
     connections with the same ids and `remote`;
   - colleagues' `sharedFolders` (not taken off here, not one of this
     computer's own folders) → `cloud` connections with the shared-folder
     reference;
   - more than 30 together → it stays legacy.
   Notes: legacy notes are `<content>/Notes/*.md`, layout 2 reads
   `<home>/Notes`. From the project's own folder (`<home>/files`) they move;
   from a folder the user chose they are copied, so nothing leaves a folder
   the user or a colleague on the same drive sees; a note of the same name
   with other content is kept as `<name> (2).md`. A project whose folder is
   its home (registered without a projects directory) has them there already.
   The old record stays as `.legalwork/project.legacy.json` (the file as it
   was). Order: backup, notes, then the record in one write; a run cut short
   before that write starts over at the next start, after it the project is
   layout 2. A main folder that holds the project's own data (home == main
   folder) gets no `<home>/files` stand-in moved into it (`settleContentPath`).
   Left legacy on purpose:
   - **At the firm** (shared or not): the firm sets a project's `layout` when
     it is created and never changes it (`data-service/core/src/routes/projects/route.ts`),
     and a legacy project's notes, reviews and recordings sync as
     `project_files` even with the documents scope off. Switching only the
     owner's computer would split them: the owner would sync `project_items`
     and connections the colleagues' legacy copies never read. Step 3.
   - **`AGENTS.md` in the content folder** of an existing project: legacy
     reads it as instructions, layout 2 never reads a folder as instructions.
   After the switch the project is recorded at the firm as a private record
   on the next sync round (`recordProject`), like every new layout 2 project.
3. **The firm moves its projects** (built 2026-12-18; the user decided: no
   owner involved; folders land in `Projects/<project name>` at the top of
   the owner's LegalStorage. 2026-12-21: we start it for each firm from the
   platform once the firm's computers run a LegalWork that follows; the app
   has no button for it). Firm `POST /api/back-office/project-layout {apply}`
   (firm admins; `apply: false` only counts; members get 403). The caller
   repeats the call until nothing is left or nothing moved; each call works
   for 20 s at most.
   At the firm (`data-service/core/src/projects/layout-move.ts`), per project
   with `layout` null, oldest first, as one Back Office revision
   (`project.layout-move`):
   - documents (`project_files` that are not notes, reviews or `.legalwork/*`)
     → a folder named after the project (`(2)`, … when taken) in the owner's
     top folder `Projects` (made once, an existing own top folder of that
     name is used), with their subfolders; chunks are copied inside the
     object store, nothing is uploaded again. The folder is shared as the
     project is (access, org role, members still in the firm). Ids are
     derived, so a cut-short run continues in the same folders;
   - `Notes/*.md` and `.legalwork/reviews/<uuid>.json` with `history/` runs
     → `project_items` → records (`backfillProjectItems`); a key that
     differs only in case from another stays a document;
   - connections → `project_folders` → records (`backfillFolderConnections`):
     a firm drive main folder first (it stays the main folder; then a
     LegalStorage folder is made only for documents), then the new
     LegalStorage folder, then `remoteConfig` cloud folders;
   - a root `AGENTS.md` is appended to `personalizationPrompt` when the
     project's details switch is on and the result fits 12,000 characters;
   - then `project_files` are cleared, the project is `layout: 2` with
     `scope.documents: false`, the record's `sharing.scope` too.
   Recording exports become documents. A project with a file that cannot be
   copied (a missing chunk) stays legacy and is listed in `failed` with
   the reason; files that keep changing are retried three times. The model
   must have notes and folder connections (else 409 "Open Back Office in
   LegalWork once…"). Afterwards the old file routes refuse notes and
   reviews of a layout 2 project, so an older LegalWork cannot write them
   back.
   On each computer (`project-sync.ts` `followLayoutMove`,
   `project-legacy-migration.ts` `followFirmLayoutMove`): a round that sees
   the project arrive as layout 2 notes it (`project_layout_moves`); the
   next round, before any file sync, converts the local copy: the firm's
   connections first (`GET /api/projects/:id/folders`), then the old content
   folder and own folders as private `local` connections (one that is the
   same place as a firm drive folder is left out), backup to
   `.legalwork/project.legacy.json`, notes to `<home>/Notes`. The sync
   store re-keys the notes' bases (`Notes/x.md` → `x.md`) so the first
   item pass merges instead of making copies, and drops the file index,
   the list of copied recordings and queued storage-link changes. A content folder outside the home
   that is not reachable waits for the next round. The legacy document sync
   never runs again for the project.
   Tested: `data-service.test.ts` ("moving the firm's older projects …",
   six projects) and `layout-move.fixture.ts` (three computers, real sync).
   The platform (model-api) must mount the new route and take the new
   `data-service-core` before this reaches hosted firms.
4. **Remove the legacy code paths** (later): `localFolders`,
   `sharedFolders`, `remote.folders` as links, `project_files` document sync,
   the legacy branches of the project and Files routes.

Open for step 4:
- Utility workspaces made through `POST /workspaces/local` (Templates →
  workflows) are ordinary projects to the server: as layout 2 they are
  recorded at the firm and appear on the owner's other computers. A marker
  (a preset) would keep them local.

