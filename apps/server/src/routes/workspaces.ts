import { randomUUID } from "node:crypto";
import { z } from "zod";
import { join } from "node:path";
import { localProjectIdForContent, markLocalProjectPublished, prepareLocalProject, projectHome, recoverLocalProject, workspaceContentPath } from "../project-storage.js";
import { prepareManagedCoreLibrary } from "../managed-core-library.js";
import { firstProjectFields, firstProjectSchema } from "../back-office/first-project.js";
import { validateProjectReferences, projectReferenceOptions } from "../back-office/project-references.js";
import { archiveProjectRecord, projectFieldsOutsideType, projectForNewMatter, projectToOpen, saveProjectRecordEdit, syncProjectRecord } from "../back-office/project-records.js";
import type { registerProjectFolderRoutes } from "./project-folders.js";
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { canonicalFilePath, withFileWriteLock } from "../file-write-lock.js";
import { recordAudit } from "../audit.js";
import { projectRecordReferenceSchema, withProjectMatters } from "../project-schema.js";
import { ApiError } from "../errors.js";
import { inheritWorkspaceOpencodeConnection } from "../opencode-connection.js";
import type { ProjectField } from "@legalwork/types/workspace";
import { projectFolderInputSchema } from "../project-schema.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { commitRegisteredEngineProjects } from "../project-engine-registration.js";
import { assertExternalFolder, checkFolderConnection } from "../legal-storage/native/mount.js";
import { forgetCloudFolderAnswers } from "../cloud-folder.js";
import { ensureDir, exists, shortId } from "../utils.js";
import { ensureWorkspaceFiles } from "../workspace-init.js";
import { workspaceIdForPath } from "../workspaces.js";
import { addRoute, type RequestContext, type Route } from "./registry.js";
import { initializeProjectFields, parseProjectFields, createDefaultProjectFolder, defaultProjectRoot, ensureProjectId, readProjectDetails, updateProjectDetails, updateProjectFieldValues } from "../project-store.js";
import { WikiStore } from "../wiki/store.js";
import { createProjectConnections } from "../project-connections.js";
import { migrateLegacyProject } from "../project-legacy-migration.js";
import { noteProjectArrived, recordProject } from "../project-sync.js";
import { revokeWikiProjectEverywhere } from "../wiki/project-access.js";
import { assertProjectFolderIndependent } from "../wiki/workspace-safety.js";

type JsonResponse = (data: unknown, status?: number) => Response;
type ReadJsonBody = (request: Request) => Promise<Record<string, unknown>>;
type ParseOptionalBoolean = (value: string | null, name: string) => boolean | undefined;

interface RegisterWorkspaceRoutesOptions {
  projectFolders?: ReturnType<typeof registerProjectFolderRoutes>;
  /** Further folders on this computer, connected with the agent's access to them. */
  connectProjectFolders?: (ctx: RequestContext, workspace: WorkspaceInfo, paths: string[]) => Promise<unknown>;
  routes: Route[];
  config: ServerConfig;
  onWorkspacesChanged: () => void;
  jsonResponse: JsonResponse;
  readJsonBody: ReadJsonBody;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  requireClientScope: (ctx: RequestContext, required: TokenScope) => void;
  readOptionalJsonBody: ReadJsonBody;
  parseOptionalBoolean: ParseOptionalBoolean;
  ensureWritable: (config: ServerConfig) => void;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
  serializeWorkspace: (workspace: ServerConfig["workspaces"][number]) => unknown;
  /** Project sync (project-sync.ts) hears about local edits it has to carry to the firm. */
  onProjectDetailsSaved: (workspaceId: string, before: ProjectField[], after: ProjectField[]) => Promise<void>;
  onProjectRenamed: (workspaceId: string, name: string) => Promise<void>;
  onProjectRemoved: (workspaceId: string) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(value: unknown, key: string): string {
  if (!isRecord(value)) return "";
  const field = value[key];
  return typeof field === "string" ? field.trim() : "";
}

function ensurePlainObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return value;
}

async function readServerConfigFile(configPath: string): Promise<Record<string, unknown>> {
  if (!(await exists(configPath))) {
    return {};
  }

  try {
    const raw = await readFile(configPath, "utf8");
    return ensurePlainObject(JSON.parse(raw));
  } catch (error) {
    throw new ApiError(422, "invalid_json", "Failed to parse server config", {
      path: configPath,
      error: String(error),
    });
  }
}

function serializeWorkspaceConfigEntry(workspace: WorkspaceInfo): Record<string, unknown> {
  return {
    id: workspace.id, path: workspace.path, name: workspace.name,
    ...(workspace.contentPath ? { contentPath: workspace.contentPath } : {}),
    ...(workspace.previousPath ? { previousPath: workspace.previousPath } : {}),
    preset: workspace.preset, workspaceType: "local",
    ...(workspace.displayName ? { displayName: workspace.displayName } : {}),
    ...(workspace.sandboxBackend ? { sandboxBackend: workspace.sandboxBackend } : {}),
    ...(workspace.sandboxRunId ? { sandboxRunId: workspace.sandboxRunId } : {}),
    ...(workspace.sandboxContainerName ? { sandboxContainerName: workspace.sandboxContainerName } : {}),
  };
}

export async function persistServerWorkspaceState(config: ServerConfig, published = config.workspaces): Promise<boolean> {
  const configPath = config.configPath?.trim() ?? "";
  if (!configPath) return false;

  return withFileWriteLock(configPath, async () => {
    const parsed = await readServerConfigFile(configPath);
    const next = {
      ...parsed,
      workspaces: [
        ...config.workspaces.map(serializeWorkspaceConfigEntry),
        ...(Array.isArray(parsed.workspaces) ? parsed.workspaces.filter(entry => isRecord(entry) && entry.workspaceType === "remote") : []),
      ],
      authorizedRoots: Array.from(new Set(config.authorizedRoots.map((root) => resolve(root)))),
    };

    await ensureDir(dirname(configPath));
    const tmpPath = `${configPath}.tmp.${shortId()}`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmpPath, configPath);
      for (const workspace of published) await markLocalProjectPublished(workspace);
      return true;
    } finally {
      try {
        await rm(tmpPath);
      } catch {
        // ignore
      }
    }
  });
}

/**
 * Register a local project folder and persist the registry. New projects the
 * user creates come first; projects arriving through sync are added last, so
 * they never take over the active project.
 */
export async function registerLocalProject(
  config: ServerConfig,
  input: {
    folderPath: string;
    id?: string;
    name: string;
    preset: string;
    projectFields?: ReturnType<typeof parseProjectFields> | null;
    position?: "first" | "last";
  },
): Promise<{ workspace: WorkspaceInfo; persisted: boolean }> {
  if (config.projectStorageMigrating) throw new ApiError(503, "project_storage_migrating", "Project storage is being upgraded. Retry when startup finishes.");
  const workspacePath = await canonicalFilePath(resolve(input.folderPath));
  assertExternalFolder(workspacePath);
  // A newly chosen or re-added folder may sit under a sync root set up since the last check.
  forgetCloudFolderAnswers();
  await assertProjectFolderIndependent(workspacePath, await new WikiStore(config).list({ registrationsOnly: true }));
  await ensureDir(workspacePath);
  await prepareManagedCoreLibrary(config);


  const existing = config.workspaces.find(entry => resolve(workspaceContentPath(entry)) === workspacePath);
  const retainedId = !existing && !input.id ? await localProjectIdForContent(config, workspacePath, config.workspaces.map(item => item.id)) : undefined;
  let workspace: WorkspaceInfo = {
    id: existing?.id || input.id || retainedId || (config.projectsDirectory ? `ws_${randomUUID().replaceAll("-", "")}` : workspaceIdForPath(workspacePath)),
    name: input.name,
    path: workspacePath,
    preset: input.preset,
    workspaceType: "local",
    ...inheritWorkspaceOpencodeConnection(config),
  };
  if (existing?.contentPath) workspace = { ...workspace, path: existing.path, contentPath: existing.contentPath, previousPath: existing.previousPath };
  else if (config.projectsDirectory) workspace = await recoverLocalProject(config, workspace) ?? await prepareLocalProject(config, workspace);
  await ensureWorkspaceFiles(workspace.path, input.preset, { managedHome: Boolean(workspace.contentPath) });
  if (input.projectFields) await initializeProjectFields(workspace.path, input.projectFields);
  const previous = config.workspaces.find(entry => entry.id === workspace.id);
  if (previous && (previous.workspaceType !== workspace.workspaceType || (previous.directory || previous.path) !== workspace.path)) revokeWikiProjectEverywhere(config, workspace.id);
  const others = config.workspaces.filter((entry) => entry.id !== workspace.id);
  config.workspaces = input.position === "last" ? [...others, workspace] : [workspace, ...others];
  if (!config.authorizedRoots.some((root) => resolve(root) === workspace.path)) {
    config.authorizedRoots = [...config.authorizedRoots, workspace.path];
  }
  const persisted = await commitRegisteredEngineProjects(config, () => persistServerWorkspaceState(config, [workspace]), workspace);
  return { workspace, persisted };
}

/** Allocate the same local layout for UI, assistant and sync-created projects. */
export async function createLocalProjectFolder(config: ServerConfig, name: string): Promise<{ folderPath: string; id?: string }> {
  if (config.projectStorageMigrating) throw new ApiError(503, "project_storage_migrating", "Project storage is being upgraded. Retry when startup finishes.");
  if (!config.projectsDirectory) return { folderPath: await createDefaultProjectFolder(name, defaultProjectRoot()) };
  const id = `ws_${randomUUID().replaceAll("-", "")}`;
  const folderPath = join(projectHome(config, id), "files");
  await mkdir(folderPath, { recursive: true, mode: 0o700 });
  return { folderPath, id };
}

/**
 * Moves a project to another folder, once: only while its folder is the one
 * LegalWork made for it and still holds no files, as a shared project's copy
 * does until it finds the project's shared folder. Its own data stays where
 * it is. Undefined when the project cannot move.
 */
export async function moveLocalProjectFolder(config: ServerConfig, workspace: WorkspaceInfo, folderPath: string): Promise<WorkspaceInfo | undefined> {
  const current = workspace.contentPath;
  const target = await canonicalFilePath(resolve(folderPath));
  assertExternalFolder(target);
  if (!current || resolve(dirname(current)) !== resolve(workspace.path) || workspace.previousPath) return undefined;
  if ((await readdir(current).catch(() => [])).some((name) => !name.startsWith("."))) return undefined;
  if (config.workspaces.some((entry) => resolve(workspaceContentPath(entry)) === target)) return undefined;
  await assertProjectFolderIndependent(target, await new WikiStore(config).list({ registrationsOnly: true }));
  const moved: WorkspaceInfo = { ...workspace, contentPath: target };
  config.workspaces = config.workspaces.map((entry) => entry.id === workspace.id ? moved : entry);
  await commitRegisteredEngineProjects(config, () => persistServerWorkspaceState(config, [moved]), moved);
  // Only an empty folder goes; anything left in it stays.
  await rmdir(current).catch(() => undefined);
  return moved;
}

/**
 * A project whose content path is now another folder (a layout 2 project's
 * main folder changed): registered with it. Its own data stays where it is.
 */
export async function relocateLocalProject(config: ServerConfig, workspace: WorkspaceInfo, folderPath: string): Promise<WorkspaceInfo> {
  const contentPath = await canonicalFilePath(resolve(folderPath));
  assertExternalFolder(contentPath);
  const moved: WorkspaceInfo = { ...workspace, contentPath };
  await assertProjectFolderIndependent(contentPath, await new WikiStore(config).list({ registrationsOnly: true }));
  config.workspaces = config.workspaces.map((entry) => entry.id === workspace.id ? moved : entry);
  await commitRegisteredEngineProjects(config, () => persistServerWorkspaceState(config, [moved]), moved);
  return moved;
}

/** Change a workspace's display name and persist the registry; false when there is no such workspace. */
export async function renameRegisteredWorkspace(config: ServerConfig, id: string, displayName: string | undefined): Promise<boolean> {
  if (!config.workspaces.some((entry) => entry.id === id)) return false;
  config.workspaces = config.workspaces.map((entry) =>
    entry.id === id ? { ...entry, displayName, name: displayName ?? entry.name } : entry,
  );
  await commitRegisteredEngineProjects(config, () => persistServerWorkspaceState(config));
  return true;
}

/** Take a workspace out of the registry (its folder stays) and persist it. */
export const unregisterWorkspace = (config: ServerConfig, workspace: WorkspaceInfo) => unregisterWorkspaces(config, [workspace]);

/** Take workspaces out of the registry (their folders stay): one write, one engine update. */
export async function unregisterWorkspaces(config: ServerConfig, workspaces: WorkspaceInfo[]): Promise<{ deleted: boolean; persisted: boolean }> {
  const registered = workspaces.filter((workspace) => config.workspaces.some((entry) => entry.id === workspace.id));
  for (const workspace of workspaces) revokeWikiProjectEverywhere(config, workspace.id);
  config.workspaces = config.workspaces.filter((entry) => !workspaces.some((workspace) => workspace.id === entry.id));
  if (registered.length > 0) forgetCloudFolderAnswers();
  // Only remove exact matches; authorizedRoots can contain broader entries.
  const roots = registered.filter((workspace) => workspace.workspaceType === "local").map((workspace) => resolve(workspace.path));
  if (roots.length > 0) config.authorizedRoots = config.authorizedRoots.filter((root) => !roots.includes(resolve(root)));
  const persisted = await commitRegisteredEngineProjects(config, () => persistServerWorkspaceState(config));
  return { deleted: registered.length > 0, persisted };
}

export function registerWorkspaceRoutes(options: RegisterWorkspaceRoutesOptions): void {
  const {
    routes,
    config,
    onWorkspacesChanged,
    jsonResponse,
    readJsonBody,
    readJsonBodyLimited,
    requireClientScope,
    readOptionalJsonBody,
    parseOptionalBoolean,
    ensureWritable,
    resolveWorkspace,
    serializeWorkspace,
    onProjectDetailsSaved,
    onProjectRenamed,
    onProjectRemoved,
  } = options;

  const registeredWorkspace = (id: string): WorkspaceInfo => {
    const workspaceId = id.trim();
    const aliasWorkspaceId = workspaceId.startsWith("rem_") ? workspaceId.slice("rem_".length) : "";
    const workspace =
      config.workspaces.find((entry) => entry.id === workspaceId) ??
      (aliasWorkspaceId ? config.workspaces.find((entry) => entry.id === aliasWorkspaceId) : undefined);
    if (!workspace) {
      throw new ApiError(404, "workspace_not_found", "Workspace not found");
    }
    return workspace;
  };
  const resolveWorkspaceForRegistry = async (id: string): Promise<WorkspaceInfo> => {
    const workspace = registeredWorkspace(id);
    return resolveWorkspace(config, id);
  };

  addRoute(routes, "POST", "/workspaces/remote", "host", () => {
    throw new ApiError(410, "remote_workspaces_retired", "Remote agent workspaces are no longer supported. Saved connection settings remain preserved in their original configuration.");
  });

  // Native folder picker, provided by the desktop app hosting the server.
  // The Office task pane's webview cannot open OS dialogs itself, so it asks
  // the server (running inside the desktop app) to show one. Standalone
  // servers report supported: false and clients fall back to a typed path.
  addRoute(routes, "POST", "/workspaces/pick-folder", "host", async (ctx) => {
    const picker = config.pickDirectory;
    if (!picker) {
      return jsonResponse({ supported: false, path: null });
    }
    const body = await readOptionalJsonBody(ctx.request);
    const title = readStringField(body, "title") || undefined;
    const defaultPath = readStringField(body, "defaultPath") || undefined;
    const returnFocusTo = readStringField(body, "returnFocusTo") || undefined;
    const path = await picker({ title, defaultPath, returnFocusTo });
    if (path) await checkFolderConnection(path);
    return jsonResponse({ supported: true, path: path ?? null });
  });

  addRoute(routes, "GET", "/workspaces/project-defaults", "host", async () => {
    return jsonResponse({ folderPath: defaultProjectRoot(config.projectsDirectory) });
  });

  // A details edit is checked, then goes into the project's record before project.json takes it.
  const projectRecordEdit = async (workspace: WorkspaceInfo, before: ProjectField[], after: ProjectField[]) => {
    await validateProjectReferences(config, before, after);
    await saveProjectRecordEdit(config, workspace, before, after);
  };

  addRoute(routes, "GET", "/workspace/:id/project", "client", async (ctx) => {
    const workspace = await resolveWorkspace(config, ctx.params.id);
    // The details as the project's record has them (docs/back-office.md, "Project records").
    return jsonResponse(config.readOnly ? await readProjectDetails(workspace.path) : await syncProjectRecord(config, workspace));
  });

  addRoute(routes, "PATCH", "/workspace/:id/project", "client", async (ctx) => {
    ensureWritable(config);
    const workspace = await resolveWorkspace(config, ctx.params.id);
    requireClientScope(ctx, "collaborator");
    const before = await readProjectDetails(workspace.path);
    const updated = await updateProjectDetails(workspace.path, await readJsonBodyLimited(ctx.request, 512 * 1024), (before, after) => projectRecordEdit(workspace, before, after));
    await onProjectDetailsSaved(workspace.id, before.fields, updated.fields);
    return jsonResponse(await syncProjectRecord(config, workspace));
  });

  addRoute(routes, "PATCH", "/workspace/:id/project/metadata", "client", async (ctx) => {
    ensureWritable(config);
    requireClientScope(ctx, "collaborator");
    const workspace = await resolveWorkspace(config, ctx.params.id);
    const before = await readProjectDetails(workspace.path);
    const updated = await updateProjectFieldValues(workspace.path, await readJsonBodyLimited(ctx.request, 256 * 1024), (before, after) => projectRecordEdit(workspace, before, after));
    await onProjectDetailsSaved(workspace.id, before.fields, updated.fields);
    return jsonResponse(await syncProjectRecord(config, workspace));
  });

  addRoute(routes, "GET", "/workspace/:id/project/metadata/:fieldId/options", "client", async ctx => {
    requireClientScope(ctx, "viewer");
    const workspace = await resolveWorkspace(config, ctx.params.id);
    const field = (await readProjectDetails(workspace.path)).fields.find(field => field.id === ctx.params.fieldId);
    if (field?.type !== "backoffice") throw new ApiError(404, "project_reference_field", "Choose an existing Back Office metadata field.");
    const query = (ctx.url.searchParams.get("query") ?? "").slice(0, 500);
    return jsonResponse(await projectReferenceOptions(config, field, query));
  });

  /** `opened`: a project that so far is only its record, set up here under its id (POST /workspaces/open-project). */
  const createLocalWorkspace = async (ctx: RequestContext, newProjectOnly = false, opened?: { projectId: string; body: Record<string, unknown>; sharing: Parameters<typeof recordProject>[2] }) => {
    ensureWritable(config);
    const body = opened?.body ?? await readJsonBody(ctx.request);
    if (newProjectOnly) {
      requireClientScope(ctx, "collaborator");
      if (Object.keys(body).some((key) => !["name", "templateLanguage", "projectFields", "matters"].includes(key)))
        throw new ApiError(400, "invalid_payload", "This endpoint creates a new project folder. Only name, templateLanguage, projectFields and matters are supported.");
      body.folderMode = "default";
      body.preset = "starter";
    }
    const first = body.firstProjectRecords === undefined ? undefined : firstProjectSchema.safeParse(body);
    if (first && (ctx.agentAccess || ctx.actor?.type !== "host"))
      throw new ApiError(403, "forbidden", "Only the desktop owner can create onboarding records.");
    if (first && !first.success)
      throw new ApiError(400, "invalid_first_project", "Check the project, client and matter names.");
    // Layout 2: a record with folder connections (docs/projects-and-legal-storage.md). A folder chosen as the project becomes its main connection below.
    const layoutTwo = body.folders !== undefined || body.folderMode === "default";
    const folderInputs = z.array(projectFolderInputSchema).max(30).optional().safeParse(body.folders);
    if (!folderInputs.success) throw new ApiError(400, "invalid_project_folders", "Choose up to 30 folders for the project.");
    if (body.folders !== undefined) body.folderMode = "default";
    const localFolders = z.array(z.string().min(1).max(4096)).max(30).optional().parse(body.localFolders) ?? [];
    let folderPath = typeof body.folderPath === "string" ? body.folderPath.trim() : "";
    // Validate all picker formats before creating a project, its records or a
    // requested new firm folder. A later invalid selection must leave no copy.
    const localInputs = (folderInputs.data ?? []).flatMap(folder => folder.kind === "local" ? [folder.path] : []);
    const selected = new Set([folderPath, ...localFolders, ...localInputs].filter(Boolean));
    await Promise.all(Array.from(selected, checkFolderConnection));
    const preparedFolders = await options.projectFolders?.prepare(body.remoteFolders, ctx);
    if (body.fromRemoteFolder && !preparedFolders?.length) throw new ApiError(400, "project_folder_required", "Select a remote folder first.");
    // Details filled in at creation come as projectFields; the project's record has a field for each.
    if (body.templateLanguage !== undefined && body.templateLanguage !== "en" && body.templateLanguage !== "de")
      throw new ApiError(400, "invalid_project_language", "The language must be en or de.");
    let projectFields = body.projectFields === undefined ? [] : parseProjectFields(body.projectFields);
    // Its Matters and Clients and fields of the projects type, nothing that only project.json would keep.
    const outside = await projectFieldsOutsideType(config, projectFields);
    if (outside.length) throw new ApiError(400, "project_field_outside_type", `Not a field of the Back Office projects type: ${outside.map(field => field.label).join(", ")}. `
      + "A new project takes its Matters and Clients and values for fields of the projects type. Put a matter's details on the matter; add another field to the projects type in Data model first.");
    let forMatter: Awaited<ReturnType<typeof projectForNewMatter>>;
    if (body.matters !== undefined) {
      const matters = projectRecordReferenceSchema.safeParse(body.matters);
      if (!matters.success) throw new ApiError(400, "invalid_project_metadata", "Choose available matters for the project.");
      if (body.useMatterProject === true && layoutTwo && !opened && !newProjectOnly)
        forMatter = await projectForNewMatter(config, matters.data);
      projectFields = parseProjectFields(withProjectMatters(projectFields, matters.data, body.templateLanguage === "de" ? "de" : "en"));
    }
    await validateProjectReferences(config, [], projectFields);
    const initializeFromFolders = body.initializeFromFolders === true || body.fromRemoteFolder === true;
    if (initializeFromFolders && !folderPath && !preparedFolders?.length && !folderInputs.data?.length)
      throw new ApiError(400, "project_folder_required", "Choose a local or remote folder with existing project files first.");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : basename(folderPath || "Workspace");
    const preset = typeof body.preset === "string" && body.preset.trim() ? body.preset.trim() : "starter";

    const hasRecordLinks = projectFields.some(field => field.type === "backoffice" && field.value?.recordIds.length);
    if ((body.matters !== undefined || hasRecordLinks) && folderPath && (await readProjectDetails(folderPath)).revision > 0)
      throw new ApiError(409, "project_already_initialized", "This folder already has project details. Open its Project Home to change its linked records, or choose a new folder.");

    let newProjectId: string | undefined;
    if (body.folderMode === "default") {
      if (folderPath || !readStringField(body, "name")) throw new ApiError(400, "invalid_payload", "A default-folder project needs a name and no selected path.");
      try {
        const created = await createLocalProjectFolder(config, name);
        newProjectId = created.id;
        folderPath = created.folderPath;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, "project_folder_unavailable", "The project folder could not be created. Check folder access or choose your own folder.");
      }
    }
    if (!folderPath) {
      throw new ApiError(400, "invalid_payload", "folderPath is required");
    }

    if (first) {
      // Only after the new project has a folder. On a directory error remove
      // just the empty folders we reserved and leave the setup form open.
      try {
        const onboarding = await firstProjectFields(config, first.data);
        projectFields = onboarding.fields;
        await validateProjectReferences(config, [], projectFields);
        if (onboarding.newMatter) forMatter = await projectForNewMatter(config, onboarding.newMatter);
      } catch (error) {
        await rmdir(folderPath).catch(() => undefined);
        if (newProjectId) await rmdir(projectHome(config, newProjectId)).catch(() => undefined);
        throw error;
      }
    }

    const registeredBefore = new Set(config.workspaces.map((entry) => entry.id));
    let { workspace, persisted } = await registerLocalProject(config, { folderPath, id: newProjectId, name, preset, projectFields });
    const existingId = opened?.projectId ?? forMatter?.automatic.id;
    if (existingId) await ensureProjectId(workspace.path, existingId);
    if (layoutTwo) {
      const cloud = options.projectFolders?.reference;
      workspace = await createProjectConnections(config, workspace, folderInputs.data ?? [], cloud && ((target, connectionId, path) => cloud(target, connectionId, path, ctx)))
        .catch(async (error: unknown) => {
          await unregisterWorkspace(config, workspace);
          if (newProjectId) await rm(projectHome(config, newProjectId), { recursive: true, force: true });
          throw error;
        });
      // At the firm from the start, private to its owner: its notes and reviews live there too. Opened: as its record is shared.
      await recordProject(config, workspace, opened?.sharing ?? forMatter?.sharing);
    }
    if (preparedFolders?.length || initializeFromFolders)
      await options.projectFolders?.attach(workspace, preparedFolders ?? [], initializeFromFolders);
    if (localFolders.length) await options.connectProjectFolders?.(ctx, workspace, localFolders);
    // No new project keeps the legacy layout: a folder chosen as the project is its main folder connection, with
    // what an older app kept for it there. One the firm knows already (its data says so) stays as the firm has it.
    if (!layoutTwo) {
      const created = !registeredBefore.has(workspace.id);
      const moved = await migrateLegacyProject(config, workspace, { created });
      if (moved) {
        workspace = moved;
        await recordProject(config, workspace);
      }
    }
    onWorkspacesChanged();
    // The app's project list takes it up as it takes up one that arrived from the firm.
    if (opened) noteProjectArrived(config);
    // Its record, with the details it was made with.
    await syncProjectRecord(config, workspace, { automatic: forMatter?.automatic });

    await recordAudit(workspace.path, {
      id: shortId(),
      workspaceId: workspace.id,
      actor: ctx.actor ?? { type: "host" },
      action: "workspace.create",
      target: workspace.path,
      summary: `Created workspace ${name}`,
      timestamp: Date.now(),
    });

    if (newProjectOnly) return jsonResponse({
      activeId: workspace.id,
      project: { id: workspace.id, name: workspace.name, localFolder: workspaceContentPath(workspace), engineFolder: workspace.path, ...await readProjectDetails(workspace.path) },
      persisted,
    }, 201);
    return jsonResponse({
      activeId: workspace.id,
      workspaces: config.workspaces.map(serializeWorkspace),
      persisted,
    }, 201);
  };
  addRoute(routes, "POST", "/workspaces/local", "host", (ctx) => createLocalWorkspace(ctx));
  // Open project: a project that is only its record so far (a matter's automatic project) is set up here as
  // Create project sets one up, in its own folder, with the record's id, name and matters (docs/back-office.md, "Automatic projects").
  addRoute(routes, "POST", "/workspaces/open-project", "host", async (ctx) => {
    const input = z.object({ projectId: z.string().uuid(), templateLanguage: z.enum(["en", "de"]).default("en") }).parse(await readJsonBody(ctx.request));
    const record = await projectToOpen(config, input.projectId);
    return createLocalWorkspace(ctx, false, { projectId: input.projectId, sharing: record.sharing, body: {
      name: record.name, folderMode: "default", preset: "starter", templateLanguage: input.templateLanguage,
      ...(record.matters ? { matters: record.matters } : {}),
    } });
  });
  // Agents can create a fresh project using collaborator permissions, without host folder-registration access.
  addRoute(routes, "POST", "/workspaces/projects", "client", (ctx) => createLocalWorkspace(ctx, true));

  addRoute(routes, "PATCH", "/workspaces/:id/display-name", "host", async (ctx) => {
    ensureWritable(config);
    const workspace = await resolveWorkspaceForRegistry(ctx.params.id);
    const body = await readJsonBody(ctx.request);
    const nextDisplayName = typeof body.displayName === "string" && body.displayName.trim()
      ? body.displayName.trim()
      : undefined;

    const persisted = await renameRegisteredWorkspace(config, workspace.id, nextDisplayName);
    onWorkspacesChanged();
    if (nextDisplayName) await onProjectRenamed(workspace.id, nextDisplayName);
    const renamed = config.workspaces.find(entry => entry.id === workspace.id);
    if (renamed?.workspaceType === "local") await syncProjectRecord(config, renamed).catch(() => undefined);

    await recordAudit(workspace.path, {
      id: shortId(),
      workspaceId: workspace.id,
      actor: ctx.actor ?? { type: "host" },
      action: "workspace.rename",
      target: workspace.path || workspace.baseUrl || "workspace",
      summary: `Updated workspace display name${nextDisplayName ? ` to ${nextDisplayName}` : ""}`,
      timestamp: Date.now(),
    });

    return jsonResponse({
      activeId: config.workspaces[0]?.id ?? null,
      workspaces: config.workspaces.map(serializeWorkspace),
      persisted,
    });
  });

  addRoute(routes, "POST", "/workspaces/:id/activate", "host", async (ctx) => {
    const workspace = await resolveWorkspaceForRegistry(ctx.params.id);
    // Validate the original folder before bootstrap, so a disconnected project
    // is not replaced by an empty one.
    if (workspace.workspaceType === "local") await resolveWorkspace(config, workspace.id);
    const queryPersist = parseOptionalBoolean(ctx.url.searchParams.get("persist"), "persist");
    const body = queryPersist === undefined ? await readOptionalJsonBody(ctx.request) : {};
    const persist = queryPersist ?? (body.persist === true);
    if (persist) ensureWritable(config);
    config.workspaces = [
      workspace,
      ...config.workspaces.filter((entry) => entry.id !== workspace.id),
    ];
    const persisted = persist ? await persistServerWorkspaceState(config, []) : false;
    await recordAudit(workspace.path, {
      id: shortId(),
      workspaceId: workspace.id,
      actor: ctx.actor ?? { type: "host" },
      action: "workspace.activate",
      target: "workspace",
      summary: "Switched active workspace",
      timestamp: Date.now(),
    });
    // Activation is navigation. Disposing this instance would abort delegated
    // or scheduled work already running here. Configuration changes use the
    // separate reload coordinator and explicit engine reload endpoint.
    return jsonResponse({ activeId: workspace.id, workspace: serializeWorkspace(workspace), persisted });
  });

  addRoute(routes, "DELETE", "/workspaces/:id", "host", async (ctx) => {
    ensureWritable(config);

    // Removing a registration does not read or change its folder. It must
    // remain possible when a drive is disconnected or the folder was moved.
    const workspace = registeredWorkspace(ctx.params.id);

    if (workspace.preset === "main-assistant") throw new ApiError(400, "assistant_required", "The main assistant cannot be removed from the project registry.");
    const { deleted, persisted } = await unregisterWorkspace(config, workspace);
    onWorkspacesChanged();
    if (deleted) await archiveProjectRecord(config, workspace);
    if (deleted) await onProjectRemoved(workspace.id);

    await recordAudit(workspace.path, {
      id: shortId(),
      workspaceId: workspace.id,
      actor: ctx.actor ?? { type: "host" },
      action: "workspace.delete",
      target: "workspace",
      summary: "Deleted workspace from LegalWork server",
      timestamp: Date.now(),
    });

    const active = config.workspaces[0] ?? null;
    return jsonResponse({
      ok: true,
      deleted,
      persisted,
      activeId: active?.id ?? null,
      items: config.workspaces.map(serializeWorkspace),
      workspaces: config.workspaces.map(serializeWorkspace),
    });
  });
}
