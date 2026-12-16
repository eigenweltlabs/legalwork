import type { FolderLocation } from "@legalwork/types/file-storage";
import { ApiError } from "../errors.js";
import { storagePath } from "../file-storage/common.js";
import type { BackOfficeRecord, FolderField, FolderLocator } from "./schema.js";
import type { FolderDirectory, LinkVisibility } from "./folder-directory.js";

type RecordRow = BackOfficeRecord;
type Place = FolderLocation & { locator: FolderLocator };
export type FilingStorage = {
  locate(locator: FolderLocator): Promise<FolderLocation | undefined>;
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

/** Provision only after confirmation. A missing provider or revoked link is never a reason to create a replacement. */
export async function provision(
  dir: FolderDirectory,
  storage: FilingStorage,
  record: RecordRow,
  field: FolderField,
  input: { clientId?: string; projectName?: string; visibility?: LinkVisibility },
) {
  const matter = record.objectId === "matters" ? record : undefined;
  const clients =
    matter && Array.isArray(matter.values.clients) ? matter.values.clients.filter((v): v is string => typeof v === "string") : [];
  const clientId = input.clientId ?? (clients.length === 1 ? clients[0] : undefined);
  const client = matter && clientId ? dir.parent(clientId) : undefined;
  if (client && (client.objectId !== "clients" || !clients.includes(client.id))) throw refuse("Choose a client linked to this matter.");
  if (matter && !client && (field.requireClient || clients.length > 1)) throw refuse("Select a filing client for this matter.");
  const visibility = input.visibility ?? "private";
  // A private link can use an existing shared folder. Never expose a private parent when filing a shared link.
  const current = (row: RecordRow, spec: FolderField) => {
    const links = dir.list(row.id, spec.id);
    return links.find((item) => item.link.values.visibility === visibility) ?? links.find((item) => item.link.values.visibility === "inherited");
  };
  const ensure = async (row: RecordRow, spec: FolderField, base: FolderLocation) => {
    const linked = current(row, spec);
    if (linked) {
      const place = await storage.locate(linked.locator);
      if (!place) throw refuse("The linked folder is unavailable on this computer.");
      return place;
    }
    dir.check(row, visibility);
    const made = await storage.create(base, folderName(spec.pattern, row, client, matter, input.projectName));
    dir.attach(row, spec, made.locator, made.locator.kind === "device" ? "private" : visibility);
    return made;
  };
  if (!client || !matter) {
    await ensure(record, field, root(field));
    return;
  }
  const clientField = dir.field(client);
  const linkedClient = current(client, clientField);
  if (!current(matter, field)) dir.check(matter, visibility);
  const legacy = !linkedClient ? await storage.existingClient?.(client.id) : undefined;
  if (!linkedClient && !legacy && clientField.automatic) dir.check(client, visibility);
  const clientFolder = (base: FolderLocation) =>
    legacy ?? (linkedClient || clientField.automatic ? ensure(client, clientField, base) : undefined);
  if (field.layout === "matter-client") {
    const place = await ensure(matter, field, root(field));
    await clientFolder(place);
    return;
  }
  if (field.layout === "separate") {
    await clientFolder(root(clientField));
    await ensure(matter, field, root(field));
    return;
  }
  if (current(matter, field)) return;
  let base = root(field);
  if (field.layout === "project-client-matter" && !linkedClient && !legacy) {
    base = await storage.create(base, segment(input.projectName || text(matter.values.name)));
  } else if (field.layout === "client-matter" && !field.root && field.storageId === "firm") {
    base = root(clientField);
  }
  const nested = await clientFolder(base);
  await ensure(matter, field, nested ?? base);
}
