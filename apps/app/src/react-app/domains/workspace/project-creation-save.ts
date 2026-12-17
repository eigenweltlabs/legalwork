import type { QueryClient } from "@tanstack/react-query";
import { BackOfficeRecordSchema, validateBackOfficeValues, z } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { applySavedRecord, writeBackOfficeRecord, type BackOfficeDirectory } from "../back-office/api";
import { creatableRecordObject } from "../back-office/record-creation-values";
import { folderMatch, offerClientFolder, type FilingDecision } from "../files/folder-plan";
import { clientIds, pickedFolder, type ProjectMatter, type useProjectFiling } from "./project-creation-folders";
import type { PlannedProjectFolder } from "./project-folder-picker";
import type { RecordChoice } from "./project-creation-record-picker";

/** Only the first explicitly selected client fills a vacant matter link. Extra clients belong to the project. */
export async function saveProjectRecords(
  client: LegalworkServerClient, cache: QueryClient, directory: BackOfficeDirectory, matter: ProjectMatter | undefined,
  clients: RecordChoice[], onSaved: (matter: ProjectMatter | undefined, clients: RecordChoice[]) => void,
) {
  const first = clients[0];
  const assign = matter && !clientIds(matter).length && first;
  const row = matter && assign
    ? { ...matter.record, values: { ...matter.record.values, clients: [assign.record.id] } }
    : matter?.record;
  const records = clients.filter(item => item.fresh).map(item => item.record);
  if (matter?.fresh && row) records.push(row);
  let saved = matter;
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
    if (matter && row) saved = { ...matter, fresh: false, record: matter.fresh ? row : matter.record,
      client: matter.client && { ...matter.client, fresh: false } };
    onSaved(saved, savedClients);
    void cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl] });
  }
  if (matter && !matter.fresh && assign) {
    const result = z.object({ record: BackOfficeRecordSchema }).parse(await writeBackOfficeRecord(client, directory, {
      id: matter.record.id, objectId: "matters", revision: matter.record.revision, values: { clients: [assign.record.id] },
    }));
    saved = { ...matter, record: result.record, client: savedClients[0] };
    onSaved(saved, savedClients);
    await applySavedRecord(cache, client.baseUrl, directory, result.record);
  }
  return saved;
}

export async function fileMatterFolder(
  client: LegalworkServerClient, cache: QueryClient, matter: ProjectMatter, preview: ReturnType<typeof useProjectFiling>,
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

/** Provider creation is deferred even for extra project-only folders. Never adopt a folder that appeared meanwhile. */
export async function makeProjectFolder(
  client: LegalworkServerClient, cache: QueryClient, proposal: PlannedProjectFolder, created: Set<PlannedProjectFolder>,
) {
  const { destination: { storageId, path }, workspaceId, name } = proposal;
  const parent = path.split("/").slice(0, -1).join("/");
  if (!created.has(proposal)) {
    if (await folderMatch(client, workspaceId, storageId, parent, name)) throw new Error(t("filing.path_changed"));
    await client.createStorageFolder(workspaceId, storageId, path);
    created.add(proposal);
    void cache.invalidateQueries({ queryKey: ["storage-children", workspaceId, storageId, parent] });
  }
  const folder = await folderMatch(client, workspaceId, storageId, parent, name);
  if (folder?.kind !== "folder" || folder.limited) throw new Error(t("filing.refresh_created"));
  return proposal.resolve(folder);
}
