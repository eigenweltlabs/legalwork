// "Move older projects" (docs/projects-and-legal-storage.md §9, step 3): a firm admin moves the
// firm's projects still on the older layout (a project that is its folder, its files synced
// here) to layout 2, the firm alone, without anyone's computer. Per project:
//
// 1. Its documents (every file but its notes and Tabular Reviews) go to Legal storage, into
//    `Projects/<project name>` at the top of its owner's Legal storage, shared as the project
//    is. The bytes are copied in storage, never through the service. A second run finds what
//    the first made (ids derived from the project) and goes on.
// 2. In one Back Office transaction, under the project's lock: its notes and Tabular Reviews
//    become records (as the rows of `project_items`, backfillProjectItems), the folder becomes
//    its main folder connection (as a row of `project_folders`, backfillFolderConnections), its
//    files leave the project here, and it is layout 2 with documents off. Files changed since
//    step 1 make step 1 run again first.
//
// Every computer with the project then turns its copy into layout 2 when the change arrives
// (apps/server project-layout-move.ts): its old folder stays, as its own private folder.

import { createHash } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import {
  BACK_OFFICE_FILE_LIMIT,
  BACK_OFFICE_PROTOCOL,
  BackOfficeModelSchema,
  ProjectLayoutMoveSchema,
  backOfficeSharing,
  builtInBackOfficeObject,
  withBackOfficeSharing,
  type BackOfficeRecord,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeModels, backOfficeRecords, projectFiles, projectFolders, projectItems, projectMembers, projects } from "../db/schema.ts";
import { type DataCaller, loadOrgMembers } from "../host/index.ts";
import { IntakeError } from "../http/errors.ts";
import { objectStore } from "../storage/object-store.ts";
import { parseDirectoryRecord } from "../back-office/permissions.ts";
import { applyDirectory } from "../back-office/service.ts";
import { backfillFolderConnections } from "../back-office/folder-connections.ts";
import { backfillProjectItems } from "../back-office/project-item-records.ts";
import { withBackOfficeRevisions } from "../back-office/revision-history.ts";
import type { DmsCaller } from "../dms/access.ts";
import { createFolder, ownTopFolder, putFile, shareFolder } from "../dms/service.ts";
import { confirmChunk, missingChunks, stageChunkCopy } from "../dms/storage.ts";
import { numberedName } from "../dms/wire.ts";
import { ProjectRemoteSchema, type ProjectRemoteConfig } from "./remote-config.ts";
import { clearProjectFiles, storedChunkKeys } from "./storage.ts";
import { fileCategory, toScope, touchProject } from "./wire.ts";

/** The folder at the top of each owner's Legal storage that their moved projects go in. */
export const MOVED_PROJECTS_FOLDER = "Projects";
/** One request moves projects for about this long, then answers how many are left. */
const BUDGET_MS = 20_000;
/** Files that keep changing while the documents are copied: copied again this often, then it waits for the next run. */
const COPY_ROUNDS = 3;
/** A note's key as a record takes it (PROJECT_ITEMS in the contract): a Markdown file right in `Notes/`. */
const NOTE_KEY = /^(?!\.)[^/\\\x00-\x1f\x7f]{1,252}\.md$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A Tabular Review's or earlier run's key as a record takes it. */
const REVIEW_KEY = new RegExp(`^(?:${UUID}|history/${UUID}-${UUID})\\.json$`);
const REVIEWS = ".legalwork/reviews/";
/** A project's own instructions, at most (ProjectPersonalizationSchema). */
const PERSONALIZATION_LIMIT = 12_000;

type ProjectRow = typeof projects.$inferSelect;
type FileRow = typeof projectFiles.$inferSelect;
/** A note or Tabular Review (or earlier run) as a row of `project_items` takes it. */
type Item = { kind: "note" | "review"; key: string; body: string; file: FileRow };

/** The folder on a network drive or in a sync app a project on the older layout was (shared-folders.ts in LegalWork). */
const isDriveMain = (folder: ProjectRemoteConfig["folders"][number]) => folder.connectionId === "legalwork:shared-folder" && folder.folder.id === "main";

/** A UUID derived from what it names: a second run of a move finds the same folder or connection. */
function derivedId(...parts: string[]): string {
  const hex = createHash("sha256").update(JSON.stringify(["project-layout-move", ...parts])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The connection the moved project's Legal storage folder is, the same on every run. */
export const movedConnectionId = (projectId: string) => derivedId(projectId.toLowerCase(), "connection");

/** A name Legal storage takes (DmsNameSchema): no slashes or control characters, at most 255 characters. */
function folderName(name: string): string {
  const plain = name.normalize("NFC").replace(/[/\\\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return plain && plain !== "." && plain !== ".." ? plain : "Project";
}

/** The firm's projects on the older layout, oldest first. */
async function legacyProjects(orgId: string): Promise<ProjectRow[]> {
  return db.select().from(projects).where(and(eq(projects.orgId, orgId), eq(projects.kind, "project"), isNull(projects.deletedAt), isNull(projects.layout)))
    .orderBy(asc(projects.createdAt), asc(projects.id));
}

/** Where a file goes: a note or review record, a document, or nowhere (LegalWork's own data). */
function placeOf(path: string): { kind: "note" | "review"; key: string } | "document" | null {
  const category = fileCategory(path);
  if (category === "reviews" && REVIEW_KEY.test(path.slice(REVIEWS.length))) return { kind: "review", key: path.slice(REVIEWS.length) };
  const note = /^notes\/([^/]+)$/i.exec(path)?.[1];
  if (category === "notes" && note && NOTE_KEY.test(note.normalize("NFC"))) return { kind: "note", key: note.normalize("NFC") };
  return path.toLowerCase().startsWith(".legalwork/") ? null : "document";
}

/** A file's bytes as the firm holds them; null when a chunk is missing. */
async function bytesOf(file: FileRow): Promise<Buffer | null> {
  const keys = await storedChunkKeys(file.projectId, file.sha256, file.size);
  if (!keys) return null;
  const chunks = await Promise.all(keys.map((key) => objectStore().get(key)));
  return chunks.every((chunk): chunk is Buffer => chunk !== null) ? Buffer.concat(chunks) : null;
}

/**
 * A note or review as a record can hold it; anything else (too large, unreadable) goes to
 * Legal storage as a document instead, so nothing is left behind.
 */
async function asItem(file: FileRow, place: { kind: "note" | "review"; key: string }): Promise<Item | null> {
  if (file.size > BACK_OFFICE_FILE_LIMIT) return null;
  const bytes = await bytesOf(file);
  if (!bytes) return null;
  const body = bytes.toString("utf8");
  if (!Buffer.from(body, "utf8").equals(bytes)) return null;
  if (place.kind === "review") {
    try {
      JSON.parse(body);
    } catch {
      return null;
    }
  }
  return { ...place, body, file };
}

/**
 * A folder under `parentId` named `name`, the same on every run (its id derived from `key`).
 * A name that is taken there gets "(2)", "(3)"… as Legal storage names copies.
 */
async function folderIn(owner: DmsCaller, parentId: string | null, name: string, key: string[]): Promise<string> {
  for (let n = 1; n <= 100; n++) {
    const id = derivedId(...key, String(n));
    try {
      return (await createFolder(owner, { id, parentId, name: n === 1 ? name : numberedName(name, n, false) })).folder.id;
    } catch (error) {
      if (!(error instanceof IntakeError) || error.status !== 409) throw error;
    }
  }
  throw new IntakeError(409, "conflict", `No free name for “${name}” in Legal storage.`);
}

/** The project's folder in Legal storage: `Projects/<name>` at its owner's top, made once, shared as the project is. */
async function projectFolder(owner: DmsCaller, project: ProjectRow): Promise<{ id: string; name: string }> {
  const top = await ownTopFolder(owner, MOVED_PROJECTS_FOLDER)
    ?? await folderIn(owner, null, MOVED_PROJECTS_FOLDER, [owner.orgId, owner.userId, "projects"]);
  const name = folderName(project.name);
  const id = await folderIn(owner, top, name, [project.id.toLowerCase(), "folder"]);
  // Who left the firm since is no longer in it.
  const [members, firm] = await Promise.all([
    db.select({ userId: projectMembers.userId, role: projectMembers.role }).from(projectMembers).where(eq(projectMembers.projectId, project.id)),
    loadOrgMembers(owner.orgId),
  ]);
  const current = new Set(firm.map((member) => member.userId));
  await shareFolder(owner, id, { access: project.access, orgRole: project.orgRole,
    members: members.filter((member) => member.userId !== project.ownerUserId && current.has(member.userId)) });
  return { id, name };
}

/** The file in its folder, by copying its chunks in storage; a name taken by other content gets "(2)"… Returns whether it is there. */
async function copyDocument(owner: DmsCaller, folderId: string, name: string, file: FileRow): Promise<boolean> {
  const keys = await storedChunkKeys(file.projectId, file.sha256, file.size);
  if (!keys) return false;
  const missing = new Set(await missingChunks(owner, file.sha256, file.size));
  for (const [index, key] of keys.entries()) {
    if (!missing.has(index)) continue;
    // A chunk counted at the firm whose object is gone: nothing to copy.
    if (await objectStore().size(key) === null) return false;
    await stageChunkCopy(owner, file.sha256, index, key);
    await confirmChunk(owner, file.sha256, index, file.size);
  }
  for (let n = 1; n <= 100; n++) {
    try {
      await putFile(owner, { folderId, name: n === 1 ? name : numberedName(name, n, true), sha256: file.sha256, size: file.size, contentType: file.contentType });
      return true;
    } catch (error) {
      if (!(error instanceof IntakeError) || error.status !== 409) throw error;
      // There already: a second run, or the same content under that name.
      const there = error.details.file;
      if (there && typeof there === "object" && "sha256" in there && there.sha256 === file.sha256) return true;
    }
  }
  return false;
}

/** The project's documents into its folder, each folder of theirs made below it. Answers the paths it could not copy. */
async function copyDocuments(owner: DmsCaller, projectId: string, root: string, files: FileRow[]): Promise<string[]> {
  const folders = new Map<string, Promise<string>>([["", Promise.resolve(root)]]);
  const folderOf = (directory: string): Promise<string> => {
    const known = folders.get(directory.toLowerCase());
    if (known) return known;
    const slash = directory.lastIndexOf("/");
    const made = folderOf(slash < 0 ? "" : directory.slice(0, slash))
      .then((parent) => folderIn(owner, parent, folderName(directory.slice(slash + 1)), [projectId.toLowerCase(), "path", directory.toLowerCase()]));
    folders.set(directory.toLowerCase(), made);
    return made;
  };
  const failed: string[] = [];
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const folderId = await folderOf(slash < 0 ? "" : file.path.slice(0, slash));
    const copied = await copyDocument(owner, folderId, folderName(file.path.slice(slash + 1)), file).catch((error: unknown) => {
      // A content that is not what its hash says (the firm never checked a project's): it stays on the computers that have it.
      if (error instanceof IntakeError && error.status === 422) return false;
      throw error;
    });
    if (!copied) failed.push(file.path);
  }
  return failed;
}

/**
 * Step 2, in one Back Office transaction under the project's lock: false when its files changed
 * since `seen` (they are copied again first). True when it is layout 2 now, or was already.
 */
async function switchProject(tx: Tx, caller: DataCaller, project: ProjectRow, seen: number, folder: { id: string; name: string } | null, items: Item[], instructions: string | null): Promise<boolean> {
  const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
  const [row] = await tx.select().from(projects).where(eq(projects.id, project.id)).for("update");
  if (!row || row.layout === 2 || row.deletedAt !== null) return true;
  if (row.fileSeq !== seen) return false;
  const model = root && BackOfficeModelSchema.parse(root.model);
  if (!model || !builtInBackOfficeObject(model, "notes") || !builtInBackOfficeObject(model, "folderConnections"))
    throw new IntakeError(409, "conflict", "Open Back Office in LegalWork once, so it is up to date, then move the projects.");
  if (items.length > 0) {
    const [counted] = await tx.update(projects).set({ itemSeq: sql`${projects.itemSeq} + ${items.length}` }).where(eq(projects.id, project.id)).returning({ seq: projects.itemSeq });
    await tx.insert(projectItems).values(items.map((item, index) => ({
      projectId: project.id, orgId: caller.orgId, kind: item.kind, key: item.key, body: item.body,
      sha256: createHash("sha256").update(item.body).digest("hex"), seq: counted.seq - items.length + 1 + index,
      updatedBy: item.file.updatedByUserId, updatedAt: item.file.updatedAt,
    }))).onConflictDoNothing();
  }
  // Its folder in Legal storage is its main folder, unless it was a folder on a network drive or in a sync app (its documents
  // stayed there, never here); then the folders in cloud services and on drives it had, as they were.
  const clouds = ProjectRemoteSchema.safeParse(row.remoteConfig).data?.folders ?? [], main = clouds.filter(isDriveMain);
  const connections = [
    ...main.map((cloud) => ({ id: cloud.id, kind: "cloud" as const, name: cloud.folder.name, remote: cloud })),
    ...folder ? [{ id: movedConnectionId(project.id), kind: "legal-storage" as const, name: folder.name, folderId: folder.id }] : [],
    ...clouds.filter((cloud) => !isDriveMain(cloud)).map((cloud) => ({ id: cloud.id, kind: "cloud" as const, name: cloud.folder.name, remote: cloud })),
  ];
  if (connections.length > 0) await tx.insert(projectFolders).values(connections.map((connection, position) =>
    ({ ...connection, projectId: project.id, orgId: caller.orgId, position, addedBy: project.ownerUserId }))).onConflictDoNothing();
  // As records, once the project has its record (else when it gets it, service.ts).
  const seq = root.cursor + 1;
  const written: BackOfficeRecord[] = [
    ...(await backfillProjectItems(tx, caller.orgId, model, seq, caller.userId, { projectId: project.id })).records,
    ...(await backfillFolderConnections(tx, caller.orgId, model, seq, { projectId: project.id })).records,
  ];
  // Its record's switches stay the project's (projects/record-sharing.ts): documents are its folders' now.
  const [stored] = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords)
    .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, project.id), eq(backOfficeRecords.objectId, "projects")));
  const record = stored && parseDirectoryRecord(stored.data), sharing = record && backOfficeSharing(record);
  if (record && sharing?.scope?.documents) {
    const next = { ...sharing, scope: { ...sharing.scope, documents: false } }, revision = record.revision + 1;
    const { access, members } = withBackOfficeSharing(record, next);
    await tx.update(backOfficeRecords).set({ revision, seq,
      data: sql`${backOfficeRecords.data} || ${JSON.stringify({ sharing: next, access, members, revision, updatedAt: new Date().toISOString() })}::jsonb` })
      .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, project.id)));
  }
  if (written.length > 0 || record && sharing?.scope?.documents) await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
  await clearProjectFiles(tx, project.id);
  // Its AGENTS.md was its instructions, which a layout 2 project's folders never are: they go into its own, where they fit.
  const scope = toScope(row.scope), now = new Date();
  const prompt = scope.metadata && instructions ? [row.personalizationPrompt?.trim(), instructions].filter(Boolean).join("\n\n") : null;
  const instructed = prompt !== null && prompt.length <= PERSONALIZATION_LIMIT && !row.personalizationPrompt?.includes(instructions ?? "")
    ? { personalizationPrompt: prompt, fieldTimes: { ...row.fieldTimes, personalization: now.toISOString() } } : {};
  await tx.update(projects).set({ layout: 2, scope: { ...scope, documents: false }, ...instructed, updatedAt: now }).where(eq(projects.id, project.id));
  return true;
}

/** One project to layout 2 (the steps above). */
async function moveProject(caller: DataCaller, id: string): Promise<void> {
  for (let round = 1; ; round++) {
    const [project] = await db.select().from(projects).where(and(eq(projects.id, id), eq(projects.orgId, caller.orgId)));
    if (!project || project.layout === 2 || project.deletedAt !== null) return;
    const owner = { orgId: caller.orgId, userId: project.ownerUserId };
    const files = await db.select().from(projectFiles).where(eq(projectFiles.projectId, id)).orderBy(asc(projectFiles.pathKey));
    const items: Item[] = [], documents: FileRow[] = [], keys = new Set<string>();
    for (const file of files) {
      const place = placeOf(file.path);
      if (place === null) continue;
      // A second note whose name differs only in its form (é composed or not) is a document: a record takes one.
      const item = place === "document" || keys.has(`${place.kind}:${place.key.toLowerCase()}`) ? null : await asItem(file, place);
      if (item) keys.add(`${item.kind}:${item.key.toLowerCase()}`);
      if (item) items.push(item);
      else documents.push(file);
    }
    // A project whose folder was on a drive has its documents there: a folder here only for documents it has here.
    const onDrive = (ProjectRemoteSchema.safeParse(project.remoteConfig).data?.folders ?? []).some(isDriveMain);
    const folder = onDrive && documents.length === 0 ? null : await projectFolder(owner, project);
    const failed = folder ? await copyDocuments(owner, id, folder.id, documents) : [];
    const agents = files.find((file) => file.pathKey === "agents.md");
    const instructions = agents && agents.size <= PERSONALIZATION_LIMIT * 4 ? (await bytesOf(agents))?.toString("utf8").trim() || null : null;
    // Nothing leaves the project that is not in Legal storage.
    if (failed.length > 0) throw new IntakeError(409, "conflict", `${failed.length} file(s) could not be copied to Legal storage: ${failed.slice(0, 3).join(", ")}${failed.length > 3 ? "…" : ""}`);
    const switched = await withBackOfficeRevisions(caller, "project.layout-move", (tx) => switchProject(tx, caller, project, project.fileSeq, folder, items, instructions));
    if (switched) {
      // Every computer with it reads it again, and turns its copy into layout 2.
      await touchProject(id, { withTasks: true });
      return;
    }
    if (round >= COPY_ROUNDS) throw new IntakeError(409, "conflict", "Its files keep changing. It moves with the next run.");
  }
}

/**
 * Firm admins: the projects on the older layout counted (`apply: false`), or moved, as many as fit
 * in one request. Each one that fails stays as it was, with why; the next request tries it again.
 */
export async function moveLegacyProjects(caller: DataCaller, raw: unknown) {
  const input = ProjectLayoutMoveSchema.parse(raw);
  if (caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", "Only firm administrators can move older projects.");
  const legacy = await legacyProjects(caller.orgId);
  if (!input.apply || legacy.length === 0) return { legacy: legacy.length, moved: 0, failed: [] };
  // Back Office as the moves need it: its model up to date, the firm's earlier rows records.
  await applyDirectory(caller, { protocol: BACK_OFFICE_PROTOCOL, orderedListFields: true, cursor: 0, page: { access: null }, changes: [] }, "project.layout-move");
  const until = Date.now() + BUDGET_MS;
  let moved = 0;
  const failed: { projectId: string; name: string; message: string }[] = [];
  for (const project of legacy) {
    if (Date.now() > until) break;
    try {
      await moveProject(caller, project.id);
      moved += 1;
    } catch (error) {
      failed.push({ projectId: project.id, name: project.name, message: error instanceof Error ? error.message : "It could not be moved." });
    }
  }
  return { legacy: (await legacyProjects(caller.orgId)).length, moved, failed };
}
