# Projects and Legal storage (design)

Status: in progress on `claude/global-files`. Replaces the "project is a folder"
model of this branch. Nothing here has shipped; `0001_drive_folders.sql` never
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
migration `0001_legal_storage.sql` (replaces `0001_drive_folders.sql`).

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
  (PUT replaces the list; editor).
- `project_items(project_id, kind 'note'|'review', key text, body text, seq bigint,
  updated_by, updated_at, deleted_at)`, pk `(project_id, kind, key)`. Notes are
  Markdown, keyed by their file name (`<title>-<8hex>.md`); reviews keyed by
  their path under `reviews/` (`<uuid>.json`, `history/<uuid>-<uuid>.json`).
  `GET /api/projects/:id/items?since=<seq>` → `{ items, seq }` (deleted ones as
  tombstones). `PUT /api/projects/:id/items` `{ kind, key, body, ifSeq? }` →
  409 `{ item }` when `ifSeq` is stale. `DELETE ...items?kind&key&ifSeq`.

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
and `Notes/` (notes live here now, synced to the firm as `project_items`).
Tabular Reviews stay in `.opencode/legalwork/reviews/` and sync as
`project_items`. Projects without `layout: 2` keep working as before (legacy):
their content folder shows as their main folder, read-only in shape.

### Creating

`POST /workspaces/local` gains `folders?: ProjectFolderInput[]`
(`{ kind: "legal-storage", folderId } | { kind: "legal-storage-new", parentId?: string | null, name } | { kind: "local", path } | { kind: "cloud", remote }`).
None given → the default, as on dev: the project's own plain folder on this
computer, `<home>/files`, whether or not it is signed in to a firm. Create
project shows no folder until one is added. The new project is layout 2.

### Connections API (local server, `/workspace/:id/project/folders/v2`)

- `GET` → `{ folders: ProjectFolderStatus[] }` (connection + `localPath?`
  (where the agent reads it) + `location` label + `state: "ready"|"syncing"|"no-access"|"missing"|"offline"`).
- `POST` `{ folder: ProjectFolderInput }` add; `DELETE /:folderId`; `POST /:folderId/main` make main.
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
knows where to look. `cloud` connections get a mirror too
(`legal-storage/cloud-mirrors.ts`, the same sync over the connector's
`StorageAdapter`); until it is ready the agent uses the online storage tools.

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
upload ours as `<name> (conflict <date>).<ext>`; local delete → trash at the
firm; remote delete → remove locally (if unchanged here, else re-upload).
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
and a colleague's computer opens it where it has the same folder
(`findSharedFolder`), else "missing". For each shared Legal storage folder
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
**Share…** and **Link to client or matter** backed by the DMS. Opening a file
uses the existing working copy flow (check out, save back as a new revision).

## 5. Local server routes the app calls

Existing Files routes keep their shape for the `firm` storage id
(`/workspace/:id/storage/firm/children|file|content|folders|rename|transfer|...`,
`folder-sharing`, `folder-link`); entries carry the DMS id in `StorageEntry.id`.
New:

| Route | Does |
| --- | --- |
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
- Keep `0001_drive_folders.sql` as applied. New `0002_legal_storage.sql`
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
- Copy into Legal storage: local and cloud folders (a cloud folder is copied
  from its mirror; the original stays untouched); idempotent (re-run skips
  what is already there by name and sha); the connection shows `copying`
  while it runs.

## 7. Decisions taken without the user (review in the morning)

1. Notes and reviews: local files in the engine folder, rows at the firm.
2. Existing projects are not migrated (legacy layout keeps syncing as before).
3. Default folder: the project's own folder on this computer, `<home>/files`
   (no folder is made in Legal storage unless one is chosen).
4. Cloud connections are mirrored like Legal storage folders and can be
   copied into Legal storage.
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
- Cloud mirrors are tested live with WebDAV only, not with SharePoint or Google Drive accounts.
- Projects made before this change keep the legacy layout; they are not
  migrated.
- Admin takeover of a departed owner's folders and a purge
  or retention policy are not built.
- `0002_legal_storage.sql` deletes `kind='folder'` project rows and drops
  `projects.parent_id`: safe only because 0001's folders never left this
  branch. Check before merging that no firm database has real 0001 data.
