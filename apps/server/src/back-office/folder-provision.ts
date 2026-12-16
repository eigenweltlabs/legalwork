import { createHash } from "node:crypto";
import type { FolderCreationPlan, FolderLocation } from "@legalwork/types/file-storage";
import { ApiError } from "../errors.js";
import { storagePath } from "../file-storage/common.js";
import type { BackOfficeRecord, FolderField, FolderLocator } from "./schema.js";
import type { FolderDirectory, LinkVisibility } from "./folder-directory.js";

type RecordRow = BackOfficeRecord;
type Place = FolderLocation & { locator: FolderLocator };
export type FilingStorage = {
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

/** Recompute the destinations on confirmation. The client never supplies a path to write to. */
export function folderCreationPlan(locations: FolderLocation[], expectedPlan?: string): FolderCreationPlan {
  const token = createHash("sha256").update(JSON.stringify(locations)).digest("hex");
  if (expectedPlan && token !== expectedPlan)
    throw new ApiError(409, "folder_plan_changed", "The folder location changed. Review the new path before creating the folder.");
  return { locations, token };
}

/** Resolve the entire hierarchy before writing anything, including any previously linked parent. */
async function planFolders(
  dir: FolderDirectory,
  storage: FilingStorage,
  record: RecordRow,
  field: FolderField,
  input: FilingInput,
  requested: LinkVisibility | undefined,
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
  const client = matter && clientId ? dir.parent(clientId) : undefined;
  if (client && (client.objectId !== "clients" || !clients.includes(client.id))) throw refuse("Choose a client linked to this matter.");
  if (matter && !client && field.requireClient && !clients.length)
    throw new ApiError(409, "folder_client_required", "Select a filing client for this matter.");
  if (matter && !client && clients.length > 1) throw refuse("Select a filing client for this matter.");
  // Reuse a previous choice, including an explicitly private folder. An explicit request to publish
  // must never reuse a private parent or reveal its path through a newly created child.
  const current = (row: RecordRow, spec: FolderField) => {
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
  const legacy = !linkedClient ? await storage.existingClient?.(client.id) : undefined;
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

export async function provision(
  dir: FolderDirectory, storage: FilingStorage, record: RecordRow, field: FolderField, input: FilingInput,
) {
  const requested = input.visibility ?? (dir.canShare(record) ? undefined : "private");
  const steps = await planFolders(dir, storage, record, field, input, requested);
  dir.parent(record.id);
  const plan = folderCreationPlan(steps.map(step => step.destination), input.expectedPlan);
  // Keep the entire hierarchy in the confirmation token. Only this record's folder is shown.
  if (input.action === "preview") return { ...plan, targetIndex: steps.findIndex(step => step.link?.row.id === record.id) };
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
