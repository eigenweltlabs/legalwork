import { createHash } from "node:crypto";
import type { FolderCreationPlan, FolderFieldRequest, FolderLocation, StorageEntry } from "@legalwork/types/file-storage";
import { ApiError } from "../errors.js";
import { storagePath } from "../file-storage/common.js";
import type { BackOfficeRecord, FolderField, FolderLocator } from "./schema.js";
import type { FolderDirectory, LinkVisibility } from "./folder-directory.js";

type RecordRow = BackOfficeRecord;
type Place = FolderLocation & { locator: FolderLocator };
export type FilingStorage = {
  lookup?(location: FolderLocation): Promise<StorageEntry | null>;
  locate(locator: FolderLocator): Promise<FolderLocation | undefined>;
  markShared?(locator: FolderLocator): Promise<void>;
  existingClient?(id: string): Promise<FolderLocation | undefined>;
  create(base: FolderLocation, name: string): Promise<Place>;
};
const refuse = (message: string) => new ApiError(409, "folder_layout", message);
const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
function segment(value: string) {
  const name = value
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/, "");
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw refuse("Choose a valid folder name.");
  return name;
}
export function folderName(pattern: string, record: RecordRow, client?: RecordRow, matter?: RecordRow, projectName?: string) {
  return segment(
    pattern
      .replace(/\{(?:(client|matter|project)\.)?([\w-]+)\}/g, (_, type, field) => {
        if (field !== "name" && field !== "fileNumber") throw refuse("Use name or fileNumber in the folder pattern.");
        if (type === "project") return field === "name" ? (projectName ?? "") : "";
        const source = type === "client" ? client : type === "matter" ? matter : record;
        return text(source?.values[field]);
      })
      .replace(/^[\s–—_-]+|[\s–—_-]+$/g, ""),
  );
}
const root = (field: FolderField) => ({ storageId: field.storageId, path: storagePath(field.root) });

type FilingInput = {
  action?: "preview" | "provision"; expectedPlan?: string;
  destination?: FolderLocation;
  clientDestination?: FolderLocation;
  clientId?: string; projectName?: string; visibility?: LinkVisibility;
};
type Destination = FolderLocation & { private?: boolean };
type FolderStep = {
  base: Destination; name: string; destination: Destination;
  link?: { row: RecordRow; spec: FolderField };
};

export function folderDestination(base: FolderLocation, name: string): FolderLocation {
  return { storageId: base.storageId, path: storagePath([base.path, name].filter(Boolean).join("/"), false) };
}

/** A rename keeps the planned parents. Picking another branch only files the requested record there. */
function chooseDestination(steps: FolderStep[], index: number, destination: FolderLocation): FolderStep[] {
  const step = steps[index];
  if (!step) throw refuse("A folder is already linked.");
  const parts = storagePath(destination.path, false).split("/");
  const name = parts.pop()!;
  if (segment(name) !== name || /^~lw~[A-Za-z0-9_-]+~/.test(name)) throw refuse("Choose a valid folder name.");
  const base: Destination = { storageId: destination.storageId, path: parts.join("/") };
  if (step.base.private && step.base.storageId === base.storageId && base.path.startsWith(step.base.path + "/"))
    base.private = true;
  if (base.storageId !== step.base.storageId || base.path !== step.base.path)
    return [{ base, name, destination, link: step.link }];
  step.name = name;
  // Later steps may take their base from this one (Matter / Client).
  for (const item of steps.slice(index)) item.destination.path = folderDestination(item.base, item.name).path;
  return steps;
}

/**
 * A chosen location may sit inside folders that do not exist yet. Plan each of them, up to an existing folder,
 * or up to a folder this filing already plans, which then keeps its own parents and record link.
 */
async function addNewParents(lookup: NonNullable<FilingStorage["lookup"]>, planned: FolderStep[], steps: FolderStep[]) {
  const first = steps[0];
  const owner = planned.filter(item => item.destination.storageId === first.base.storageId &&
    (first.base.path + "/").startsWith(item.destination.path + "/"))
    .sort((a, b) => b.destination.path.length - a.destination.path.length)[0];
  for (let step = first; step.base.path;) {
    const place = step.base;
    if (owner?.destination.path === place.path) {
      step.base = owner.destination;
      for (let item: FolderStep | undefined = owner; item; item = planned.find(other => other.destination === item?.base)) steps.unshift(item);
      return;
    }
    // A lookup inside a missing folder fails, so its parent is tried next. The full check later confirms every step.
    const found = owner ? undefined : await lookup(place).catch(() => undefined);
    if (found?.kind === "folder" && !found.limited) return;
    const parts = place.path.split("/");
    const name = parts.pop()!;
    if (!found && (segment(name) !== name || /^~lw~[A-Za-z0-9_-]+~/.test(name))) throw refuse("Choose a valid folder name.");
    step = { base: { storageId: place.storageId, path: parts.join("/") }, name, destination: place };
    steps.unshift(step);
    // Without an error the parent exists. The full check reports a file or a limited folder in the way.
    if (found !== undefined) return;
  }
}

/** Recheck the provider before a confirmed write, including the parents of a suggested folder. */
export async function folderCreationPlan(storage: FilingStorage, initial: FolderStep[], index: number, input: FilingInput) {
  const steps = input.destination ? chooseDestination(initial, index, input.destination) : initial;
  if (input.destination && input.action !== "preview" && !input.expectedPlan) throw refuse("Review the folder location first.");
  // Keep the suggested location navigable when its storage is disconnected.
  const unavailable = (error: unknown) => {
    if (input.action !== "preview" || !(error instanceof ApiError)) throw error;
    const preview: FolderCreationPlan = {
      locations: steps.map(({ destination }) => destination), targetIndex: steps === initial ? index : steps.length - 1,
      token: "", status: "unavailable", error: error.message, pendingParents: [],
    };
    return { preview, steps: [] };
  };
  if (steps !== initial && storage.lookup) {
    try {
      await addNewParents(storage.lookup.bind(storage), initial.slice(0, index), steps);
    } catch (error) {
      return unavailable(error);
    }
  }
  const targetIndex = steps === initial ? index : steps.length - 1;
  const target = steps[targetIndex];
  const missing = new Set<Destination>();
  const existing = new Map<FolderStep, StorageEntry>();
  const locations = steps.map(({ destination }) => destination);
  if (storage.lookup) {
    for (const step of steps) {
      let found: StorageEntry | null;
      try {
        found = missing.has(step.base) ? null : await storage.lookup(step.destination);
      } catch (error) {
        return unavailable(error);
      }
      if (found) {
        existing.set(step, found);
        // Keep the provider's canonical path (including casing and escaped segments)
        // when continuing under an existing, unlinked parent.
        if (found.kind === "folder" && found.path !== step.destination.path) {
          step.destination.path = found.path;
          for (const child of steps.slice(steps.indexOf(step) + 1))
            child.destination.path = folderDestination(child.base, child.name).path;
        }
      }
      else missing.add(step.destination);
      if (found?.kind === "file" || found?.limited || (step === target && found)) break;
    }
  }
  const identities = steps.map(step => {
    const item = existing.get(step);
    return item && [item.kind, item.path, item.id, item.limited];
  });
  const token = createHash("sha256").update(JSON.stringify([locations, identities, targetIndex])).digest("hex");
  if (input.expectedPlan && token !== input.expectedPlan)
    throw new ApiError(409, "folder_plan_changed", "The folder location changed. Review the new path before creating the folder.");
  const match = existing.get(target);
  const blocked = [...existing.values()].find(entry => entry.kind === "file" || entry.limited);
  const status = match?.limited ? "limited" : match?.kind ?? (blocked?.limited ? "limited" : blocked ? "file" : "new");
  const pendingParents = [...missing].filter(place => place.storageId === target?.destination.storageId &&
    target.destination.path.startsWith(place.path + "/")).map(place => place.path);
  if (match) locations[targetIndex] = { storageId: target.destination.storageId, path: match.path };
  const preview: FolderCreationPlan = { locations, targetIndex, token, status, pendingParents, privateParent: target?.base.private };
  const parent = steps.find(step => step.destination === target?.base && step.link?.row.objectId === "clients");
  if (parent?.link && existing.get(parent)?.kind === "folder" && (status === "new" || status === "folder")) {
    const { row, spec } = parent.link;
    preview.existingClient = { recordId: row.id, fieldId: spec.id, name: text(row.values.name), location: parent.destination };
  }
  if (input.action !== "preview" && status !== "new") throw refuse("Choose the existing folder or change the folder name.");
  // Reuse an existing parent as a container without silently linking it to another record.
  return { preview, steps: steps.filter(step => !existing.has(step)) };
}

/** Resolve the entire hierarchy before writing anything, including any previously linked parent. */
async function planFolders(
  dir: FolderDirectory,
  storage: FilingStorage,
  record: RecordRow,
  field: FolderField,
  input: FilingInput,
  requested: LinkVisibility | undefined,
  draft?: { matter: RecordRow; client?: RecordRow },
) {
  const steps: FolderStep[] = [];
  const add = (base: Destination, name: string, link?: FolderStep["link"]) => {
    const destination = folderDestination(base, name);
    steps.push({ base, name, destination, link });
    return destination;
  };
  const matter = record.objectId === "matters" ? record : undefined;
  const clients =
    matter && Array.isArray(matter.values.clients) ? matter.values.clients.filter((v): v is string => typeof v === "string") : [];
  const clientId = input.clientId ?? (clients.length === 1 ? clients[0] : undefined);
  const client = draft?.client ?? (matter && clientId ? dir.parent(clientId) : undefined);
  // The project form can preview a client choice before the relation is saved.
  if (client && (client.objectId !== "clients" || (!clients.includes(client.id) && !(input.action === "preview" && clients.length === 0)))) throw refuse("Choose a client linked to this matter.");
  if (matter && !client && field.requireClient && !clients.length)
    throw new ApiError(409, "folder_client_required", "Select a filing client for this matter.");
  if (matter && !client && clients.length > 1) throw refuse("Select a filing client for this matter.");
  // Reuse a previous choice, including an explicitly private folder. An explicit request to publish
  // must never reuse a private parent or reveal its path through a newly created child.
  const current = (row: RecordRow, spec: FolderField) => {
    if (row === draft?.matter || row === draft?.client) return undefined;
    const links = dir.list(row.id, spec.id);
    const preferred = requested ?? "inherited";
    return links.find(item => item.link.values.visibility === preferred) ?? (input.visibility !== "inherited" ? links[0] : undefined);
  };
  const ensure = async (row: RecordRow, spec: FolderField, base: Destination) => {
    const linked = current(row, spec);
    if (linked) {
      const place = await storage.locate(linked.locator);
      if (!place) throw refuse("The linked folder is unavailable on this computer.");
      return { ...place, private: linked.link.values.visibility === "private" };
    }
    if (input.visibility) dir.check(row, input.visibility);
    return add(base, folderName(spec.pattern, row, client, matter, input.projectName), { row, spec });
  };
  if (!client || !matter) {
    await ensure(record, field, root(field));
    return steps;
  }
  const clientField = dir.field(client);
  const linkedClient = current(client, clientField);
  if (input.visibility && !current(matter, field)) dir.check(matter, input.visibility);
  const previewClient = input.action === "preview" && input.clientDestination;
  const legacy = !linkedClient && client !== draft?.client ? (previewClient || await storage.existingClient?.(client.id)) : undefined;
  if (input.visibility && !linkedClient && !legacy && clientField.automatic) dir.check(client, input.visibility);
  const clientFolder = (base: Destination) =>
    legacy ?? (linkedClient || clientField.automatic ? ensure(client, clientField, base) : undefined);
  if (field.layout === "matter-client") {
    const place = await ensure(matter, field, root(field));
    await clientFolder(place);
    return steps;
  }
  if (field.layout === "separate") {
    await clientFolder(root(clientField));
    await ensure(matter, field, root(field));
    return steps;
  }
  if (current(matter, field)) return steps;
  let base = root(field);
  if (field.layout === "project-client-matter" && !linkedClient && !legacy) {
    base = add(base, segment(input.projectName || text(matter.values.name)));
  } else if (field.layout === "client-matter" && !field.root && field.storageId === "firm") {
    base = root(clientField);
  }
  const nested = await clientFolder(base);
  await ensure(matter, field, nested ?? base);
  return steps;
}

/** Preview the same provider paths as provision without saving a client, matter or link. */
export async function previewDraftMatter(
  dir: FolderDirectory, storage: FilingStorage, input: Extract<FolderFieldRequest, { action: "preview" }>,
) {
  const values = input.draftMatter;
  if (!values || dir.pending || !dir.actor.edit || input.visibility || input.clientDestination)
    throw refuse("Choose an editable matter in the current directory.");
  const now = new Date().toISOString();
  const draft = (objectId: string, id: string, name: string): RecordRow => {
    const object = dir.model.objects.find(item => item.id === objectId && !item.archived);
    if (!object) throw refuse("This record type cannot be created here.");
    return { objectId, id, sourceId: null, values: { name }, ownerId: dir.actor.userId, access: "org", members: [],
      revision: 0, schemaRevision: dir.model.revision, createdAt: now, updatedAt: now, archivedAt: null };
  };
  const matter = draft("matters", input.recordId, values.name);
  if (values.fileNumber) matter.values.fileNumber = values.fileNumber;
  const client = values.client && draft("clients", values.client.id, values.client.name);
  if (client && client.id !== input.clientId) throw refuse("Choose one client for this matter.");
  if (input.clientId) matter.values.clients = [input.clientId];
  const steps = await planFolders(dir, storage, matter, dir.field(matter, input.fieldId), input, undefined, { matter, client });
  const result = await folderCreationPlan(storage, steps, steps.findIndex(step => step.link?.row === matter), input);
  dir.requireAccount();
  if (input.clientId && !client) dir.parent(input.clientId);
  return result.preview;
}

export async function provision(
  dir: FolderDirectory, storage: FilingStorage, record: RecordRow, field: FolderField, input: FilingInput,
) {
  const requested = input.visibility ?? (dir.canShare(record) ? undefined : "private");
  const initial = await planFolders(dir, storage, record, field, input, requested);
  const { preview, steps } = await folderCreationPlan(storage, initial, initial.findIndex(step => step.link?.row.id === record.id), input);
  dir.parent(record.id);
  if (input.action === "preview") return preview;
  for (const { base, name, destination, link } of steps) {
    const made = await storage.create(base, name);
    if (!link) continue;
    const { row, spec } = link;
    const visibility = dir.visibility(row, made.locator, base.private ? "private" : requested);
    dir.attach(row, spec, made.locator, visibility);
    // A nested step uses this destination as its base. Keep children of private folders private.
    destination.private = visibility === "private";
    if (visibility === "inherited") await storage.markShared?.(made.locator);
  }
}
