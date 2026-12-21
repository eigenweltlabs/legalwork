import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { ProjectDetails, ProjectField, ProjectFolder, ProjectLocalFolder, ProjectSharedFolder, ProjectRemote, ProjectRemoteFolder } from "@legalwork/types/workspace";
import { projectFolderSchema, SHARED_FOLDER_CONNECTION } from "./project-schema.js";
import { projectLocalFolderSchema, projectSharedFolderSchema, projectRemoteSchema, projectFieldsSchema, projectFieldValueSchema } from "./project-schema.js";
import { ApiError } from "./errors.js";
import { MAX_CUSTOM_INSTRUCTIONS_LENGTH } from "./runtime-opencode-config-store.js";
import { keepProjectStateDownloaded } from "./project-availability.js";

export function parseProjectFields(input: unknown) {
  const parsed = projectFieldsSchema.safeParse(input);
  if (!parsed.success) throw new ApiError(400, "invalid_project_metadata", parsed.error.issues[0]?.message ?? "Invalid project fields.");
  return parsed.data;
}

export async function initializeProjectFields(root: string, fields: ReturnType<typeof parseProjectFields>) {
  const current = await readProjectDetails(root);
  // Reattaching a folder must preserve its existing schema and values, even if empty.
  if (current.revision > 0) return current;
  // A new project has no details from before records to move (back-office/project-details.ts).
  return writeProjectDetails(root, (latest) => {
    if (latest.revision !== 0) throw new ApiError(409, "project_changed", "This project changed in another window. Reload before saving.");
    return { ...latest, fields, detailsMoved: true };
  });
}

const detailsSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  fields: projectFieldsSchema,
  personalizationPrompt: z.string().max(MAX_CUSTOM_INSTRUCTIONS_LENGTH).optional(),
  syncProjectId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  remote: projectRemoteSchema.optional(),
  localFolders: z.array(projectLocalFolderSchema).max(30).optional(),
  sharedFolders: z.array(projectSharedFolderSchema).max(30).optional(),
  removedSharedFolders: z.array(z.string().uuid()).max(30).optional(),
  layout: z.literal(2).optional(),
  folders: z.array(projectFolderSchema).max(30).optional(),
  detailsMoved: z.literal(true).optional(),
});
const patchSchema = z.object({
  revision: z.number().int().nonnegative(),
  fields: projectFieldsSchema,
});
const writes = new Map<string, Promise<unknown>>();

/**
 * Projects whose support data moves to local storage now (project-storage.ts), by folder: how many
 * moves hold it, when it is free again, and the passes that left it alone meanwhile (asked again then).
 */
const moving = new Map<string, { holders: number; free: Promise<void>; release: () => void; again: Map<string, () => void> }>();

/**
 * Projects that moved, by their old folder: a write asked for with the old folder, during the move or
 * after it, goes to the new one. Their details live in their own home from then on, never in that folder.
 */
const movedTo = new Map<string, string>();
export function projectStorageMovedTo(from: string, to: string): void {
  if (resolve(from) !== resolve(to)) movedTo.set(resolve(from), resolve(to));
}

/**
 * Whether a move holds the project in `root`. A background pass leaves it alone then: with `again`,
 * under its `pass` name, it is asked again once the move lets go of the project.
 */
export function projectStorageMoving(root: string, pass?: string, again?: () => void): boolean {
  const held = moving.get(resolve(root));
  if (held && pass && again) held.again.set(pass, again);
  return held !== undefined;
}

/**
 * While `move` runs, nothing writes these folders' project details: a write under way ends first, one
 * asked for meanwhile is written after it (project.json, writeProjectDetails), and background passes
 * leave the projects alone (projectStorageMoving). Moves of the same folders may overlap.
 */
export async function whileProjectStorageMoves<T>(roots: string[], move: () => Promise<T>): Promise<T> {
  const keys = [...new Set(roots.map((root) => resolve(root)))];
  for (const key of keys) {
    const held = moving.get(key);
    if (held) held.holders += 1;
    else {
      let release = () => {};
      const free = new Promise<void>((done) => { release = done; });
      moving.set(key, { holders: 1, free, release, again: new Map() });
    }
  }
  try {
    await Promise.all(keys.map((key) => writes.get(key)?.catch(() => undefined)));
    return await move();
  } finally {
    for (const key of keys) {
      const held = moving.get(key);
      if (!held || --held.holders > 0) continue;
      moving.delete(key);
      held.release();
      for (const again of held.again.values()) again();
    }
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function metadataPath(root: string, create: boolean) {
  try {
    if (!(await stat(root)).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new ApiError(
      404,
      "project_folder_unavailable",
      "The project folder is unavailable. Reconnect it before editing project details.",
    );
  }
  const directory = join(root, ".legalwork");
  if (create) {
    await mkdir(directory, { recursive: true });
    await keepProjectStateDownloaded(root);
  }
  try {
    if ((await lstat(directory)).isSymbolicLink())
      throw new ApiError(
        400,
        "invalid_project_metadata",
        "Project metadata cannot use a linked folder.",
      );
    const path = join(directory, "project.json");
    try {
      if ((await lstat(path)).isSymbolicLink())
        throw new ApiError(
          400,
          "invalid_project_metadata",
          "Project metadata cannot use a linked file.",
        );
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return path;
  } catch (error) {
    if (!missing(error)) throw error;
    return join(directory, "project.json");
  }
}

export async function readProjectDetails(
  root: string,
): Promise<ProjectDetails> {
  const path = await metadataPath(root, false);
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    const parsed = detailsSchema.safeParse(raw);
    if (!parsed.success) throw new Error(parsed.error.message);
    return parsed.data;
  } catch (error) {
    // No project.json yet: nothing from before project records to move (back-office/project-details.ts).
    if (missing(error)) return { version: 1, revision: 0, fields: [], detailsMoved: true };
    throw new ApiError(
      422,
      "invalid_project_metadata",
      "Project metadata could not be read. The existing file has been preserved.",
    );
  }
}

export type ProjectFieldsValidator = (before: ProjectField[], after: ProjectField[]) => Promise<void>;

export async function updateProjectDetails(
  root: string,
  input: unknown,
  validate?: ProjectFieldsValidator,
): Promise<ProjectDetails> {
  const parsed = patchSchema.safeParse(input);
  if (!parsed.success)
    throw new ApiError(
      400,
      "invalid_project_metadata",
      parsed.error.issues[0]?.message ?? "Invalid project metadata.",
    );
  return writeProjectDetails(root, async (current) => {
    if (parsed.data.revision !== current.revision) {
      throw new ApiError(
        409,
        "project_changed",
        "This project changed in another window. Reload before saving.",
      );
    }
    await validate?.(current.fields, parsed.data.fields);
    return { ...current, fields: parsed.data.fields };
  });
}

/** The details left once the earlier ones moved (back-office/project-details.ts). Changed meanwhile: `409 project_changed`, and the next pass tries again. */
export function finishProjectDetailsMove(root: string, revision: number, fields: ProjectField[]): Promise<ProjectDetails> {
  return writeProjectDetails(root, (current) => {
    if (current.revision !== revision) throw new ApiError(409, "project_changed", "This project changed in another window. Reload before saving.");
    return { ...current, fields, detailsMoved: true };
  });
}

export async function updateProjectPersonalization(root: string, input: unknown): Promise<ProjectDetails> {
  const parsed = z.object({
    revision: z.number().int().nonnegative(),
    customInstructions: z.string().max(MAX_CUSTOM_INSTRUCTIONS_LENGTH),
  }).strict().safeParse(input);
  if (!parsed.success) throw new ApiError(400, "invalid_personalization", "Provide the current revision and a prompt of 12000 characters or fewer.");
  return writeProjectDetails(root, (current) => {
    if (parsed.data.revision !== current.revision)
      throw new ApiError(409, "project_changed", "This project changed. Reload before saving.");
    return { ...current, personalizationPrompt: parsed.data.customInstructions.trim() };
  });
}

/** Agents may fill discovered fields without replacing the user's schema. */
export async function updateProjectFieldValues(root: string, input: unknown, validate?: ProjectFieldsValidator): Promise<ProjectDetails> {
  const parsed = z.object({
    revision: z.number().int().nonnegative(),
    values: z.record(z.string(), projectFieldValueSchema),
  }).strict().safeParse(input);
  if (!parsed.success) throw new ApiError(400, "invalid_project_metadata", "Provide the current revision and values keyed by existing field IDs.");
  return writeProjectDetails(root, async (current) => {
    if (parsed.data.revision !== current.revision)
      throw new ApiError(409, "project_changed", "This project changed. Read its metadata again before saving.");
    for (const id of Object.keys(parsed.data.values)) {
      if (!current.fields.some((field) => field.id === id))
        throw new ApiError(400, "unknown_project_field", `Unknown metadata field: ${id}. Read the project's fields first.`);
    }
    const fields = projectFieldsSchema.safeParse(current.fields.map((field) =>
      Object.hasOwn(parsed.data.values, field.id) ? { ...field, value: parsed.data.values[field.id] } : field,
    ));
    if (!fields.success) throw new ApiError(400, "invalid_project_metadata", fields.error.issues[0]?.message ?? "Invalid field value.");
    await validate?.(current.fields, fields.data);
    return { ...current, fields: fields.data };
  });
}

/**
 * Record (or clear) the firm's id for the project, beside its details. The
 * firm's id is the project's own id too; cleared with `renew`, the project
 * becomes another one (a colleague's copy kept as their own project).
 */
export async function setProjectSyncId(root: string, syncProjectId: string | null, renew = false): Promise<ProjectDetails> {
  return writeProjectDetails(root, (current) =>
    syncProjectId === null
      ? { ...current, syncProjectId: undefined, ...(renew ? { projectId: randomUUID() } : {}) }
      : { ...current, syncProjectId, projectId: syncProjectId },
  );
}

/** The project's one id (ProjectDetails.projectId), given once: the firm's id when it has one already. */
export async function ensureProjectId(root: string, id?: string): Promise<ProjectDetails> {
  const current = await readProjectDetails(root);
  if (current.projectId && (!id || current.projectId === id)) return current;
  // Its details are as they were: a project without saved details still shows the current defaults (revision 0).
  return writeProjectDetails(root, (latest) => latest.projectId && (!id || latest.projectId === id) ? latest
    : { ...latest, projectId: id ?? latest.syncProjectId ?? randomUUID() }, false);
}

/** Back Office fields into this directory that name a type by an old id name it by its new one (followObjectMoves). */
export async function renameProjectFieldObjects(root: string, directoryId: string, renames: Readonly<Record<string, string>>) {
  const rename = (field: ProjectField): ProjectField => field.type === "backoffice" && field.value?.directoryId === directoryId && Object.hasOwn(renames, field.objectId)
    ? { ...field, objectId: renames[field.objectId] } : field;
  if ((await readProjectDetails(root)).fields.every(field => rename(field) === field)) return;
  await writeProjectDetails(root, current => ({ ...current, fields: current.fields.map(rename) }));
}

/** One write at a time per folder, each against the details as they stand. */
async function writeProjectDetails(
  root: string,
  change: (current: ProjectDetails) => ProjectDetails | Promise<ProjectDetails>,
  bump = true,
): Promise<ProjectDetails> {
  let key = resolve(root);
  // Not while its storage moves: written once the move let go (it never waits for this write), in its new place.
  for (;;) {
    for (let to = movedTo.get(key); to; to = movedTo.get(key)) key = root = to;
    const held = moving.get(key);
    if (!held) break;
    await held.free;
  }
  const previous = writes.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = await readProjectDetails(root);
      const updated: ProjectDetails = { ...await change(current), version: 1, revision: current.revision + (bump ? 1 : 0) };
      const path = await metadataPath(root, true);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, {
          flag: "wx",
        });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      return updated;
    });
  writes.set(key, next);
  try {
    return await next;
  } finally {
    if (writes.get(key) === next) writes.delete(key);
  }
}

export function defaultProjectRoot(nativeDirectory?: string) {
  const root = process.env.LEGALWORK_PROJECTS_DIR?.trim() || nativeDirectory || join(homedir(), "LegalWork", "Projects");
  if (!isAbsolute(root)) throw new ApiError(400, "invalid_project_location", "The default project location must be an absolute folder. Choose your own folder or update the server setting.");
  return root;
}

/** Reserve a new visible folder; never reuse/overwrite a same-named project. */
export async function createDefaultProjectFolder(
  name: string,
  root = defaultProjectRoot(),
) {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .slice(0, 100)
    .replace(/[. ]+$/g, "");
  const stem =
    !cleaned || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)
      ? `Project-${cleaned || "new"}`
      : cleaned;
  await mkdir(root, { recursive: true });
  for (let index = 0; index < 1000; index++) {
    const path = join(root, index ? `${stem} (${index + 1})` : stem);
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
    }
  }
  throw new ApiError(
    409,
    "project_folder_exists",
    "Choose another project name.",
  );
}

/** Folder references and setup status are project configuration, not documents or LegalMemory. */
export async function updateProjectRemote(root: string, remote: ProjectRemote, revision?: number) {
  const value = projectRemoteSchema.parse(remote);
  return writeProjectDetails(root, (current) => {
    if (revision !== undefined && current.revision !== revision)
      throw new ApiError(409, "project_changed", "This project changed. Reload before saving.");
    return { ...current, remote: value };
  });
}

/** An emptied list is kept, so the next sync tells colleagues the references are gone. */
export async function updateProjectSharedFolders(root: string, change: (folders: ProjectSharedFolder[]) => ProjectSharedFolder[]) {
  return writeProjectDetails(root, (current) => ({ ...current, sharedFolders: z.array(projectSharedFolderSchema).max(30).parse(change(current.sharedFolders ?? [])) }));
}

/** Further folders on this computer stay with this computer's copy of the project; sync never carries them. */
export async function updateProjectLocalFolders(root: string, change: (folders: ProjectLocalFolder[]) => ProjectLocalFolder[] | Promise<ProjectLocalFolder[]>) {
  return writeProjectDetails(root, async (current) => {
    const folders = z.array(projectLocalFolderSchema).max(30, "Connect up to 30 folders.").parse(await change(current.localFolders ?? []));
    return { ...current, localFolders: folders.length ? folders : undefined };
  });
}

/** Shared folders and storage links taken off this computer's copy, by id: they wait for Connect there and never come back by themselves. Only on this computer. */
export async function updateProjectRemovedSharedFolders(root: string, change: (ids: string[]) => string[]) {
  return writeProjectDetails(root, (current) => {
    const ids = [...new Set(change(current.removedSharedFolders ?? []))].slice(-30);
    return { ...current, removedSharedFolders: ids.length ? ids : undefined };
  });
}

/**
 * The project's storage links this computer uses: every one but those taken
 * off here. A folder on a drive or in a sync app opens where this computer
 * has it, through no connector: it is no storage link.
 */
export function projectLinkedFolders(details: Pick<ProjectDetails, "remote" | "removedSharedFolders">): ProjectRemoteFolder[] {
  const removed = new Set(details.removedSharedFolders ?? []);
  return (details.remote?.folders ?? []).filter((folder) => !removed.has(folder.id) && folder.connectionId !== SHARED_FOLDER_CONNECTION);
}

/**
 * A layout 2 project's folder connections, main first. Its connections to
 * connected storage are its storage links too (`remote.folders`, same ids),
 * so the agent's online storage tools reach them as any linked folder.
 */
export async function updateProjectFolders(root: string, change: (folders: ProjectFolder[]) => ProjectFolder[]) {
  return writeProjectDetails(root, (current) => withConnections(current, change(current.folders ?? [])));
}

function withConnections(current: ProjectDetails, input: ProjectFolder[]): ProjectDetails {
  const folders = z.array(projectFolderSchema).max(30, "Connect up to 30 folders.").parse(input);
  const links = folders.flatMap((folder) => folder.remote && folder.remote.connectionId !== SHARED_FOLDER_CONNECTION ? [{ ...folder.remote, id: folder.id }] : []);
  return { ...current, layout: 2, folders, ...(links.length || current.remote ? { remote: { version: 1, folders: links, initialization: current.remote?.initialization ?? "none" } } : {}) };
}

/**
 * A legacy project's record becomes one with folder connections, in one
 * write: its further folders and colleagues' folder references are
 * connections now, kept as they were only in its backup
 * (project-legacy-migration.ts). One that is layout 2 already stays so.
 */
export async function convertProjectToConnections(root: string, folders: ProjectFolder[]) {
  return writeProjectDetails(root, (current) => current.layout === 2 ? current
    : withConnections({ ...current, localFolders: undefined, sharedFolders: undefined }, folders));
}
