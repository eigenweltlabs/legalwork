import { createHash, randomUUID } from "node:crypto";
import type { ProjectFolder, ProjectFolderInput } from "@legalwork/types/workspace";
import { SHARED_FOLDER_CONNECTION, portableFolderConnection } from "../project-schema.js";
import { localProjectLayouts } from "../back-office/project-records.js";
import { projectItemRecordId, type BackOfficeRecord } from "../back-office/schema.js";
import { folderOf } from "../project-connection-records.js";
import { addConnection, layoutTwo, makeMain, moveConnection, removeConnection, setConnectionShared, projectDriveReference } from "../project-connections.js";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import type {
  FolderFieldEntry,
  FolderFieldRequest,
  FolderFieldResult,
  FolderLocation,
  FolderTag,
  RecordFolder,
  StoragePage,
} from "@legalwork/types/file-storage";
import { announceSyncChange } from "../app-sync-events.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "../back-office/access.js";
import { pendingLocalRecord } from "../back-office/first-sync.js";
import { FolderDirectory, portableFolder } from "../back-office/folder-directory.js";
import { folderCreationPlan, folderDestination, folderName, previewDraftMatter, provision } from "../back-office/folder-provision.js";
import type { FolderLocator } from "../back-office/schema.js";
import { backOfficeStore } from "../back-office/store.js";
import { scheduleBackOfficeSync } from "../back-office/sync.js";
import { ApiError } from "../errors.js";
import type { legalStorageFiles } from "../legal-storage/adapter.js";
import type { ServerConfig } from "../types.js";
import { findEntry, storagePath, type StorageAdapter } from "./common.js";
import { diskLocations, driveFolder, folderInside } from "./disk-drive.js";
import { driveFolderHere, driveService } from "./drive-connections.js";
import { sharedPlaces } from "../shared-folders.js";
import { captureDrive, markRecordDrive, resolveDrive } from "./record-drives.js";
import { nativeDisplayPath } from "./native-drive.js";
import { captureFolder, connectionFingerprint, resolveFolder } from "./project-folders.js";
import { withStorage } from "./service.js";
import type { StoredStorage } from "./store.js";

function projectLocator(folder: ProjectFolder): FolderLocator | undefined {
  if (folder.kind === "legal-storage" && folder.folderId) return { kind: "legal-storage", folderId: folder.folderId };
  const remote = folder.remote;
  if (remote)
    return {
      kind: "storage",
      storageId: remote.connectionId,
      fingerprint: remote.connectionFingerprint,
      path: remote.folder.path,
      id: remote.connectionId === SHARED_FOLDER_CONNECTION ? remote.id : remote.folder.id,
      namespace: remote.folder.namespace,
    };
}
function projectRevision(folders: ProjectFolder[]) {
  return createHash("sha256").update(JSON.stringify(folders)).digest().readUInt32BE();
}
type Resolved = { location?: FolderLocation; folder: RecordFolder };
type Firm = NonNullable<Awaited<ReturnType<typeof legalStorageFiles>>>;
const invalid = (message: string) => new ApiError(409, "folder_field", message);
export async function folderDirectory(config: ServerConfig, expected?: string) {
  const { scope, actor } = await backOfficeAccess(config, expected ? !expected.startsWith("local:") : undefined);
  const store = await backOfficeStore(config);
  const directoryId = await backOfficeDirectoryIdentity(config, scope, store);
  if (expected && expected !== directoryId) throw invalid("Back Office changed. Reopen this record.");
  return { dir: new FolderDirectory(store, scope, actor), directoryId };
}

/** Never let a client select an arbitrary local directory while looking at a firm's records. */
export function pendingFolderDirectory(team: FolderDirectory) {
  const { store, scope, actor } = team;
  if (scope === "local" || !actor.principalKey || !actor.edit) throw invalid("Reopen the local record.");
  return new FolderDirectory(store, "local", { ...actor, userId: "local" }, {
    scope, actor, visible: id => Boolean(pendingLocalRecord(store, scope, actor, id)),
  });
}

export class RecordFolders {
  constructor(
    readonly config: ServerConfig,
    readonly dir: FolderDirectory,
    readonly selected: (id: string, write?: boolean) => Promise<StoredStorage>,
    readonly firm: () => Promise<Firm>,
  ) {}
  async capture({ storageId, path }: FolderLocation): Promise<FolderLocator> {
    storagePath(path);
    if (storageId === "firm") {
      const { id, listing } = await (await this.firm()).adapter.folderAt(path);
      if (!id || listing.folder?.permission === "limited") throw invalid("Choose a folder you can open.");
      return { kind: "legal-storage", folderId: id };
    }
    if (storageId.startsWith("project:")) throw invalid("Choose the original storage connection.");
    if (storageId.startsWith("disk:")) return captureDrive(this.dir, await driveFolder(storageId, path), { storageId, path });
    const connection = await this.selected(storageId);
    if (connection.config.kind === "drive" && (!connection.team || connection.config.place.kind === "local")) {
      const place = connection.config.place;
      const disk = await folderInside(await driveFolderHere(place), path, driveService(place));
      return captureDrive(this.dir, disk, { storageId, path });
    }
    const ref = await withStorage(connection, (adapter) => captureFolder(adapter, path, connection.name));
    return {
      kind: "storage",
      storageId,
      fingerprint: connectionFingerprint(connection),
      path: ref.path,
      id: ref.id,
      namespace: ref.namespace,
    };
  }
  private async captureLocal({ storageId, path }: FolderLocation) {
    if (storageId.startsWith("disk:")) return driveFolder(storageId, path);
    const connection = await this.selected(storageId);
    if (connection.config.kind !== "drive") throw invalid("Reconnect the original drive.");
    return folderInside(await driveFolderHere(connection.config.place), path, driveService(connection.config.place));
  }
  async resolve(locator: FolderLocator): Promise<Resolved> {
    if (locator.kind === "device" || (locator.kind === "storage" && locator.storageId === SHARED_FOLDER_CONNECTION)) {
      const resolved = locator.kind === "device"
        ? { path: await this.dir.verifiedPath(locator), location: this.dir.location(locator) }
        : await resolveDrive(this.dir, locator);
      const path = resolved?.path;
      if (!path || !(await stat(path)).isDirectory()) throw invalid("Reconnect the folder on this computer.");
      const location = resolved?.location;
      if (location) {
        const current = await this.captureLocal(location);
        if (path !== current) throw invalid("Reconnect the original drive.");
        return { location, folder: { kind: "local", path, name: basename(path) } };
      }
      for (const drive of await diskLocations()) {
        const part = relative(drive.root, path);
        if (!isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep))
          return {
            location: { storageId: drive.id, path: part.split(sep).join("/") },
            folder: { kind: "local", path, name: basename(path) },
          };
      }
      return { folder: { kind: "local", path, name: basename(path) } };
    }
    if (locator.kind === "legal-storage") {
      const { storage, adapter } = await this.firm();
      const { folder, path: crumbs } = await storage.folder(locator.folderId);
      const path = await adapter.pathOf(crumbs);
      return {
        location: { storageId: "firm", path },
        folder: { kind: "legal-storage", folderId: folder.id, path, name: folder.name, readOnly: folder.permission === "viewer" },
      };
    }
    const connection = await this.selected(locator.storageId);
    if (connectionFingerprint(connection) !== locator.fingerprint) throw invalid("Reconnect the original storage account.");
    const path = await withStorage(connection, (adapter) =>
      resolveFolder(adapter, { ...locator, name: basename(locator.path) || connection.name }),
    );
    const location = { storageId: connection.id, path };
    if (connection.config.kind === "drive") {
      const disk = await folderInside(await driveFolderHere(connection.config.place), path, driveService(connection.config.place));
      return { location, folder: { kind: "local", path: disk, name: basename(disk) } };
    }
    return {
      location,
      folder: {
        kind: "cloud",
        connectionId: connection.id,
        path,
        name: nativeDisplayPath(path).at(-1) || connection.name,
        readOnly: connection.readOnly,
      },
    };
  }
  async markShared(locator: FolderLocator) {
    await markRecordDrive(this.dir, locator);
  }
  async existingClient(id: string) {
    if (this.dir.scope === "local") return;
    const source = await this.firm().catch(() => null);
    if (!source?.storage.recordFolders) return;
    const old = await source.storage.recordFolders({ kind: "client", id }).catch(() => null);
    if (!old?.folders.length) return;
    if (old.folders.length > 1) throw invalid("Link the main client folder in Back Office before filing this matter.");
    return { storageId: "firm", path: await source.adapter.pathOf(old.folders[0].path) };
  }
  async locate(locator: FolderLocator) {
    return (await this.resolve(locator)).location;
  }
  async lookup({ storageId, path }: FolderLocation) {
    if (storageId.startsWith("project:")) throw invalid("Choose the original connection.");
    const connection = await this.selected(storageId);
    return withStorage(connection, adapter => findEntry(adapter, path));
  }
  async create(base: FolderLocation, name: string) {
    const { storageId } = base;
    if (storageId.startsWith("project:")) throw invalid("Choose the original connection.");
    const connection = await this.selected(storageId, true);
    const { path } = folderDestination(base, name);
    await withStorage(connection, async (adapter) => {
      if (await findEntry(adapter, path))
        throw invalid("A folder or file already has this name. Select the existing folder or choose a different name.");
      await adapter.mkdir(path);
    });
    return { storageId, path, locator: await this.capture({ storageId, path }) };
  }
  async list(recordId: string, fieldId?: string): Promise<FolderFieldEntry[]> {
    const entries = await Promise.all(
      this.dir.list(recordId, fieldId).map(async ({ link, locator }): Promise<FolderFieldEntry> => {
        const visibility = link.values.visibility === "private" ? "private" : "inherited";
        const result = await this.resolve(locator).catch(() => null);
        return {
          linkId: link.id,
          revision: link.revision,
          fieldId: String(link.values.fieldId),
          owned: link.ownerId === this.dir.actor.userId,
          primary: link.values.primary === true,
          visibility,
          deviceOnly: locator.kind === "device",
          personalOnly: locator.kind === "storage" && !portableFolder(locator),
          ...(result
            ? { location: result.location, folder: { ...result.folder, ...(visibility === "private" ? { private: true } : {}) } }
            : {}),
        };
      }),
    );
    this.dir.requireAccount();
    return entries;
  }
  /** Keep the existing project connection as the single write target. Its id also addresses review documents. */
  private async project(parent: BackOfficeRecord, input: Exclude<FolderFieldRequest, { action: "reconnect" }>): Promise<FolderFieldResult> {
    const { dir, config } = this;
    const field = dir.field(parent, "folders");
    const layout = (await localProjectLayouts(config)).get(parent.id);
    const workspaceId = layout?.workspaceId;
    const workspace = config.workspaces.find((w) => w.id === workspaceId);
    const details = layout?.details.layout === 2 ? layout.details : undefined;
    const syncedRows = dir.store
      .accessLookup(dir.scope)
      .linking("folderConnections", "project", parent.id)
      .filter((row) => !row.archivedAt && dir.store.canRead(dir.scope, row, dir.actor, dir.model))
      .sort((a, b) => Number(a.values.position) - Number(b.values.position));
    let folders = details?.folders ?? syncedRows.flatMap((row) => folderOf(row) ?? []);
    if (input.action !== "list") {
      if (!workspace || !details || details.projectId !== parent.id)
        throw invalid("Open this project on this computer to change its working folders.");
      if (input.action === "change") {
        const current = folders.find((folder) => folder.id === input.linkId);
        if (!current || input.revision !== projectRevision(folders)) throw invalid("Folder connections changed. Reopen this record.");
        dir.check(parent, current.shared || input.change === "inherited" ? "inherited" : "private");
        const synced = dir.store.raw(dir.scope, projectItemRecordId(parent.id, "folder", current.id));
        if (synced && synced.ownerId !== dir.actor.userId && (input.change === "private" || input.change === "inherited"))
          throw invalid("Only the owner can change a link’s visibility.");
        if (input.change === "remove") await removeConnection(config, workspace, current.id);
        else if (input.change === "primary") await makeMain(config, workspace, current.id);
        else if (input.change === "up" || input.change === "down") await moveConnection(config, workspace, current.id, input.change);
        else await setConnectionShared(config, workspace, current.id, input.change === "inherited");
      } else {
        if (input.visibility) dir.check(parent, input.visibility);
        if (!field.multiple && folders.length) throw invalid("Remove the current connection first.");
        let selection: FolderLocation | { localPath: string };
        if (input.action === "attach") selection = input.selection;
        else {
          const base = { storageId: field.storageId, path: field.root };
          const name = folderName(field.pattern, parent);
          const { preview, steps } = await folderCreationPlan(this, [{ base, name, destination: folderDestination(base, name) }], 0, input);
          if (input.action === "preview") return { entries: [], preview };
          dir.parent(parent.id);
          // New parents of a chosen location come first. The project uses the last folder.
          let made = await this.create(steps[0].base, steps[0].name);
          for (const step of steps.slice(1)) made = await this.create(step.base, step.name);
          selection = made;
        }
        const locator = "localPath" in selection
          ? await captureDrive(dir, await realpath(selection.localPath))
          : await this.capture(selection);
        const visibility = dir.visibility(parent, locator, input.visibility);
        const { folder } = await this.resolve(locator);
        const privacy = visibility === "private" ? { private: true as const } : {};
        const value: ProjectFolderInput =
          folder.kind === "local"
            ? { kind: "local", path: folder.path, ...privacy }
            : folder.kind === "legal-storage"
              ? { kind: "legal-storage", folderId: folder.folderId, ...privacy }
              : { kind: "cloud", connectionId: folder.connectionId, path: folder.path, ...privacy };
        await addConnection(config, workspace, value, async (_ws, id, path) => {
          const item = await this.selected(id);
          return {
            id: randomUUID(),
            connectionId: id,
            connectionName: item.name,
            organizationId: item.team?.orgId,
            connectionFingerprint: connectionFingerprint(item),
            folder: await withStorage(item, (adapter) => captureFolder(adapter, path, item.name)),
          };
        });
      }
      folders = (await layoutTwo(workspace))?.folders ?? [];
    }
    const revision = projectRevision(folders);
    const entries = await Promise.all(
      folders.map(async (item, index): Promise<FolderFieldEntry> => {
        const stored = syncedRows.find((row) => row.values.connectionId === item.id);
        const locator = projectLocator(item);
        const resolved = locator
          ? await this.resolve(locator).catch(() => null)
          : item.kind === "local" && item.path
            ? { folder: { kind: "local" as const, path: item.path, name: item.name } }
            : undefined;
        return {
          linkId: item.id,
          revision,
          fieldId: field.id,
          owned: Boolean(workspace && details && (!stored || stored.ownerId === dir.actor.userId)),
          deviceOnly: item.kind === "local" && !item.shared && !await projectDriveReference(item),
          personalOnly: item.kind === "cloud" && (!item.remote || !portableFolderConnection(item.remote.connectionId)),
          primary: index === 0,
          visibility: item.shared ? "inherited" : "private",
          ...resolved,
        };
      }),
    );
    return { entries };
  }
  async execute(input: FolderFieldRequest): Promise<FolderFieldResult> {
    const { dir } = this;
    if ((dir.pending ?? dir).actor.userId !== input.expectedUserId || Boolean(input.localCopy) !== Boolean(dir.pending)) throw invalid("Back Office changed. Reopen this record.");
    if (input.action === "preview" && input.draftMatter)
      return { entries: [], preview: await previewDraftMatter(dir, this, input) };
    const parent = dir.parent(input.recordId);
    try {
      if (parent.objectId === "projects" && (input.fieldId ?? "folders") === "folders") {
        if (input.action === "reconnect") throw invalid("Reconnect a project folder in the project.");
        const result = await this.project(parent, input);
        if (dir.pending) dir.parent(parent.id);
        return result;
      }
      if (input.action === "change") {
        dir.change(parent.id, input.linkId, input.change, input.revision);
        if (input.change === "inherited") {
          const linked = dir.list(parent.id, input.fieldId).find(item => item.link.id === input.linkId);
          if (linked) await markRecordDrive(dir, linked.locator);
        }
      }
      if (input.action === "reconnect") {
        const { selection } = input;
        const field = dir.field(parent, input.fieldId);
        const item = dir.list(parent.id, field.id).find(({ link }) => link.id === input.linkId);
        if (!item || item.link.revision !== input.revision || item.link.ownerId !== dir.actor.userId || item.locator.kind !== "device")
          throw invalid("Reopen the record and choose a folder on this computer.");
        if ("localPath" in selection) {
          if (!isAbsolute(selection.localPath)) throw invalid("Choose a local folder.");
          await dir.reconnect(item.locator, await realpath(selection.localPath));
        } else {
          await dir.reconnect(item.locator, await this.captureLocal(selection), selection);
        }
      }
      if (input.action === "attach") {
        const selected = input.selection;
        const field = dir.field(parent, input.fieldId);
        let locator: FolderLocator;
        if ("localPath" in selected) {
          if (!isAbsolute(selected.localPath) || !(await stat(selected.localPath)).isDirectory()) throw invalid("Choose a local folder.");
          locator = await captureDrive(dir, await realpath(selected.localPath));
        } else locator = await this.capture(selected);
        const link = dir.attach(parent, field, locator, dir.visibility(parent, locator, input.visibility));
        if (link.ownerId === dir.actor.userId && link.values.visibility === "inherited") {
          const stored = dir.list(parent.id, field.id).find(item => item.link.id === link.id);
          if (stored) await markRecordDrive(dir, stored.locator);
        }
      }
      if (input.action === "provision" || input.action === "preview") {
        const field = dir.field(parent, input.fieldId);
        const preview = await provision(dir, this, parent, field, input);
        if (preview) return { entries: [], preview };
      }
    } finally {
      if (input.action !== "list" && input.action !== "preview") {
        announceSyncChange(this.config, "backOffice");
        if (dir.scope !== "local") scheduleBackOfficeSync(this.config);
      }
    }
    const entries = await this.list(parent.id, input.fieldId);
    if (dir.pending) dir.parent(parent.id);
    return { entries };
  }
}

/** Enrich only the entries the provider listed. No provider lookup per child and no private data on disk markers. */
export async function tagPage(config: ServerConfig, connection: StoredStorage, page: StoragePage, path: string, adapter: StorageAdapter) {
  const { dir, directoryId } = await folderDirectory(config);
  const targets = new Map<string, { tags?: FolderTag[] }>();
  const entries = page.entries.filter((e) => e.kind === "folder" && !e.limited);
  const firm = connection.id === "firm";
  for (const entry of entries) {
    if (entry.id) targets.set("id:" + entry.id, entry);
    targets.set("path:" + entry.path, entry);
    if (entry.localPath) targets.set("device:" + entry.localPath, entry);
  }
  if (!page.folder?.limited) {
    const here = (page.folder ??= {});
    if (here.folderId) targets.set("id:" + here.folderId, here);
    targets.set("path:" + path, here);
    if (here.localPath) targets.set("device:" + here.localPath, here);
  }
  const fingerprint = connectionFingerprint(connection);
  // A local workspace can have connections before its first sync. Its current layout
  // is authoritative, just as on the project's Back Office record.
  const layouts = await localProjectLayouts(config);
  const projects = dir.store.records(dir.scope, dir.actor, "folderConnections").flatMap((link) => {
    const folder = folderOf(link);
    const locator = folder && projectLocator(folder);
    const parent = dir.store.raw(dir.scope, String(link.values.project));
    return locator && parent && layouts.get(parent.id)?.details.layout !== 2 && !parent.archivedAt && dir.store.canRead(dir.scope, parent, dir.actor, dir.model)
      ? [{ locator, link, parent }]
      : [];
  });
  const pending = dir.scope !== "local" && dir.actor.edit && dir.actor.principalKey ? pendingFolderDirectory(dir) : undefined;
  const localProjects = [];
  for (const [id, { details }] of layouts) {
    if (details.layout !== 2) continue;
    const source = dir.store.raw(dir.scope, id) ? dir : pending;
    if (!source) continue;
    let parent: BackOfficeRecord;
    try { parent = source.parent(id); } catch { continue; }
    if (parent.objectId !== "projects") continue;
    for (const item of details.folders ?? []) {
      const locator = projectLocator(item);
      if (locator) {
        localProjects.push({ locator, parent, source, link: { values: { shared: item.shared, visibility: undefined, fieldId: "folders" } } });
      } else if (item.kind === "local" && item.path) {
        const target = targets.get("device:" + item.path);
        if (!target) continue;
        const tags = (target.tags ??= []);
        if (!tags.some(tag => tag.recordId === id))
          tags.push({ objectId: "projects", recordId: id, name: String(parent.values.name || id), private: source === pending || !item.shared });
      }
    }
  }
  const native =
    adapter.folderReference &&
    ([...projects, ...localProjects].some(({ locator }) => locator.kind === "storage" && locator.storageId === connection.id) ||
      dir.store.db.get("SELECT 1 FROM bo_records WHERE scope=? AND object_id='folders' AND data LIKE ? LIMIT 1", [
        dir.scope,
        "%" + connection.id + "%",
      ]))
      ? await adapter.folderReference(path).catch(() => null)
      : null;
  if (native?.id && page.folder && !page.folder.limited) targets.set("id:" + native.id, page.folder);
  const keys = [...targets.keys()];
  const linked = [
    ...localProjects,
    ...dir.onPage(connection.id, keys).map(match => ({ ...match, source: dir })),
    ...projects.map(match => ({ ...match, source: dir })),
    ...(pending ? pending.onPage(connection.id, keys).map(match => ({ ...match, source: pending })) : []),
  ];
  const paths = new Set(keys.filter(key => key.startsWith("device:")).map(key => key.slice("device:".length)));
  let places: ReturnType<typeof sharedPlaces> | undefined;
  const localPage = { paths, places: () => places ??= sharedPlaces() };
  for (const { locator, link, parent, source } of linked) {
    const drive = locator.kind === "storage" && locator.storageId === SHARED_FOLDER_CONNECTION;
    if (drive && !paths.size) continue;
    if (locator.kind === "storage" && !drive && locator.namespace && native?.namespace !== locator.namespace) continue;
    const target = drive
      ? targets.get("device:" + (await resolveDrive(source, locator, localPage).catch(() => undefined))?.path)
      : locator.kind === "legal-storage"
        ? firm && targets.get("id:" + locator.folderId)
        : locator.kind === "device"
          ? targets.get("device:" + await source.verifiedPath(locator, paths))
          : locator.storageId === connection.id &&
            locator.fingerprint === fingerprint &&
            (locator.id ? targets.get("id:" + locator.id) : targets.get("path:" + locator.path));
    if (!target) continue;
    const name = String(parent.values.name || parent.id);
    const tags = (target.tags ??= []);
    const fieldId = String(link.values.fieldId ?? "folders");
    const existing = tags.find(tag => tag.recordId === parent.id);
    if (existing) {
      if (!(existing.fieldIds ?? ["folders"]).includes(fieldId)) (existing.fieldIds ??= ["folders"]).push(fieldId);
    } else
      tags.push({
        ...(fieldId !== "folders" && { fieldIds: [fieldId] }),
        objectId: parent.objectId,
        recordId: parent.id,
        name,
        private: source === pending || link.values.visibility === "private" || link.values.shared === false,
      });
    if (
      source !== pending && link.values.visibility !== "private" &&
      target === page.folder &&
      (parent.objectId === "matters" || parent.objectId === "clients")
    ) {
      const records = (page.folder.records ??= {});
      records[parent.objectId === "matters" ? "matter" : "client"] ??= {
        directoryId,
        objectId: parent.objectId,
        recordId: parent.id,
        name,
      };
    }
  }
  dir.requireAccount();
}
