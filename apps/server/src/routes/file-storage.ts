import { folderFieldRequest } from "@legalwork/types/file-storage";
import { folderDirectory, pendingFolderDirectory, RecordFolders, tagPage } from "../file-storage/record-folders.js";
import { beginFileAction } from "../time-capture/routes.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { eigenweltConnectionPlatformUrl } from "../eigenwelt-endpoints.js";
import { resolveWorkspaceFile } from "../project-storage-paths.js";
import { workspaceFileRoot } from "../project-storage.js";
import { hasConnectorRuntimeCapability, hasConnectorHostAuthorization } from "../connectors/capability.js";
import { ConnectorStorageAccounts, isConnectorStorageId } from "../file-storage/connector-accounts.js";
import { isCloudStorage } from "../file-storage/cloud-drives.js";
import { bindDriveConnection, driveFolderHere, drivePlace, driveService } from "../file-storage/drive-connections.js";
import { nativeFilename } from "../file-storage/native-drive.js";
import { registerProjectFolderRoutes } from "./project-folders.js";
import { driveIcon } from "../file-storage/drive-icons.js";
import { LEGALWORK_DRIVE_ID, diskDriveAdapter, diskLocations, driveFolder, driveLocation, folderInside, recordDirectory, recordDriveFolders, writeFolderLink } from "../file-storage/disk-drive.js";
import { legalStorage, type LegalStorage } from "../legal-storage/client.js";
import { legalStorageFiles, type LegalStorageAdapter } from "../legal-storage/adapter.js";
import { registerCloudConnections } from "../file-storage/cloud-connections.js";
import { openLegalStorageFile } from "../project-connections.js";
import { adapterBindings } from "../file-storage/service.js";
import { projectLinkedFolders, readProjectDetails } from "../project-store.js";
import { connectionFingerprint, projectFolderScopes } from "../file-storage/project-folders.js";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { workingCopy, snapshotWorkspaceFile, keepWorkspaceCopy } from "../file-storage/working-copy.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FolderLink, RecordFolder, StorageTransferEvent, StorageTransferProgress } from "@legalwork/types/file-storage";
import {
  storageInputSchema,
  storageSearchSchema,
  storageFilenameSearchSchema,
  storageTransferSchema,
  STORAGE_MAX_FILE_BYTES,
  folderLinkSchema,
} from "../file-storage/schema.js";
import { searchFilenames } from "../file-storage/filename-search.js";
import { transferDestination, transferEntry } from "../file-storage/transfer.js";
import { recordAudit } from "../audit.js";
import { ApiError } from "../errors.js";
import {
  conflict,
  findEntry,
  providerError,
  renameDestination,
  ensureFileSize,
  hashVersion,
  receiveFile,
  storagePath,
  unsupportedSearch,
  type StorageAdapter,
} from "../file-storage/common.js";
import { withStorage } from "../file-storage/service.js";
import { StorageOAuth } from "../file-storage/oauth/session.js";
import { oauthVaultPath } from "../file-storage/oauth/vault.js";
import { oauthProviders } from "../file-storage/oauth/providers.js";
import { TeamStorage, isTeamStorage, teamStorageId } from "../file-storage/team.js";
import { mergeStorageSecrets, publicConnection, StorageStore, type StoredStorage } from "../file-storage/store.js";
import type { ApprovalRequest, ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { addRoute, type RequestContext, type Route } from "./registry.js";
import { appliedOrgPolicy, requireOrgPolicyAllows } from "../org-policy.js";
import type { DocumentPreparation } from "../document-preparation/service.js";
import { storageDocumentText } from "../file-storage/document-text.js";

type Options = {
  preparation: DocumentPreparation;
  onProjectFoldersChanged?: (workspaceId: string) => Promise<void>;
  projectRole?: (workspaceId: string) => Promise<"owner" | "member" | null>;
  onProjectRenamed?: (workspaceId: string, name: string) => Promise<void>;
  routes: Route[];
  config: ServerConfig;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  ensureWritable: (config: ServerConfig) => void;
  requireApproval: (ctx: RequestContext, input: Omit<ApprovalRequest, "id" | "createdAt" | "actor">) => Promise<void>;
  requireClientScope: (ctx: RequestContext, required: TokenScope) => void;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
};

const writeSchema = z.object({
  path: z.string(),
  dataBase64: z.string(),
  contentType: z
    .string()
    .max(200)
    .regex(/^[\x20-\x7e]*$/)
    .default("application/octet-stream"),
  version: z.string().min(1).max(1000).optional(),
});

/** A Legal storage folder's id by its path on the Files page. */
async function legalStorageFolder(adapter: LegalStorageAdapter, path: string): Promise<string> {
  const { id } = await adapter.folderAt(storagePath(path));
  if (!id) throw new ApiError(400, "legal_storage_folder_required", "Choose a folder in LegalStorage.");
  return id;
}

export function registerStorageRoutes({
  preparation,
  onProjectFoldersChanged, onProjectRenamed, projectRole,
  routes,
  config,
  jsonResponse,
  readJsonBodyLimited,
  ensureWritable,
  requireApproval,
  requireClientScope,
  resolveWorkspace,
}: Options) {
  const store = new StorageStore(config);
  const team = new TeamStorage(config);
  const accounts = new ConnectorStorageAccounts(config, team);
  const oauth = new StorageOAuth(oauthVaultPath(config), async () => eigenweltConnectionPlatformUrl(await readEigenweltConnection(config)));
  // File-server protocols lack conditional writes. Serialize this server's
  // mutations per connection so folder renames cannot interleave with descendant saves.
  const pendingWrites = new Map<string, Promise<unknown>>();
  const serializeWrite = async <T>(key: string, write: () => Promise<T>): Promise<T> => {
    const pending = (pendingWrites.get(key) ?? Promise.resolve()).catch(() => undefined).then(write);
    pendingWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (pendingWrites.get(key) === pending) pendingWrites.delete(key);
    }
  };
  const base = "/workspace/:id/storage";
  // The member's own connections in every project, unless the firm allows none (they are kept, not shown).
  const personal = async (workspaceId: string) =>
    (await appliedOrgPolicy(config, "storage.allowPersonal"))?.value === false ? [] : [...await store.list(), ...await accounts.list(workspaceId)];
  const workspace = async (ctx: RequestContext) => (await resolveWorkspace(config, ctx.params.id)).id;
  const canWrite = (ctx: RequestContext) =>
    !config.readOnly &&
    (ctx.actor?.type === "host" || ctx.actor?.scope === "owner" || ctx.actor?.scope === "collaborator");
  // Cloud accounts sign in, drive connections find their folder on this computer.
  const bind = async <T extends StoredStorage>(item: T) => bindDriveConnection(config, await accounts.bind(item));
  const lookup = async (workspaceId: string, id: string) => {
    const shared = isTeamStorage(id) ? await team.list(workspaceId) : null;
    if (shared?.status.error) throw new ApiError(503, "storage_team_unavailable", shared.status.error);
    const item = shared
      ? shared.connections.find((item) => item.id === id)
      : (await personal(workspaceId)).find((item) => item.id === id);
    if (!item)
      throw new ApiError(404, "storage_not_found", "This team connection is unavailable. Refresh Memory Drive.");
    return bind(item);
  };
  const personalOwner = (ctx: RequestContext) => ctx.actor?.type === "host" || ctx.actor?.scope === "owner" || (ctx.actor?.scope === "collaborator" && (hasConnectorRuntimeCapability(config, ctx.request) || hasConnectorHostAuthorization(config, ctx.request)));
  const personalAccess = (ctx: RequestContext, item: { config: import("@legalwork/types/file-storage").StorageConfig; team?: StoredStorage["team"] }) => {
    if (isCloudStorage(item.config) && !personalOwner(ctx)) throw new ApiError(403, "storage_personal_account", "Only the server owner or their managed agent can use personal cloud accounts.");
  };
  const projectFolders = registerProjectFolderRoutes({ routes, config, storagePath: store.path, oauth, lookup, resolveWorkspace, jsonResponse, readJsonBodyLimited, ensureWritable, requireClientScope, personalAccess, onChanged: onProjectFoldersChanged, onRenamed: onProjectRenamed, projectRole });
  // A project's connected storage folder is reached through the connection wherever this computer has it set up (file-storage/cloud-connections.ts).
  registerCloudConnections(config, async (connectionId) => {
    const candidates = config.workspaces.filter((entry) => entry.workspaceType === "local");
    for (const candidate of candidates) {
      const item = await lookup(candidate.id, connectionId).catch(() => null);
      if (!item) continue;
      if (!item.enabled || item.team?.installed === false) throw new ApiError(409, "storage_disconnected", "Enable or install this connection in File storage settings.");
      if (!isCloudStorage(item.config)) oauth.bind(item.workspaceId, item.id, item);
      return item;
    }
    // A Google Drive or Microsoft folder of another account than the one connected here, a colleague's: only that account opens it.
    const service = isConnectorStorageId(connectionId) ? connectionId.split(":")[1] : undefined;
    for (const candidate of service ? candidates : []) {
      if ((await personal(candidate.id).catch(() => [])).some((item) => item.id.startsWith(`connector:${service}:`)))
        throw new ApiError(404, "storage_other_account", "This folder is in another account than the one connected on this computer.");
    }
    throw new ApiError(404, "storage_not_found", "This connection is not set up on this computer. Connect it in File storage settings.");
  });
  // Legal storage and the drives on this computer are no connections of their own: an adapter bound to a stand-in.
  const bound = (workspaceId: string, id: string, adapter: StorageAdapter): StoredStorage => {
    const connection: StoredStorage = { id, workspaceId, name: id, updatedAt: 0, readOnly: false, enabled: true, secrets: {},
      config: { kind: "webdav", endpoint: "https://drive.invalid", username: "" } };
    adapterBindings.set(connection, async () => adapter);
    return connection;
  };
  const legalStorageHere = async () => {
    const firm = await legalStorageFiles(config);
    if (!firm) throw new ApiError(404, "legal_storage_unavailable", "LegalStorage is not available. Sign in to your firm, then try again.");
    return firm;
  };
  const isDrive = (id: string) => id.startsWith("disk:");
  const selected = async (ctx: RequestContext, writing = false, storageId = ctx.params.storageId) => {
    // Agents use the drives added as connections in File storage, not every drive this computer has.
    if (isDrive(storageId) && ctx.agentAccess)
      throw new ApiError(404, "storage_not_found", "This drive is not connected for agents. Add it in Settings › Integrations › Files & storage.");
    if (storageId === LEGALWORK_DRIVE_ID || isDrive(storageId)) {
      if (writing) {
        requireClientScope(ctx, "collaborator");
        ensureWritable(config);
      }
      const workspaceId = await workspace(ctx);
      if (storageId === LEGALWORK_DRIVE_ID) return bound(workspaceId, storageId, (await legalStorageHere()).adapter);
      const drive = await driveLocation(storageId);
      if (!drive) throw new ApiError(404, "storage_not_found", "This drive is not available on this computer. Connect it and try again.");
      return bound(workspaceId, storageId, diskDriveAdapter(config, drive.root, drive.service));
    }
    if (storageId.startsWith("project:")) {
      if (writing) throw new ApiError(403, "storage_read_only", "Linked project folders are read-only references.");
      const item = await projectFolders.selected(await workspace(ctx), storageId);
      personalAccess(ctx, item);
      return item;
    }
    const item = await lookup(await workspace(ctx), storageId);
    personalAccess(ctx, item);
    if (item.team?.installed === false)
      throw new ApiError(409, "storage_not_installed", "Add this connection from the Team tab in File storage first.");
    if (!item.enabled)
      throw new ApiError(409, "storage_disabled", "Enable this storage connection in Integrations first.");
    if (writing) {
      requireClientScope(ctx, "collaborator");
      ensureWritable(config);
      if (item.readOnly)
        throw new ApiError(
          403,
          "storage_read_only",
          "This storage is read-only. Change its access in Integrations to write files.",
        );
    }
    if (!isCloudStorage(item.config)) oauth.bind(item.workspaceId, item.id, item);
    return item;
  };
  const parsedInput = async (ctx: RequestContext, id?: string) => {
    const parsed = storageInputSchema.safeParse(await readJsonBodyLimited(ctx.request, 128 * 1024));
    if (!parsed.success)
      throw new ApiError(
        400,
        "invalid_storage_configuration",
        parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      );
    const previous = id ? await lookup(await workspace(ctx), id) : undefined;
    let input = mergeStorageSecrets(parsed.data, previous);
    if (input.secrets.nangoConnectionId !== undefined || input.secrets.nangoOwnerId !== undefined)
      throw new ApiError(400, "invalid_storage_configuration", "Managed account credentials cannot be saved in local storage settings.");
    if (input.config.kind === "drive") input = { ...input, config: { ...input.config, place: await drivePlace(input.config.place) } };
    if (isCloudStorage(input.config) && !previous?.team) {
      if (input.config.provider === "sharepoint-files" && !input.config.driveId) throw new ApiError(400, "storage_drive_required", "Choose a SharePoint document library for this view.");
      if (!input.config.accountId) throw new ApiError(400, "storage_account_required", "Choose the connected account for this folder view.");
      await accounts.validate(input);
      input = await accounts.bind(input);
    }
    if (previous && !isCloudStorage(input.config)) oauth.bind(previous.workspaceId, previous.id, input);
    return input;
  };
  addRoute(routes, "GET", "/storage/project-sources", "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    const sources: { sourceWorkspaceId: string; connectionId: string; name: string; provider?: string }[] = [];
    const seen = new Set<string>();
    let error: string | undefined;
    const available = await Promise.all(config.workspaces.filter((item) => item.workspaceType === "local").map(async (workspace) => ({
      workspace, shared: await team.list(workspace.id), personal: await personal(workspace.id),
    })));
    for (const { workspace, shared, personal } of available) {
      if (shared.status.error) error = shared.status.error;
      for (const item of [...personal, ...shared.connections]) {
        // A drive connection's folders are chosen as folders on this computer, from its drive.
        if (!item.enabled || item.team?.installed === false || seen.has(item.id) || item.config.kind === "drive" || (isCloudStorage(item.config) && item.config.provider === "sharepoint-files" && !item.config.driveId)) continue;
        if (item.config.kind === "oauth" && !isCloudStorage(item.config) && !(await oauth.status(oauth.key(item.workspaceId, item.id, item))).connected) continue;
        seen.add(item.id);
        // Its provider, for its logo.
        sources.push({ sourceWorkspaceId: workspace.id, connectionId: item.id, name: item.name, ...(item.config.kind === "oauth" ? { provider: item.config.provider } : {}) });
      }
    }
    return jsonResponse({ sources, ...(error ? { error } : {}) });
  });
  addRoute(routes, "GET", `${base}/oauth/providers`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    return jsonResponse({ providers: oauthProviders.filter((p) => p.clientId).map(({ id, name, rootHint }) => ({ id, name, rootHint })) });
  });
  addRoute(routes, "GET", `${base}/:storageId/oauth`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    const item = await lookup(await workspace(ctx), ctx.params.storageId);
    if (isCloudStorage(item.config)) return jsonResponse({ connected: true, pending: false });
    return jsonResponse(await oauth.status(oauth.key(item.workspaceId, item.id, item)));
  });
  addRoute(routes, "POST", `${base}/:storageId/oauth`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    ensureWritable(config);
    const item = await selected(ctx);
    const id = await workspace(ctx);
    if (isCloudStorage(item.config)) throw new ApiError(409, "storage_account_reused", "Manage this account in File Storage settings. Folder views reuse its existing sign-in.");
    const key = oauth.key(item.workspaceId, item.id, item);
    return jsonResponse(await oauth.start(key, item, async () => {
      try {
        const current = await lookup(id, item.id);
        return current.enabled && current.team?.installed !== false && oauth.key(current.workspaceId, current.id, current) === key;
      } catch { return false; }
    }));
  });
  addRoute(routes, "DELETE", `${base}/:storageId/oauth`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    ensureWritable(config);
    const item = await lookup(await workspace(ctx), ctx.params.storageId);
    if (isCloudStorage(item.config)) throw new ApiError(409, "storage_account_reused", "Disconnect the account in File Storage settings. Removing a folder view preserves its sign-in.");
    await oauth.disconnect(oauth.key(item.workspaceId, item.id, item));
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "GET", base, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    const workspaceId = await workspace(ctx);
    const shared = await team.list(workspaceId);
    return jsonResponse({
      connections: [...(await personal(workspaceId)), ...shared.connections].map(publicConnection),
      team: shared.status,
    });
  });
  // The folders that name a client or matter, for a new project of it: in Legal storage (the firm's records only), and on drives here
  // as this computer linked or listed them. A firm that cannot be reached or does not know the question answers none.
  const legalStorageFoldersOf = async (record: FolderLink): Promise<RecordFolder[]> => {
    if (record.directoryId.startsWith("local:") || (await recordDirectory(config))?.directoryId !== record.directoryId) return [];
    const firm = await legalStorageFiles(config).catch(() => null);
    const found = await firm?.storage.recordFolders?.({ kind: record.objectId === "matters" ? "matter" : "client", id: record.recordId }).catch(() => null);
    if (!firm || !found) return [];
    return Promise.all(found.folders.map(async ({ folder, path: crumbs }): Promise<RecordFolder> => {
      const path = await firm.adapter.pathOf(crumbs);
      const records = await firm.adapter.list(path).then((page) => page.folder?.records, () => undefined);
      return { kind: "legal-storage", folderId: folder.id, name: folder.name, path, ...(folder.permission === "viewer" ? { readOnly: true } : {}), ...(records ? { records } : {}) };
    }));
  };
  const filing = async (ctx: RequestContext, directoryId: string, localCopy = false) => {
    if (ctx.agentAccess || !personalOwner(ctx)) throw new ApiError(403, "folder_owner", "Open folder fields in LegalWork.");
    const {dir} = await folderDirectory(config,directoryId);
    return new RecordFolders(config,localCopy ? pendingFolderDirectory(dir) : dir,(id,write) => selected(ctx,write,id),legalStorageHere);
  };
  addRoute(routes, "POST", `${base}/folder-fields`, "client", async ctx => {
    await workspace(ctx);
    const parsed = folderFieldRequest.safeParse(await readJsonBodyLimited(ctx.request,16*1024));
    if (!parsed.success) throw new ApiError(400,"folder_field","Choose a record and a folder.");
    const input = parsed.data;
    const run = async () => {
      const service = await filing(ctx,input.directoryId,input.localCopy);
      const data = await service.execute(input);
      if (input.action === "preview" && input.draftMatter) return data;
      const parent = service.dir.parent(input.recordId);
      const result = {...data, canShare:service.dir.canShare(parent)};
      if (input.action === "preview") return result;
      const {objectId} = parent;
      if ((input.fieldId && input.fieldId!=="folders") || (objectId!=="matters" && objectId!=="clients")) return result;
      // Legacy pointers are live at the provider. Keep them there until someone explicitly unlinks them.
      const source:FolderLink = {directoryId:input.localCopy ? "local:" + service.dir.device : input.directoryId,recordId:input.recordId,objectId};
      const paths = await recordDriveFolders(config,source).catch(()=>[]);
      const legacy = [...await legalStorageFoldersOf(source),...paths.map((path):RecordFolder=>({kind:"local",path,name:basename(path)}))]
        .filter(folder=>!result.entries.some(({folder:current})=>folder.kind==="legal-storage" && current?.kind==="legal-storage"
          ? folder.folderId===current.folderId : folder.kind==="local" && current?.kind==="local" && folder.path===current.path));
      service.dir.parent(input.recordId);
      return legacy.length ? {...result,legacy} : result;
    };
    if (input.action === "list" || input.action === "preview") return jsonResponse(await run());
    requireClientScope(ctx,"collaborator");
    ensureWritable(config);
    return jsonResponse(await serializeWrite("record-folders:"+input.directoryId,run));
  });
  addRoute(routes, "GET", `${base}/record-folders`, "client", async (ctx) => {
    await workspace(ctx);
    const record = folderLinkSchema.safeParse(Object.fromEntries(ctx.url.searchParams));
    if (!record.success) throw new ApiError(400, "invalid_record", "Choose a client or matter.");
    // Agents reach only the drives added as connections: no folders found on this computer's drives.
    const here = ctx.agentAccess ? [] : await recordDriveFolders(config, record.data).catch(() => []);
    const folders: RecordFolder[] = [...await legalStorageFoldersOf(record.data), ...here.map((path): RecordFolder => ({ kind: "local", path, name: basename(path) }))];
    if (personalOwner(ctx) && !ctx.agentAccess) {
      const current = await filing(ctx,record.data.directoryId).then(service=>service.list(record.data.recordId)).catch(()=>[]);
      const known = current.flatMap(item=>item.folder ? [item.folder] : []);
      const key = (item: RecordFolder) => item.kind === "legal-storage" ? item.folderId : item.kind === "cloud" ? item.connectionId+":"+item.path : item.path;
      const seen = new Set(known.map(key));
      return jsonResponse({folders:[...known,...folders.filter(item=>!seen.has(key(item)))]});
    }
    return jsonResponse({ folders });
  });
  addRoute(routes, "GET", `${base}/roots`, "client", async (ctx) => {
    const workspaceId = await workspace(ctx);
    const shared = await team.list(workspaceId);
    const owner = personalOwner(ctx);
    const candidates = [...(await personal(workspaceId)), ...shared.connections]
      .filter((item) => item.enabled && item.team?.installed !== false && (owner || !isCloudStorage(item.config)) && !(isCloudStorage(item.config) && item.config.provider === "sharepoint-files" && !item.config.driveId));
    const connections = await Promise.all(candidates.map(item => bind(item)));
    const driveFolders = new Map(await Promise.all(connections.flatMap((item) => item.config.kind === "drive"
      ? [driveFolderHere(item.config.place).then((path) => [item.id, path] as const)] : [])));
    const details = await readProjectDetails((await resolveWorkspace(config, workspaceId)).path);
    // Unreachable now, Legal storage still shows: its listing says why.
    const firm = await legalStorage(config).catch(() => undefined);
    const linkedRoots = projectLinkedFolders(details).filter((folder) => owner || isTeamStorage(folder.connectionId) || !(isConnectorStorageId(folder.connectionId) || (folder.folder.namespace && /^(google-drive|onedrive|onedrive-personal|sharepoint-files):/.test(folder.folder.namespace)))).map((folder) => {
      const source = connections.find((item) => item.id === folder.connectionId && item.team?.orgId === folder.organizationId && connectionFingerprint(item) === folder.connectionFingerprint);
      return {
        id: `project:${folder.id}`, name: folder.folder.name, kind: "linked", writable: false,
        ...(source ? { sourceConnectionId: source.id } : {}),
      };
    });
    return jsonResponse({
      ...(shared.status.error ? { teamError: shared.status.error } : {}),
      ...(shared.unavailable ? { unavailableRoots: shared.unavailable.filter(item => owner || !item.ownerOnly).map(item => item.root) } : {}),
      roots: [
        ...(firm === null ? [] : [{ id: LEGALWORK_DRIVE_ID, name: "LegalStorage", kind: "firm", writable: canWrite(ctx) }]),
        // Agents see only the drives added as connections; people see every drive here, once.
        ...await Promise.all((ctx.agentAccess ? [] : await diskLocations()).filter((item) => ![...driveFolders.values()].includes(item.root)).map(async (item) => {
          // As Finder shows it: the sync app's icon (none for a network drive).
          const icon = item.service === "Network drive" ? null : await driveIcon(item.service);
          return { id: item.id, name: item.name, kind: "disk", service: item.service, writable: canWrite(ctx), localPath: item.root, ...(icon ? { icon: icon.src, appIcon: icon.app } : {}) };
        })),
        ...linkedRoots, ...await Promise.all(connections
        .map(async (item) => {
          const service = item.config.kind === "drive" ? driveService(item.config.place) : undefined;
          const icon = service && service !== "Network drive" ? await driveIcon(service) : null;
          return {
            id: item.id,
            name: item.name,
            revision: item.team ? `${item.team.orgId}:${item.team.version}` : String(item.updatedAt),
            kind: item.config.kind,
            ...(item.config.kind === "oauth" ? { provider: item.config.provider } : {}),
            // A drive connection shows as the drive it is, where this computer has it.
            ...(service ? { service, ...(driveFolders.get(item.id) ? { localPath: driveFolders.get(item.id) } : {}), ...(icon ? { icon: icon.src, appIcon: icon.app } : {}) } : {}),
            writable: !item.readOnly && canWrite(ctx),
          };
        }))],
    });
  });
  for (const method of ["POST", "PUT"]) {
    addRoute(routes, method, method === "POST" ? base : `${base}/:storageId`, "host", async (ctx) => {
      requireClientScope(ctx, "owner");
      ensureWritable(config);
      if (!isTeamStorage(ctx.params.storageId ?? "")) await requireOrgPolicyAllows(config, "storage.allowPersonal");
      if (isConnectorStorageId(ctx.params.storageId ?? "")) throw new ApiError(409, "storage_account_reused", "Manage the account in File Storage settings, or add a separate folder view.");
      const input = await parsedInput(ctx, ctx.params.storageId);
      if (ctx.params.storageId) {
        const previous = await lookup(await workspace(ctx), ctx.params.storageId);
        if (JSON.stringify(previous.config) !== JSON.stringify(input.config) || previous.readOnly !== input.readOnly || !input.enabled)
          await oauth.disconnect(oauth.key(previous.workspaceId, previous.id, previous));
      }
      if (method === "PUT" && isTeamStorage(ctx.params.storageId)) {
        const version = z.coerce.number().int().positive().safeParse(ctx.url.searchParams.get("version"));
        if (!version.success)
          throw new ApiError(400, "storage_version_required", "Refresh and reopen this team connection before saving.");
        const workspaceId = await workspace(ctx);
        await team.request(workspaceId, "PUT", `/${teamStorageId(ctx.params.storageId)}`, {
          input,
          version: version.data,
        });
        team.invalidate(workspaceId);
        const connection = (await team.list(workspaceId, true)).connections.find(
          (item) => item.id === ctx.params.storageId,
        );
        if (!connection)
          throw new ApiError(503, "storage_team_unavailable", "Saved for your firm. Refresh to sync this connection.");
        return jsonResponse({ connection: publicConnection(connection) });
      }
      // Test on demand; saving an unavailable connection is useful for offline networks.
      // Credentials are never tested by writing a probe into a customer's storage.
      const connection = await store.save(await workspace(ctx), input, ctx.params.storageId);
      return jsonResponse({ connection }, method === "POST" ? 201 : 200);
    });
  }
  addRoute(routes, "POST", `${base}/team`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    ensureWritable(config);
    const workspaceId = await workspace(ctx);
    const raw = await readJsonBodyLimited(ctx.request, 128 * 1024);
    const localId = typeof raw.localId === "string" ? raw.localId : undefined;
    const input = localId ? await lookup(workspaceId, localId) : storageInputSchema.safeParse(raw);
    if ("success" in input && !input.success)
      throw new ApiError(400, "invalid_storage_configuration", "Check the connection fields.");
    const parsed = storageInputSchema.safeParse({
      ...("success" in input ? input.data : input),
      ...(localId && raw.teamInstallation !== undefined ? { teamInstallation: raw.teamInstallation } : {}),
    });
    if (!parsed.success) throw new ApiError(400, "invalid_storage_configuration", "Check the connection fields.");
    const value = parsed.data;
    if (value.config.kind === "drive") {
      value.config.place = await drivePlace(value.config.place);
      if (value.config.place.kind === "local")
        throw new ApiError(400, "storage_drive_not_shared", "This folder is only on this computer. Share a folder on a network drive or in a sync app.");
    }
    if (isCloudStorage(value.config)) {
      // Each member signs in with their own account; one account is never shared with the firm.
      if (value.config.sharingMode === "team")
        throw new ApiError(400, "storage_shared_account_unsupported", "Members sign in with their own account. A shared team account is not supported.");
      delete value.config.accountId;
      value.config.sharingMode = "member";
    }
    const saved = await team.request(workspaceId, "POST", "", value);
    team.invalidate(workspaceId);
    if (localId && value.teamInstallation === "optional") {
      const result = z.object({ connection: z.object({ id: z.string().uuid() }) }).safeParse(saved);
      if (!result.success)
        throw new ApiError(
          502,
          "storage_team_unavailable",
          "Shared with your firm. Refresh to add the team connection.",
        );
      await team.setInstalled(workspaceId, `team:${result.data.connection.id}`, true);
    }
    // Promotion is explicit and the platform save has succeeded. Remove only
    // this local copy so it does not appear twice in the administrator's app.
    if (localId && !isConnectorStorageId(localId)) await store.remove(localId);
    team.invalidate(workspaceId);
    return jsonResponse({ ok: true }, 201);
  });
  addRoute(routes, "POST", `${base}/test`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    const id = ctx.url.searchParams.get("connectionId") ?? undefined;
    const input = bindDriveConnection(config, await parsedInput(ctx, id));
    if (isCloudStorage(input.config)) await accounts.bind(input);
    await withStorage(input, (adapter) => adapter.list(""));
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "POST", `${base}/:storageId/installation`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    ensureWritable(config);
    const input = z.object({ installed: z.boolean() }).safeParse(await readJsonBodyLimited(ctx.request, 1024));
    if (!input.success)
      throw new ApiError(400, "invalid_storage_installation", "Choose whether to add this connection.");
    await team.setInstalled(await workspace(ctx), ctx.params.storageId, input.data.installed);
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "DELETE", `${base}/:storageId`, "host", async (ctx) => {
    requireClientScope(ctx, "owner");
    ensureWritable(config);
    const workspaceId = await workspace(ctx);
    if (isConnectorStorageId(ctx.params.storageId)) throw new ApiError(409, "storage_account_reused", "Disconnect this account in File Storage settings.");
    if (isTeamStorage(ctx.params.storageId)) {
      const version = z.coerce.number().int().positive().safeParse(ctx.url.searchParams.get("version"));
      if (!version.success)
        throw new ApiError(400, "storage_version_required", "Refresh this team connection before removing it.");
      await team.request(workspaceId, "DELETE", `/${teamStorageId(ctx.params.storageId)}`, { version: version.data });
      team.invalidate(workspaceId);
    } else {
      const item = await store.get(ctx.params.storageId);
      await oauth.disconnect(oauth.key(item.workspaceId, item.id, item));
      await store.remove(ctx.params.storageId);
    }
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "GET", `${base}/:storageId/capabilities`, "client", async (ctx) => {
    const connection = await selected(ctx);
    const writable = !projectFolderScopes.has(connection) && !connection.readOnly && canWrite(ctx);
    return jsonResponse(await withStorage(connection, async (adapter) => ({
      read: true, write: writable, createFolder: writable,
      rename: writable && Boolean(adapter.rename), deleteFile: writable && Boolean(adapter.deleteFile),
      deleteFolder: writable && Boolean(adapter.deleteFolder),
      search: await adapter.searchCapabilities?.() ?? { modes: [], pagination: false },
    })));
  });
  addRoute(routes, "GET", `${base}/:storageId/search`, "client", async (ctx) => {
    const connection = await selected(ctx);
    const parsed = storageSearchSchema.safeParse(Object.fromEntries(ctx.url.searchParams));
    if (!parsed.success)
      throw new ApiError(
        400,
        "invalid_storage_search",
        "Provide a supported search mode, query, and relative folder path.",
      );
    storagePath(parsed.data.path);
    return jsonResponse(
      await withStorage(connection, (adapter) => (adapter.search ? adapter.search(parsed.data) : unsupportedSearch())),
    );
  });
  // A folder names a Back Office client or matter: in Legal storage at the firm, on a drive here in the folder.
  addRoute(routes, "PUT", `${base}/:storageId/folder-link`, "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    const firm = ctx.params.storageId === LEGALWORK_DRIVE_ID;
    const connection = firm || isDrive(ctx.params.storageId) ? null : await lookup(await workspace(ctx), ctx.params.storageId).catch(() => null);
    if (!firm && !isDrive(ctx.params.storageId) && connection?.config.kind !== "drive") throw new ApiError(400, "folder_link_unsupported", "Only folders in LegalStorage or on a drive on this computer can name a client or matter.");
    if (connection?.readOnly) throw new ApiError(403, "storage_read_only", "This connection is read-only.");
    const body = z.object({ path: z.string().max(4096), record: folderLinkSchema.nullable() }).safeParse(await readJsonBodyLimited(ctx.request, 16 * 1024));
    if (!body.success) throw new ApiError(400, "invalid_folder_link", "Choose a client or matter for the folder.");
    await workspace(ctx);
    const { path, record } = body.data;
    if (firm) {
      const { storage, adapter } = await legalStorageHere();
      await storage.patchFolder(await legalStorageFolder(adapter, path), { record: record ? { kind: record.objectId === "matters" ? "matter" : "client", id: record.recordId } : null });
    } else if (connection?.config.kind === "drive") await writeFolderLink(config, await folderInside(await driveFolderHere(connection.config.place), storagePath(path), driveService(connection.config.place)), record);
    else await writeFolderLink(config, await driveFolder(ctx.params.storageId, storagePath(path)), record);
    return jsonResponse({ ok: true });
  });
  // Who has access to a folder of Legal storage, with which role, and what the folders above pass down.
  const sharedFolder = async (ctx: RequestContext, path: string) => {
    if (ctx.params.storageId !== LEGALWORK_DRIVE_ID) throw new ApiError(400, "folder_sharing_unsupported", "Only folders in LegalStorage are shared from here.");
    await workspace(ctx);
    const { storage, adapter } = await legalStorageHere();
    return { storage, id: await legalStorageFolder(adapter, path) };
  };
  const sharingOf = async (storage: LegalStorage, id: string) => {
    const { folder, inherited } = await storage.folder(id);
    return { state: "ready", folder, inherited };
  };
  addRoute(routes, "GET", `${base}/:storageId/folder-sharing`, "client", async (ctx) => {
    const { storage, id } = await sharedFolder(ctx, ctx.url.searchParams.get("path") ?? "");
    return jsonResponse(await sharingOf(storage, id));
  });
  addRoute(routes, "PUT", `${base}/:storageId/folder-sharing`, "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    const role = z.enum(["viewer", "editor", "manager"]);
    const body = z.object({
      path: z.string().max(4096), access: z.enum(["org", "members"]), orgRole: role,
      members: z.array(z.object({ userId: z.string().min(1).max(255), role })).max(500),
    }).safeParse(await readJsonBodyLimited(ctx.request, 64 * 1024));
    if (!body.success) throw new ApiError(400, "invalid_folder_sharing", "Choose who has access to the folder.");
    const { path, ...input } = body.data;
    const { storage, id } = await sharedFolder(ctx, path);
    // Shared away from oneself: nothing more of it to show.
    return jsonResponse(await storage.share(id, input) ? await sharingOf(storage, id) : { state: "not_synced" });
  });
  // Legal storage's versions of a file, and its trash.
  const legalStorageBase = `${base}/${LEGALWORK_DRIVE_ID}`;
  const versionInput = async (ctx: RequestContext) => {
    const body = z.object({ path: z.string().max(4096), revision: z.number().int().positive() }).safeParse(await readJsonBodyLimited(ctx.request, 16 * 1024));
    if (!body.success) throw new ApiError(400, "invalid_storage_version", "Choose a file and one of its versions.");
    const { storage, adapter } = await legalStorageHere();
    return { storage, revision: body.data.revision, file: (await adapter.fileAt(storagePath(body.data.path, false))).file };
  };
  addRoute(routes, "GET", `${legalStorageBase}/versions`, "client", async (ctx) => {
    await workspace(ctx);
    const { storage, adapter } = await legalStorageHere();
    const { file } = await adapter.fileAt(storagePath(ctx.url.searchParams.get("path") ?? "", false));
    return jsonResponse({ fileId: file.id, revisions: (await storage.file(file.id)).revisions });
  });
  addRoute(routes, "POST", `${legalStorageBase}/versions/restore`, "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    await workspace(ctx);
    const { storage, file, revision } = await versionInput(ctx);
    return jsonResponse({ revision: await storage.restoreRevision(file.id, revision) });
  });
  // A file to open in its own app: from its folder synced here, so saving it there makes a new version.
  addRoute(routes, "POST", `${legalStorageBase}/open-local`, "client", async (ctx) => {
    await workspace(ctx);
    const body = z.object({ path: z.string().max(4096) }).safeParse(await readJsonBodyLimited(ctx.request, 16 * 1024));
    if (!body.success) throw new ApiError(400, "invalid_storage_path", "Choose a file to open.");
    const { adapter } = await legalStorageHere();
    const { file } = await adapter.fileAt(storagePath(body.data.path, false));
    return jsonResponse(await openLegalStorageFile(config, file));
  });
  // An earlier version, as a read-only copy for the app to open.
  addRoute(routes, "POST", `${legalStorageBase}/versions/open`, "client", async (ctx) => {
    const current = await resolveWorkspace(config, ctx.params.id);
    const { storage, file, revision } = await versionInput(ctx);
    const extension = extname(file.name);
    const copy = await workingCopy(current.path, `${file.name.slice(0, file.name.length - extension.length)} (version ${revision})${extension}`);
    try {
      await storage.download(file.id, copy.path, revision);
      await chmod(copy.path, 0o444);
    } catch (error) {
      await copy.remove();
      throw error;
    }
    return jsonResponse({ localPath: copy.path });
  });
  // Who did what in a folder and everything in it, newest first (its managers): each item by its path there now.
  addRoute(routes, "GET", `${legalStorageBase}/activity`, "client", async (ctx) => {
    await workspace(ctx);
    const { storage, adapter } = await legalStorageHere();
    const place = await adapter.folderAt(storagePath(ctx.url.searchParams.get("path") ?? "", false));
    const folder = place.listing.folder;
    const refused = () => new ApiError(403, "legal_storage_activity_managers", "Only someone who manages this folder can see its activity.");
    if (!place.id || !folder || folder.permission !== "manager") throw refused();
    if (!storage.audit) throw new ApiError(404, "legal_storage_activity_unavailable", "This firm's LegalStorage keeps no activity yet.");
    const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
    const [page, tree] = await Promise.all([
      storage.audit(place.id, cursor).catch((error: unknown) => { throw error instanceof ApiError && error.status === 403 ? refused() : error; }),
      storage.tree(place.id),
    ]);
    const paths = new Map([[place.id, folder.name], ...tree.folders.map((item): [string, string] => [item.id, item.path]), ...tree.files.map((item): [string, string] => [item.id, item.path])]);
    return jsonResponse({ entries: page.entries.map((entry) => ({ ...entry, item: paths.get(entry.fileId ?? entry.folderId ?? "") ?? null })), nextCursor: page.nextCursor });
  });
  addRoute(routes, "GET", `${legalStorageBase}/trash`, "client", async (ctx) => {
    await workspace(ctx);
    return jsonResponse({ items: await (await legalStorageHere()).storage.trash() });
  });
  addRoute(routes, "POST", `${legalStorageBase}/trash/restore`, "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    const body = z.object({ kind: z.enum(["folder", "file"]), id: z.string().min(1).max(200) }).safeParse(await readJsonBodyLimited(ctx.request, 4 * 1024));
    if (!body.success) throw new ApiError(400, "invalid_trash_item", "Choose a file or folder in the trash.");
    await workspace(ctx);
    const { storage } = await legalStorageHere();
    await (body.data.kind === "folder" ? storage.restoreFolder(body.data.id) : storage.restoreFile(body.data.id));
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "GET", `${base}/:storageId/children`, "client", async (ctx) => {
    const connection = await selected(ctx);
    const path = storagePath(ctx.url.searchParams.get("path") ?? "");
    const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
    if (cursor && cursor.length > 16_384) throw new ApiError(400, "invalid_storage_cursor", "Invalid folder page.");
    return jsonResponse(await withStorage(connection, async adapter=>{
      const page = await adapter.list(path,cursor);
      if (!ctx.agentAccess && personalOwner(ctx)) await tagPage(config,connection,page,path,adapter).catch(()=>undefined);
      return page;
    }));
  });
  addRoute(routes, "POST", `${base}/:storageId/filename-search`, "client", async (ctx) => {
    const connection = await selected(ctx);
    const parsed = storageFilenameSearchSchema.safeParse(await readJsonBodyLimited(ctx.request, 128 * 1024));
    if (!parsed.success) throw new ApiError(400, "invalid_storage_search", "Enter a filename or path to search for.");
    storagePath(parsed.data.path);
    return jsonResponse(
      await withStorage(connection, (adapter) =>
        searchFilenames(adapter, parsed.data, `${ctx.params.storageId}:${connection.updatedAt}`, ctx.request.signal),
      ),
    );
  });
  addRoute(routes, "GET", `${base}/:storageId/file`, "client", async (ctx) => {
    const connection = await selected(ctx);
    const path = storagePath(ctx.url.searchParams.get("path") ?? "", false);
    const result = await withStorage(connection, (adapter) => adapter.read(path));
    return jsonResponse({
      dataBase64: result.data.toString("base64"),
      contentType: result.contentType ?? "application/octet-stream",
      version: result.version,
      writable:
        !projectFolderScopes.has(connection) && !connection.readOnly &&
        canWrite(ctx) &&
        result.writable !== false &&
        !result.version.startsWith("sha256:") &&
        !result.version.startsWith("W/"),
    });
  });
  addRoute(routes, "POST", `${base}/:storageId/checkout`, "client", async (ctx) => {
    const connection = await selected(ctx);
    const parsed = z.object({
      path: z.string(),
      readText: z.object({ offset: z.number().int().nonnegative(), maxChars: z.number().int().min(1).max(80_000) }).optional(),
    }).safeParse(await readJsonBodyLimited(ctx.request, 8 * 1024));
    if (!parsed.success) throw new ApiError(400, "invalid_storage_path", "A file path is required.");
    const path = storagePath(parsed.data.path, false);
    const current = await resolveWorkspace(config, ctx.params.id);
    const copy = await workingCopy(current.path, isCloudStorage(connection.config) ? nativeFilename(path) : path);
    try {
      const file = await withStorage(connection, (adapter) => adapter.download(path, copy.path));
      const reading = parsed.data.readText
        ? await storageDocumentText(current.path, copy.relativePath, preparation, parsed.data.readText, ctx.request.signal)
          .then(documentText => ({ documentText }))
          .catch((error: unknown) => ({ readError: {
            code: "storage_document_read_failed",
            message: error instanceof Error ? error.message : "Document text could not be read.",
          } }))
        : {};
      return jsonResponse({
        ...reading,
        localPath: copy.relativePath,
        absolutePath: copy.path,
        version: file.version,
        size: file.size,
        contentType: file.contentType ?? "application/octet-stream",
        updatedAt: (await stat(copy.path)).mtimeMs,
        writable:
          !projectFolderScopes.has(connection) && !connection.readOnly &&
          canWrite(ctx) &&
          file.writable !== false &&
          !file.version.startsWith("sha256:") &&
          !file.version.startsWith("W/"),
        localWritable: canWrite(ctx),
      });
    } catch (error) {
      await copy.remove();
      throw error;
    }
  });
  addRoute(routes, "POST", `${base}/:storageId/local-copy`, "client", async (ctx) => {
    await selected(ctx);
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    const parsed = z
      .object({ localPath: z.string(), targetPath: z.string() })
      .safeParse(await readJsonBodyLimited(ctx.request, 16 * 1024));
    if (!parsed.success) throw new ApiError(400, "invalid_storage_path", "Choose a workspace file and destination.");
    const current = await resolveWorkspace(config, ctx.params.id);
    const destination = storagePath(parsed.data.targetPath, false);
    await requireApproval(ctx, {
      workspaceId: current.id,
      action: "workspace.file.write",
      summary: `Save local copy ${destination}`,
      paths: [join(workspaceFileRoot(current, destination), destination)],
    });
    const location = resolveWorkspaceFile(current, parsed.data.localPath);
    const capture = await beginFileAction(config, ctx, current.id, destination, "workspace", "Copied");
    const saved = await keepWorkspaceCopy(location.root, location.relativePath, destination, workspaceFileRoot(current, destination));
    await capture?.();
    await recordAudit(current.path, {
      id: randomUUID(),
      timestamp: Date.now(),
      workspaceId: current.id,
      actor: ctx.actor!,
      action: "workspace.file.write",
      target: destination,
      summary: `Saved local copy ${destination}`,
    });
    return jsonResponse(saved, 201);
  });
  // Raw uploads and workspace saves share version checks, serialization, and read-back verification.
  for (const endpoint of ["content", "from-workspace"]) {
    for (const method of endpoint === "content" ? ["POST", "PUT"] : ["POST"]) {
      addRoute(routes, method, `${base}/:storageId/${endpoint}`, "client", async (ctx) => {
        const connection = await selected(ctx, true);
        const raw =
          endpoint === "content"
            ? {
                ...Object.fromEntries(ctx.url.searchParams),
                mode: method === "POST" ? "create" : "replace",
                contentType: ctx.request.headers.get("content-type") ?? undefined,
              }
            : await readJsonBodyLimited(ctx.request, 32 * 1024);
        const parsed = z
          .object({
            path: z.string(),
            localPath: z.string().optional(),
            mode: z.enum(["create", "replace"]),
            version: writeSchema.shape.version,
            contentType: writeSchema.shape.contentType,
          })
          .safeParse(raw);
        if (!parsed.success)
          throw new ApiError(400, "invalid_storage_file", "Provide a file path and version when replacing a file.");
        const input = parsed.data;
        const path = storagePath(input.path, false);
        if (input.mode === "replace" && !input.version)
          throw new ApiError(400, "storage_version_required", "Reload this file before saving changes.");
        const current = await resolveWorkspace(config, ctx.params.id);
        const capture = await beginFileAction(config, ctx, current.id, path, connection.id, input.mode === "create" ? "Uploaded" : "Saved");
        const staged = await (async () => {
          if (endpoint === "from-workspace") {
            if (!input.localPath) throw new ApiError(400, "invalid_storage_file", "Choose a workspace file.");
            const location = resolveWorkspaceFile(current, input.localPath);
            return snapshotWorkspaceFile(location.root, location.relativePath);
          }
          const directory = await mkdtemp(join(tmpdir(), "legalwork-upload-"));
          const target = join(directory, "content");
          try {
            const body = ctx.request.body;
            const received = await receiveFile(body ?? Readable.from([]), target);
            return { path: target, ...received, remove: () => rm(directory, { recursive: true, force: true }) };
          } catch (error) {
            await rm(directory, { recursive: true, force: true });
            throw error;
          }
        })();
        try {
          const result = await serializeWrite(connection.id, () =>
            withStorage(connection, async (adapter) => {
              await adapter.upload(
                path,
                staged.path,
                input.contentType,
                input.mode === "create" ? { createOnly: true } : { version: input.version },
              );
              const saved = await adapter.download(path);
              if (saved.sha256 !== staged.sha256) conflict();
              return { version: saved.version };
            }),
          );
          await capture?.();
          await recordAudit(current.path, {
            id: randomUUID(),
            timestamp: Date.now(),
            workspaceId: connection.workspaceId,
            actor: ctx.actor!,
            action: input.mode === "create" ? "storage.upload" : "storage.write",
            target: connection.id,
            summary: `${input.mode === "create" ? "Uploaded" : "Saved"} ${path}`,
          });
          return jsonResponse({ ok: true, ...result }, input.mode === "create" ? 201 : 200);
        } finally {
          await staged.remove();
        }
      });
    }
  }
  for (const method of ["POST", "PUT"]) {
    addRoute(routes, method, `${base}/:storageId/file`, "client", async (ctx) => {
      const connection = await selected(ctx, true);
      const parsed = writeSchema.safeParse(
        await readJsonBodyLimited(ctx.request, Math.ceil((STORAGE_MAX_FILE_BYTES * 4) / 3) + 32 * 1024),
      );
      if (!parsed.success)
        throw new ApiError(
          400,
          "invalid_storage_file",
          "Provide a file path, base64 content, and the file version when saving changes.",
        );
      const input = parsed.data;
      const path = storagePath(input.path, false);
      if (method === "PUT" && !input.version)
        throw new ApiError(400, "storage_version_required", "Reload this file before saving changes.");
      if (input.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64))
        throw new ApiError(400, "invalid_storage_file", "File content is not valid base64.");
      const data = Buffer.from(input.dataBase64, "base64");
      ensureFileSize(data.length);
      const capture = await beginFileAction(config, ctx, ctx.params.id, path, connection.id, method === "POST" ? "Uploaded" : "Saved");
      const result = await serializeWrite(connection.id, () =>
        withStorage(connection, async (adapter) => {
          await adapter.write(
            path,
            data,
            input.contentType,
            method === "POST" ? { createOnly: true } : { version: input.version },
          );
          const saved = await adapter.read(path);
          // Do not return another writer's version as the base for a subsequent save.
          if (hashVersion(saved.data) !== hashVersion(data)) conflict();
          return { version: saved.version };
        }),
      );
      await capture?.();
      await recordAudit((await resolveWorkspace(config, ctx.params.id)).path, {
        id: randomUUID(),
        timestamp: Date.now(),
        workspaceId: connection.workspaceId,
        actor: ctx.actor!,
        action: method === "POST" ? "storage.upload" : "storage.write",
        target: connection.id,
        summary: `${method === "POST" ? "Uploaded" : "Saved"} ${path}`,
      });
      return jsonResponse({ ok: true, ...result }, method === "POST" ? 201 : 200);
    });
  }
  addRoute(routes, "POST", `${base}/:storageId/folders`, "client", async (ctx) => {
    const connection = await selected(ctx, true);
    const body = await readJsonBodyLimited(ctx.request, 8 * 1024);
    const parsed = z.object({ path: z.string() }).strict().safeParse(body);
    if (!parsed.success) throw new ApiError(400, "invalid_storage_path", "Provide only path, including the new folder name.");
    const path = storagePath(parsed.data.path, false);
    await serializeWrite(connection.id, () => withStorage(connection, (adapter) => adapter.mkdir(path)));
    return jsonResponse({ ok: true }, 201);
  });
  addRoute(routes, "POST", `${base}/:storageId/rename`, "client", async (ctx) => {
    const connection = await selected(ctx, true);
    const parsed = z.object({ path: z.string(), name: z.string(), kind: z.enum(["file", "folder"]) }).safeParse(await readJsonBodyLimited(ctx.request, 16 * 1024));
    if (!parsed.success) throw new ApiError(400, "invalid_storage_rename", "Provide the path, new name, and file or folder kind.");
    const { path, name, kind } = parsed.data;
    const destination = renameDestination(path, name);
    await serializeWrite(connection.id, () => withStorage(connection, async (adapter) => {
      if (!adapter.rename) throw new ApiError(400, "storage_rename_unsupported", "This connection does not support renaming.");
      const source = await findEntry(adapter, path, kind);
      if (!source || source.kind !== kind) throw new ApiError(404, "storage_not_found", "File or folder not found. Refresh before renaming.");
      if (await findEntry(adapter, destination)) conflict();
      await adapter.rename(path, destination, kind);
    }));
    await recordAudit((await resolveWorkspace(config, ctx.params.id)).path, {
      id: randomUUID(), timestamp: Date.now(), workspaceId: connection.workspaceId, actor: ctx.actor!,
      action: "storage.rename", target: connection.id, summary: `Renamed ${path} to ${destination}`,
    });
    return jsonResponse({ ok: true, path: destination, kind });
  });
  addRoute(routes, "POST", `${base}/:storageId/transfer`, "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    const parsed = storageTransferSchema.safeParse(await readJsonBodyLimited(ctx.request, 16 * 1024));
    if (!parsed.success) throw new ApiError(400, "invalid_storage_transfer", "Choose a file or folder, destination connection and folder, and move or copy mode.");
    const input = parsed.data;
    const sameRoot = ctx.params.storageId === input.destinationId;
    transferDestination(input, sameRoot);
    // Acquire both connection locks in a stable order, including transfers in opposite directions.
    const ids = [...new Set([ctx.params.storageId, input.destinationId])].sort();
    const run = async (onProgress?: (progress: StorageTransferProgress) => void) => {
      const locked = (index: number): Promise<string> => index < ids.length
        ? serializeWrite(ids[index], () => locked(index + 1))
        : (async () => {
          const source = await selected(ctx, input.mode === "move");
          const destination = await selected(ctx, true, input.destinationId);
          return withStorage(source, (adapter) => sameRoot
            ? transferEntry(adapter, adapter, input, true, onProgress)
            : withStorage(destination, (target) => transferEntry(adapter, target, input, false, onProgress)));
        })();
      const path = await locked(0);
      const current = await resolveWorkspace(config, ctx.params.id);
      await recordAudit(current.path, {
        id: randomUUID(), timestamp: Date.now(), workspaceId: current.id, actor: ctx.actor!,
        action: input.mode === "move" ? "storage.move" : "storage.copy", target: input.destinationId,
        summary: `${input.mode === "move" ? "Moved" : "Copied"} ${ctx.params.storageId}/${input.path} to ${input.destinationId}/${path}`,
      });
      return path;
    };
    if (!ctx.request.headers.get("accept")?.includes("text/event-stream"))
      return jsonResponse({ ok: true, path: await run(), kind: input.kind });
    // Reject access errors before starting the stream. Recheck under both locks when the operation starts.
    await selected(ctx, input.mode === "move");
    await selected(ctx, true, input.destinationId);
    const encoder = new TextEncoder();
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(text)); }
          catch { closed = true; clearInterval(heartbeat); }
        };
        const publish = (event: StorageTransferEvent) => {
          send(`data: ${JSON.stringify(event)}\n\n`);
        };
        heartbeat = setInterval(() => send(": keepalive\n\n"), 15_000);
        void run((progress) => publish({ type: "progress", progress })).then(
          (path) => publish({ type: "result", path }),
          (error: unknown) => {
            const failure = providerError(error);
            publish({ type: "error", status: failure.status, code: failure.code, message: failure.message });
          },
        ).finally(() => {
          clearInterval(heartbeat);
          if (!closed) { closed = true; controller.close(); }
        });
      },
      cancel() { closed = true; clearInterval(heartbeat); },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
  });
  addRoute(routes, "DELETE", `${base}/:storageId/file`, "client", async (ctx) => {
    const connection = await selected(ctx, true);
    const path = storagePath(ctx.url.searchParams.get("path") ?? "", false);
    await serializeWrite(connection.id, () => withStorage(connection, async (adapter) => {
      if (!adapter.deleteFile) throw new ApiError(400, "storage_delete_unsupported", "This connection does not support deleting files.");
      const file = await findEntry(adapter, path, "file");
      if (!file) {
        if (await findEntry(adapter, path, "folder")) throw new ApiError(400, "storage_not_a_file", "Choose a file. Folders cannot be deleted here.");
        throw new ApiError(404, "storage_not_found", "File not found.");
      }
      await adapter.deleteFile(path);
    }));
    await recordAudit((await resolveWorkspace(config, ctx.params.id)).path, {
      id: randomUUID(), timestamp: Date.now(), workspaceId: connection.workspaceId, actor: ctx.actor!,
      action: "storage.delete", target: connection.id, summary: `Deleted ${path}`,
    });
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "DELETE", `${base}/:storageId/folders`, "client", async (ctx) => {
    const connection = await selected(ctx, true);
    const path = storagePath(ctx.url.searchParams.get("path") ?? "", false);
    if (ctx.url.searchParams.get("recursive") !== "true")
      throw new ApiError(400, "storage_recursive_delete_required", "Confirm deletion of the folder and everything inside it.");
    await serializeWrite(connection.id, async () => {
      const current = await selected(ctx, true);
      await withStorage(current, async (adapter) => {
        if (!adapter.deleteFolder) throw new ApiError(400, "storage_delete_unsupported", "This connection does not support deleting folders.");
        if (!await findEntry(adapter, path, "folder"))
          throw new ApiError(404, "storage_not_found", "Folder not found. Refresh before deleting.");
        try { await adapter.deleteFolder(path, true); }
        catch (error) {
          const failure = providerError(error);
          throw new ApiError(failure.status, "storage_folder_delete_incomplete", `The folder could not be fully deleted. Some items may already have been removed. Refresh to see what remains. ${failure.message}`);
        }
      });
    });
    await recordAudit((await resolveWorkspace(config, ctx.params.id)).path, {
      id: randomUUID(), timestamp: Date.now(), workspaceId: connection.workspaceId, actor: ctx.actor!,
      action: "storage.delete", target: connection.id, summary: `Deleted folder ${path} and its contents`,
    });
    return jsonResponse({ ok: true });
  });
  return projectFolders;
}
