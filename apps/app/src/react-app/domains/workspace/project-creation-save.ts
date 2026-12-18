import type { QueryClient } from "@tanstack/react-query";
import { BackOfficeRecordSchema, validateBackOfficeValues, z } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { applySavedRecord, writeBackOfficeRecord, type BackOfficeDirectory } from "../back-office/api";
import { creatableRecordObject } from "../back-office/record-creation-values";
import { folderMatch, offerClientFolder, type FilingDecision } from "../files/folder-plan";
import { clientIds, pickedFolder, type ProjectMatter, type Preview } from "./project-creation-folders";
import type { PlannedProjectFolder } from "./project-folder-picker";
import type { RecordChoice } from "./project-creation-record-picker";

/** Only the first explicitly selected client fills a vacant matter link. Extra clients belong to the project. */
export async function saveProjectRecords(
  client: LegalworkServerClient, cache: QueryClient, directory: BackOfficeDirectory, matters: ProjectMatter[],
  clients: RecordChoice[], onSaved: (matters: ProjectMatter[], clients: RecordChoice[]) => void,
) {
  const first = clients[0];
  const records = clients.filter(item => item.fresh).map(item => item.record);
  let saved = matters.map(matter => {
    if (!matter.fresh) return matter;
    const record = first && !clientIds(matter).length
      ? { ...matter.record, values: { ...matter.record.values, clients: [first.record.id] } }
      : matter.record;
    records.push(record);
    return { ...matter, fresh: false, record };
  });
  const savedClients = clients.map(item => ({ ...item, fresh: false }));
  if (records.length) {
    for (const record of records) {
      const object = creatableRecordObject(directory, record.objectId);
      if (!object) throw new Error(t("back_office.create.unavailable"));
      validateBackOfficeValues(object, record.values);
    }
    await client.backOffice("/records/batch", { method: "POST", body: {
      directoryId: directory.directoryId, expectedUserId: directory.permissions.userId,
      expectedPrincipalKey: directory.permissions.principalKey,
      records: records.map(({ id, objectId, values }) => ({ id, objectId, values })),
    } });
    onSaved(saved, savedClients);
    void cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl] });
  }
  for (const matter of matters) {
    if (matter.fresh || !first || clientIds(matter).length) continue;
    const result = z.object({ record: BackOfficeRecordSchema }).parse(await writeBackOfficeRecord(client, directory, {
      id: matter.record.id, objectId: "matters", revision: matter.record.revision, values: { clients: [first.record.id] },
    }));
    // Keep successful writes on retry if a later matter has a revision conflict.
    saved = saved.map(item => item === matter ? { ...item, record: result.record } : item);
    onSaved(saved, savedClients);
    await applySavedRecord(cache, client.baseUrl, directory, result.record);
  }
  return saved;
}

export async function fileMatterFolder(
  client: LegalworkServerClient, cache: QueryClient, matter: ProjectMatter, preview: Preview,
) {
  const { target, plan } = preview;
  const { filing } = matter;
  const existing = filing.mode === "existing" ? filing.existing : undefined;
  const source = existing?.workspaceId ?? preview.workspaceId;
  if (!source || !target) throw new Error(t("filing.unavailable"));
  const { directoryId, recordId, fieldId, expectedUserId, clientId, projectName } = target;
  const address = { directoryId, recordId, fieldId, expectedUserId };
  let request: FilingDecision;
  if (existing) {
    request = { ...address, action: "attach", selection: existing.selection, ...(existing.private && { visibility: "private" }) };
  } else {
    if (!plan?.token || plan.status !== "new") throw new Error(t("filing.path_changed"));
    request = { ...address, action: "provision", projectName, clientId, destination: filing.destination, expectedPlan: plan.token };
  }
  const result = await client.folderFields(source, request);
  const selection = existing?.selection ?? plan?.location;
  const entry = result.entries.find(item => selection && ("localPath" in selection
    ? item.folder?.kind === "local" && item.folder.path === selection.localPath
    : item.location?.storageId === selection.storageId && item.location.path === selection.path))
    ?? (result.entries.length === 1 ? result.entries[0] : undefined);
  if (!entry?.folder) throw new Error(t("filing.unavailable"));
  offerClientFolder(client, source, address, plan?.existingClient, cache);
  void cache.invalidateQueries({ queryKey: ["storage-children"] });
  void cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl, "folder-fields"] });
  void cache.invalidateQueries({ queryKey: ["record-folders", client.baseUrl] });
  return pickedFolder({ ...entry.folder, private: entry.folder.private || entry.visibility === "private" });
}

/**
 * Provider creation is deferred even for extra project-only folders. Never adopt a folder that appeared meanwhile.
 * New parents come first. `created` remembers each path, so a retry continues where it stopped.
 */
export async function makeProjectFolder(
  client: LegalworkServerClient, cache: QueryClient, proposal: PlannedProjectFolder, created: Set<string>,
) {
  const { destination: { storageId, path }, workspaceId, name, fresh = 0 } = proposal;
  const parts = path.split("/");
  const parent = parts.slice(0, -1).join("/");
  for (let depth = parts.length - fresh; depth <= parts.length; depth++) {
    const at = parts.slice(0, depth).join("/");
    const above = parts.slice(0, depth - 1).join("/");
    const key = JSON.stringify([workspaceId, storageId, at]);
    if (created.has(key)) continue;
    if (await folderMatch(client, workspaceId, storageId, above, parts[depth - 1])) throw new Error(t("filing.path_changed"));
    await client.createStorageFolder(workspaceId, storageId, at);
    created.add(key);
    void cache.invalidateQueries({ queryKey: ["storage-children", workspaceId, storageId, above] });
  }
  const folder = await folderMatch(client, workspaceId, storageId, parent, name);
  if (folder?.kind !== "folder" || folder.limited) throw new Error(t("filing.refresh_created"));
  return proposal.resolve(folder);
}
