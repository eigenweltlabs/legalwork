import type { FolderFieldEntry, FolderLocation } from "@legalwork/types/file-storage";
import { randomUUID } from "node:crypto";
import { portableFolderConnection, SHARED_FOLDER_CONNECTION } from "../project-schema.js";
import { ApiError } from "../errors.js";
import { uuidV5 } from "./matter-projects.js";
import {
  backOfficeRoleAllows,
  folderFields,
  isInternalBackOfficeObject,
  parseFolderLocator,
  type BackOfficeActor,
  type BackOfficeRecord,
  type FolderField,
  type FolderLocator,
} from "./schema.js";
import type { BackOfficeStore } from "./store.js";

export type LinkVisibility = FolderFieldEntry["visibility"];
export type DirectoryLink = {
  link: BackOfficeRecord;
  folder: BackOfficeRecord;
  parent: BackOfficeRecord;
  locator: FolderLocator;
};
const folderNamespace = "96771ec4-7e66-510c-96cd-441fdb60f9a8";
export function folderKey(locator: FolderLocator) {
  switch (locator.kind) {
    case "legal-storage":
      return JSON.stringify(["legal-storage", locator.folderId]);
    case "device":
      return JSON.stringify(["device", locator.device, locator.key]);
    case "storage":
      // A drive marker identifies a connection. The portable address identifies the folder.
      return JSON.stringify(["storage", locator.storageId, locator.fingerprint, locator.namespace,
        locator.storageId === SHARED_FOLDER_CONNECTION ? locator.path : locator.id ?? locator.path]);
  }
}
export function portableFolder(locator: FolderLocator) {
  return locator.kind === "legal-storage" || (locator.kind === "storage" && portableFolderConnection(locator.storageId));
}

const missing = () => new ApiError(404, "folder_unavailable", "This record or folder is unavailable.");
const conflict = (message: string) => new ApiError(409, "folder_conflict", message);
const order = (x: BackOfficeRecord, y: BackOfficeRecord) =>
  Number(y.values.primary) - Number(x.values.primary) || Number(x.values.position) - Number(y.values.position) || x.id.localeCompare(y.id);

/** The same junction backs both directions. Never put a private link in its parent's values. */
export class FolderDirectory {
  readonly model;
  constructor(
    readonly store: BackOfficeStore,
    readonly scope: string,
    readonly actor: BackOfficeActor,
    readonly pending?: { scope: string; actor: BackOfficeActor; visible: (id: string) => boolean },
  ) {
    store.requireAccount(scope, actor);
    this.model = store.model(scope);
    if (this.model.templateVersion < 14) throw conflict("Update the firm’s data service to use folder fields.");
  }
  get device() {
    return this.store.journal.storage.identity.deviceId;
  }
  /** A local record seen from a firm is still local. Recheck its account and assignment after async storage calls. */
  requireAccount() {
    const { scope, actor } = this.pending ?? this;
    this.store.requireAccount(scope, actor);
  }
  private allowed(row: BackOfficeRecord) {
    if (this.scope !== "local") return true;
    if (row.objectId !== "folders" && row.objectId !== "folderLinks") return !this.pending || this.pending.visible(row.id);
    const origin = this.store.db.get("SELECT principal FROM bo_first_sync WHERE id=?", [row.id]);
    return !origin || origin.principal === (this.pending?.actor.principalKey ?? this.store.connectedPrincipalKey());
  }
  private read(id: string) {
    const row = this.store.raw(this.scope, id);
    return row && !row.archivedAt && this.allowed(row) && this.store.canRead(this.scope, row, this.actor, this.model) ? row : null;
  }
  parent(id: string) {
    this.requireAccount();
    const row = this.read(id);
    if (!row || isInternalBackOfficeObject(row.objectId, this.model)) throw missing();
    return row;
  }
  field(record: BackOfficeRecord, fieldId?: string) {
    const model = this.pending ? this.store.model(this.pending.scope) : this.model;
    const object = model.objects.find((o) => o.id === record.objectId && !o.archived);
    const field = object && folderFields(object).find((item) => !fieldId || item.id === fieldId);
    if (this.pending && field) {
      const source = this.model.objects.find(o => o.id === record.objectId && !o.archived);
      if (!source || !folderFields(source).some(f => f.id === field.id))
        throw conflict("This folder field is unavailable on the local copy. Sync the record first.");
    }
    if (!field) throw new ApiError(400, "folder_field", "Add a folder field to this record type first.");
    return field;
  }
  canShare(parent: BackOfficeRecord) {
    return backOfficeRoleAllows(this.store.role(this.scope, parent, this.actor, this.model), "edit");
  }
  visibility(parent: BackOfficeRecord, locator: FolderLocator, requested?: LinkVisibility): LinkVisibility {
    if (!portableFolder(locator)) return "private";
    return requested ?? (this.canShare(parent) ? "inherited" : "private");
  }
  check(parent: BackOfficeRecord, visibility: LinkVisibility) {
    if (visibility === "inherited" && !this.canShare(parent))
      throw new ApiError(403, "folder_read_only", "You can only add personal folders to a view-only record.");
  }
  private rows(key: "record" | "folder", value: string) {
    return this.store
      .accessLookup(this.scope)
      .linking("folderLinks", key, value)
      .filter((row) => !row.archivedAt && this.allowed(row) && this.store.canRead(this.scope, row, this.actor, this.model))
      .sort(order);
  }
  private join(link: BackOfficeRecord): DirectoryLink[] {
    if (!this.allowed(link)) return [];
    const folder = this.read(String(link.values.folder)),
      parent = this.read(String(link.values.record));
    const locator = parseFolderLocator(folder?.values.locator);
    if (!parent || folder?.objectId !== "folders" || !locator) return [];
    return [{ link, parent, folder, locator }];
  }
  list(recordId: string, fieldId?: string) {
    this.parent(recordId);
    return this.rows("record", recordId)
      .filter((link) => !fieldId || link.values.fieldId === fieldId)
      .flatMap((link) => this.join(link));
  }
  /** Narrow the junction by the visible storage page before checking each record’s access. */
  onPage(storageId: string, keys: string[]) {
    const ids = this.store.db.all(
      `WITH candidates AS (
      SELECT id, json_extract(data,'$.values.locator') AS ref FROM bo_records
      WHERE scope=?1 AND object_id='folders' AND json_valid(json_extract(data,'$.values.locator'))
    ), page AS (SELECT value FROM json_each(?3))
    SELECT r.record_id FROM candidates c JOIN bo_record_relations r ON r.scope=?1 AND r.field_id='folder' AND r.target_id=c.id
    WHERE CASE json_extract(c.ref,'$.kind')
      WHEN 'legal-storage' THEN ?2='firm' AND 'id:'||json_extract(c.ref,'$.folderId') IN page
      WHEN 'storage' THEN (json_extract(c.ref,'$.storageId')=?2 AND
        coalesce('id:'||json_extract(c.ref,'$.id'),'path:'||json_extract(c.ref,'$.path')) IN page)
        OR (json_extract(c.ref,'$.storageId')=?5 AND EXISTS (SELECT 1 FROM page WHERE value LIKE 'device:%'))
      WHEN 'device' THEN ?2<>'firm' AND json_extract(c.ref,'$.device')=?4 END`,
      [this.scope, storageId, JSON.stringify(keys), this.device, SHARED_FOLDER_CONNECTION],
    );
    return ids.flatMap((row) => {
      const link = this.read(String(row.record_id));
      return link?.objectId === "folderLinks" ? this.join(link) : [];
    });
  }
  visible() {
    return this.store.records(this.scope, this.actor, "folderLinks").flatMap((link) => this.join(link));
  }
  reverse(locator: FolderLocator) {
    return this.visible().filter((row) => folderKey(row.locator) === folderKey(locator));
  }
  folderId(locator: FolderLocator) {
    // A personal attachment must not collide with another member’s invisible copy.
    const owner = this.scope === "local" ? this.store.connectedPrincipalKey() ?? this.actor.userId : this.actor.userId;
    return uuidV5(JSON.stringify([owner, folderKey(locator)]), folderNamespace);
  }
  // An absolute path is never written to a synced record or to its history.
  private bindingsReady = false;
  private localBindings() {
    if (this.bindingsReady) return this.store.db;
    this.store.db.exec(
      "CREATE TABLE IF NOT EXISTS folder_device_paths (scope TEXT, owner TEXT, key TEXT, path TEXT NOT NULL, PRIMARY KEY(scope,owner,key))",
    );
    this.store.db.exec(
      "CREATE TABLE IF NOT EXISTS folder_device_locations (scope TEXT, owner TEXT, key TEXT, storage_id TEXT, relative_path TEXT, PRIMARY KEY(scope,owner,key))",
    );
    this.bindingsReady = true;
    return this.store.db;
  }
  driveBinding(locator: FolderLocator): Extract<FolderLocator, { kind: "device" }> {
    return { kind: "device", device: this.device, key: uuidV5(JSON.stringify([this.device, "drive", folderKey(locator)]), folderNamespace) };
  }
  bind(path: string, location?: FolderLocation, drive?: FolderLocator): FolderLocator {
    this.requireAccount();
    const key = drive ? this.driveBinding(drive).key : uuidV5(JSON.stringify([this.device, path]), folderNamespace);
    this.localBindings().run("INSERT OR REPLACE INTO folder_device_paths VALUES (?,?,?,?)", [this.scope, this.actor.userId, key, path]);
    if (location)
      this.localBindings().run("INSERT OR REPLACE INTO folder_device_locations VALUES (?,?,?,?,?)", [
        this.scope,
        this.actor.userId,
        key,
        location.storageId,
        location.path,
      ]);
    return { kind: "device", device: this.device, key };
  }
  location(locator: Extract<FolderLocator, { kind: "device" }>) {
    if (locator.device !== this.device) return;
    const row = this.localBindings().get(
      "SELECT storage_id,relative_path FROM folder_device_locations WHERE scope=? AND owner=? AND key=?",
      [this.scope, this.actor.userId, locator.key],
    );
    if (typeof row?.storage_id === "string" && typeof row.relative_path === "string")
      return { storageId: row.storage_id, path: row.relative_path };
  }
  path(locator: Extract<FolderLocator, { kind: "device" }>) {
    const path =
      locator.device === this.device &&
      this.localBindings().get("SELECT path FROM folder_device_paths WHERE scope=? AND owner=? AND key=?", [
        this.scope,
        this.actor.userId,
        locator.key,
      ])?.path;
    return typeof path === "string" ? path : undefined;
  }
  private save(objectId: string, id: string, values: BackOfficeRecord["values"], existing?: BackOfficeRecord, archived = false) {
    return this.store.saveRecord(
      this.scope,
      this.actor,
      {
        objectId,
        id,
        revision: existing?.revision ?? 0,
        ...(!existing ? { create: true } : {}),
        values,
        archived,
      },
      undefined,
      undefined,
      { sharing: { entries: [], follows: true } },
    );
  }
  attach(
    parent: BackOfficeRecord,
    field: FolderField,
    locator: FolderLocator,
    visibility: LinkVisibility,
    options: { connectionId?: string; position?: number; primary?: boolean } = {},
  ) {
    if (this.pending) this.parent(parent.id);
    this.check(parent, visibility);
    if (!portableFolder(locator) && visibility !== "private") throw conflict("Folders only on this computer or in a personal connection stay private.");
    const id = this.folderId(locator);
    const linked = this.rows("record", parent.id).filter((row) => row.values.fieldId === field.id);
    // Re-selecting a folder must not duplicate it or change a decision made in Share.
    const existing = linked.find((item) => {
      const known = parseFolderLocator(this.read(String(item.values.folder))?.values.locator);
      if (!known) return false;
      if (folderKey(known) === folderKey(locator)) return true;
      // A drive linked by an older app may already have a private, device-only reference.
      if (known.kind === "device" && locator.kind === "storage" && locator.storageId === SHARED_FOLDER_CONNECTION) {
        const path = this.path(known);
        return path && path === this.path(this.driveBinding(locator));
      }
      return false;
    });
    if (existing) return existing;
    if (!field.multiple && linked.length) throw conflict("Remove the current folder before choosing another.");
    const matching = linked.filter((row) => row.values.visibility === visibility);
    const stored = this.store.raw(this.scope, id);
    if (stored) {
      const known = parseFolderLocator(stored.values.locator);
      if (stored.objectId !== "folders" || !known || folderKey(known) !== folderKey(locator) || stored.archivedAt || !this.read(id))
        throw missing();
    } else this.save("folders", id, { name: "Folder", locator: JSON.stringify(locator) });
    const connectionId = options.connectionId ?? randomUUID();
    const linkId = options.connectionId ? uuidV5(JSON.stringify([parent.id, field.id, connectionId]), folderNamespace) : randomUUID();
    return this.save("folderLinks", linkId, {
      name: "Folder link",
      folder: id,
      record: parent.id,
      fieldId: field.id,
      visibility,
      connectionId,
      position: options.position ?? Math.max(-1, ...matching.map((item) => Number(item.values.position))) + 1,
      primary: (options.primary ?? !matching.length) && !matching.some((item) => item.values.primary),
    });
  }
  change(recordId: string, id: string, action: "remove" | "primary" | "private" | "inherited" | "up" | "down", revision: number) {
    const parent = this.parent(recordId);
    const rows = this.rows("record", recordId);
    const row = rows.find((item) => item.id === id);
    if (!row || row.revision !== revision) throw conflict("The folder changed. Reload this record.");
    const field = this.field(parent, String(row.values.fieldId));
    this.check(parent, row.values.visibility === "private" ? "private" : "inherited");
    const peers = rows.filter((r) => r.values.fieldId === field.id && r.values.visibility === row.values.visibility);
    const write = (link: BackOfficeRecord, values: BackOfficeRecord["values"], archived = false) =>
      this.save("folderLinks", link.id, values, link, archived);
    if (action === "primary") {
      if (row.values.primary) return;
      for (const other of peers) if (other.values.primary) write(other, { primary: false });
      write(row, { primary: true });
    } else if (action === "up" || action === "down") {
      const ordered = peers.filter((r) => !r.values.primary);
      const index = ordered.indexOf(row),
        to = index + (action === "up" ? -1 : 1);
      if (index < 0 || !ordered[to]) return;
      ordered.splice(to, 0, ...ordered.splice(index, 1));
      ordered.forEach((item, i) => {
        if (item.values.position !== i + 1) write(item, { position: i + 1 });
      });
    } else {
      if (action === "remove") write(row, {}, true);
      else {
        this.check(parent, action);
        if (row.ownerId !== this.actor.userId) throw missing();
        if (row.values.visibility === action) return;
        const target = rows.filter((r) => r.values.fieldId === field.id && r.values.visibility === action);
        if (target.some((r) => !field.multiple || r.values.folder === row.values.folder)) throw conflict("This folder is already linked.");
        const locator = parseFolderLocator(this.read(String(row.values.folder))?.values.locator);
        if (action === "inherited" && (!locator || !portableFolder(locator)))
          throw conflict("Folders only on this computer or in a personal connection stay private.");
        write(row, { visibility: action, primary: !target.length });
      }
      const next = peers.find((r) => r !== row);
      if (row.values.primary && next) write(next, { primary: true });
    }
  }
}
