import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { z } from "zod";
import type { FolderLink } from "@legalwork/types/file-storage";
import { folderLinkSchema } from "./file-storage/schema.js";
import type { ProjectFolderLocation, ProjectRemote, ProjectRemoteFolder, ProjectSharedFolder } from "@legalwork/types/workspace";
import { cloudPlace, cloudRoots, isLegalStorageMount, type CloudRoot } from "./cloud-folder.js";
import { folderLocation, networkMounts, type Share } from "./folder-location.js";
import { windowsNative } from "./windows-native/index.js";
import { projectSharedFolderSchema, SHARED_FOLDER_CONNECTION } from "./project-schema.js";
import { readProjectDetails, updateProjectSharedFolders } from "./project-store.js";
import { workspaceContentPath } from "./project-storage.js";
import type { WorkspaceInfo } from "./types.js";

/**
 * Folders that something other than LegalWork syncs, in synced projects: a
 * folder on a network drive, or in a cloud service's sync app (Google Drive,
 * OneDrive, SharePoint, Dropbox…). Every colleague who has that drive or
 * service on their computer has the same folder, so a project shares where
 * the folder is, never its files. Another computer finds it again under its
 * own drive letter, mount point or sync folder.
 */

/** References travel to the firm beside storage links, in the project's remote folders, which carry references only. */
export { SHARED_FOLDER_CONNECTION };
const NAMESPACE = "shared:";

type NetworkPlace = { server: string; share: string; path: string };
export type Places = { mounts: { share: Share; root: string }[]; clouds: CloudRoot[] };

const segments = (path: string) => path.split(/[\\/]+/).filter(Boolean);
const folded = (path: string) => segments(path).join("/").toLowerCase();
const isAddress = (server: string) => /^[\d.]+$/.test(server) || server.includes(":");
// Shared folders can also be found by a shortcut or a marker. Exclude our
// own mount before offering a match, probing a marker or connecting it.
async function isSharedDirectory(path: string) {
  if (isLegalStorageMount(path)) return false;
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) return false;
  if (process.platform !== "darwin" && process.platform !== "win32") return true;
  // Resolve only actual matches. A parent anywhere in the path can be a link.
  const target = await realpath(path).catch(() => null);
  return target !== null && !isLegalStorageMount(target);
}

/** OneDrive and SharePoint are one service here: Windows names a synced SharePoint library OneDrive's. */
const serviceFamily = (service: string) => /^(onedrive|sharepoint)$/i.test(service) ? "microsoft" : service.toLowerCase();
export const sameService = (a: string, b: string) => serviceFamily(a) === serviceFamily(b);

/** Google Drive's folder of shared drives, as Drive for desktop names it in its languages. */
const SHARED_DRIVES = /^(shared drives|geteilte ablagen|drive partagés|unidades compartidas|drive condivisi|gedeelde drives)$/i;
const isGoogleDrive = (service: string) => service === "Google Drive";
/**
 * The path that names a folder inside a service. Google Drive's top folder
 * (My Drive, Shared drives…) is named in each computer's language, so a
 * folder in Google Drive is named by the path below it.
 */
const pathInService = (service: string | undefined, path: string) => service && isGoogleDrive(service) && segments(path).length > 1 ? segments(path).slice(1).join("/") : path;

/** The same folder on the same share. A server one computer reaches by its address may be the one another reaches by name. */
export function sameNetworkFolder(a: NetworkPlace, b: NetworkPlace): boolean {
  return a.share.toLowerCase() === b.share.toLowerCase() && folded(a.path) === folded(b.path)
    && (a.server.toLowerCase() === b.server.toLowerCase() || isAddress(a.server) || isAddress(b.server));
}

/** One path ends with the other: a sync app may start its folder one level deeper on another computer (a SharePoint library on Windows). */
function samePathEnd(a: string, b: string): boolean {
  const [long, short] = segments(a).length >= segments(b).length ? [segments(a), segments(b)] : [segments(b), segments(a)];
  return short.length > 0 && short.every((part, index) => part.toLowerCase() === long[long.length - short.length + index].toLowerCase());
}

/** Whether a location (a folder on this computer) or another reference is this shared folder. */
export function sameSharedFolder(folder: ProjectSharedFolder, other: ProjectSharedFolder | ProjectFolderLocation): boolean {
  if (folder.kind === "network") return other.kind === "network" && sameNetworkFolder(folder, other);
  if (other.kind !== "cloud" || other.path === undefined || !other.service || !sameService(folder.service, other.service)) return false;
  return samePathEnd(pathInService(folder.service, folder.path), pathInService(other.service, other.path));
}

/** One id for one folder on every computer, so the same folder shared from two computers is one reference. */
function referenceId(key: string): string {
  const hash = createHash("sha256").update(key).digest("hex");
  const variant = (8 | (parseInt(hash[16], 16) & 3)).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** The reference a folder on this computer shares, when it is on a network drive or at a known place in a cloud service. */
export function sharedReference(location: ProjectFolderLocation, main: boolean): ProjectSharedFolder | undefined {
  if (location.kind === "network") {
    const path = segments(location.path).join("/");
    return { kind: "network", id: referenceId(`${location.server.toLowerCase()}\n${location.share.toLowerCase()}\n${folded(path)}`), main,
      server: location.server, share: location.share, path, name: (segments(path).at(-1) ?? location.share).slice(0, 255) };
  }
  // A whole sync folder names nothing a colleague can find again.
  if (location.kind !== "cloud" || !location.service || !location.path || !segments(location.path).length) return undefined;
  const path = segments(location.path).join("/");
  return { kind: "cloud", id: referenceId(`cloud\n${folded(path)}`), main, service: location.service, path, name: (segments(path).at(-1) ?? path).slice(0, 255) };
}

/** The share as people type it: \\server\share\path on Windows, smb://server/share/path elsewhere, server:/export/path for NFS. */
export function networkAddress(place: NetworkPlace, platform: NodeJS.Platform = process.platform): string {
  const rest = segments(place.path);
  if (place.share.startsWith("/")) return `${place.server}:${[place.share.replace(/\/+$/, ""), ...rest].join("/")}`;
  return platform === "win32" ? `\\\\${[place.server, place.share, ...rest].join("\\")}` : `smb://${[place.server, place.share, ...rest].join("/")}`;
}

/** Where people find the folder: its share address, or its service and path, such as "Google Drive › Shared drives/Mandate/Acme". */
export function sharedAddress(folder: ProjectSharedFolder, platform: NodeJS.Platform = process.platform): string {
  return folder.kind === "network" ? networkAddress(folder, platform) : `${folder.service} › ${folder.path}`;
}

/**
 * Whether a folder found at the reference's place is surely the same folder.
 * A share and a firm-wide cloud area (a SharePoint library, a Google shared
 * drive) look the same for everyone; a personal area (My Drive, a personal
 * OneDrive, iCloud) can hold someone else's folder of the same name.
 */
export function certainPlace(folder: ProjectSharedFolder | ProjectFolderLocation): boolean {
  if (folder.kind === "network") return true;
  const parts = segments(folder.kind === "cloud" ? folder.path ?? "" : "");
  return folder.kind === "cloud" && (folder.service === "SharePoint" || (parts.length > 1 && SHARED_DRIVES.test(parts[0])));
}

export function toRemoteFolder(folder: ProjectSharedFolder): ProjectRemoteFolder {
  const place = folder.kind === "network" ? { kind: folder.kind, server: folder.server, share: folder.share } : { kind: folder.kind, service: folder.service };
  const source = folder.kind === "network" ? `network:${folder.server.toLowerCase()}/${folder.share.toLowerCase()}` : `cloud:${folder.service.toLowerCase()}`;
  return {
    id: folder.id,
    connectionId: SHARED_FOLDER_CONNECTION,
    connectionName: folder.kind === "network" ? "Network drive" : folder.service,
    connectionFingerprint: createHash("sha256").update(source).digest("hex"),
    folder: { path: folder.path, name: folder.name, id: folder.main ? "main" : "folder", namespace: NAMESPACE + JSON.stringify(place) },
  };
}

const placeSchema = z.union([
  z.object({ kind: z.literal("network"), server: z.string(), share: z.string() }).strict(),
  z.object({ kind: z.literal("cloud"), service: z.string() }).strict(),
]);

function fromRemoteFolder(folder: ProjectRemoteFolder): ProjectSharedFolder[] {
  try {
    const place = placeSchema.parse(JSON.parse(folder.folder.namespace?.slice(NAMESPACE.length) ?? ""));
    return [projectSharedFolderSchema.parse({ ...place, id: folder.id, main: folder.folder.id === "main", path: folder.folder.path, name: folder.folder.name })];
  } catch {
    // A reference a newer app wrote differently: never a storage link either.
    return [];
  }
}

/** Whether a project's cloud connection is such a reference, not a connected storage's folder. */
export function isSharedFolderRemote(remote: ProjectRemoteFolder | undefined): remote is ProjectRemoteFolder {
  return remote?.connectionId === SHARED_FOLDER_CONNECTION;
}

/** The reference a project's connection carries, when it is one. */
export function sharedFolderOf(remote: ProjectRemoteFolder | undefined): ProjectSharedFolder | undefined {
  return isSharedFolderRemote(remote) ? fromRemoteFolder(remote)[0] : undefined;
}

/**
 * A project's folder on this computer as colleagues find it again: on a
 * network drive or inside a sync app's folder (Nextcloud, OneDrive…), by the
 * connection's own id. None for a folder only here or a whole sync folder.
 */
export async function driveReference(path: string, id: string, main: boolean): Promise<ProjectSharedFolder | undefined> {
  const reference = sharedReference(await folderLocation(path), main);
  return reference && { ...reference, id };
}

/** What the firm keeps in one list, apart again: storage links stay the project's remote folders, shared folders go beside them. */
export function splitProjectRemote(remote: ProjectRemote): { remote: ProjectRemote; shared: ProjectSharedFolder[] } {
  return {
    remote: { ...remote, folders: remote.folders.filter((folder) => folder.connectionId !== SHARED_FOLDER_CONNECTION) },
    shared: remote.folders.filter((folder) => folder.connectionId === SHARED_FOLDER_CONNECTION).flatMap(fromRemoteFolder),
  };
}

/** The list the firm keeps. A project that never had shared folders goes up as before; an emptied list goes up empty. */
export function joinProjectRemote(remote: ProjectRemote | undefined, shared: ProjectSharedFolder[] | undefined): ProjectRemote | undefined {
  if (!shared) return remote;
  const base: ProjectRemote = remote ?? { version: 1, folders: [], initialization: "none" };
  const storage = base.folders.filter((folder) => folder.connectionId !== SHARED_FOLDER_CONNECTION);
  return { ...base, folders: [...storage, ...shared.slice(0, Math.max(0, 30 - storage.length)).map(toRemoteFolder)] };
}

/**
 * The project's own folders on network drives and in cloud services join its
 * shared folders: its project folder and the further folders connected to
 * it. `removed`, a folder just disconnected here, leaves them. Folders from
 * colleagues stay. Whether the shared folders changed.
 */
export async function shareProjectFolders(workspace: WorkspaceInfo, removed?: string): Promise<boolean> {
  const details = await readProjectDetails(workspace.path);
  const current = details.sharedFolders ?? [];
  const [main, gone, ...connected] = await Promise.all([workspaceContentPath(workspace), removed, ...(details.localFolders ?? []).map((folder) => folder.path)]
    .map((path) => path ? folderLocation(path) : undefined));
  const next = current.filter((folder) => !(gone && !folder.main && sameSharedFolder(folder, gone)));
  const own = [main, ...connected].flatMap((location, index) => {
    const reference = location && sharedReference(location, index === 0);
    return reference ? [reference] : [];
  });
  for (const folder of own) if (!next.some((item) => sameSharedFolder(item, folder))) next.push(folder);
  if (JSON.stringify(next) === JSON.stringify(current)) return false;
  await updateProjectSharedFolders(workspace.path, () => next);
  return true;
}

/** Where a computer with these drives and sync apps would have the folder. */
export function sharedFolderCandidates(folder: ProjectSharedFolder, places: Places, platform: NodeJS.Platform = process.platform): string[] {
  const paths = platform === "win32" ? win32 : posix;
  const wanted = segments(folder.path);
  if (folder.kind === "cloud") {
    // The path inside the service is the same everywhere; a sync app may start at its first folder (one SharePoint library).
    return places.clouds.filter(({ service }) => sameService(service, folder.service)).flatMap(({ root, path }) => path
      // A folder synced on its own holds only what is inside it.
      ? wanted[0]?.toLowerCase() === path.toLowerCase() ? [paths.join(root, ...wanted.slice(1))] : []
      : [paths.join(root, ...wanted), ...(wanted.length > 1 && paths.basename(root).toLowerCase() === wanted[0].toLowerCase() ? [paths.join(root, ...wanted.slice(1))] : [])]);
  }
  const candidates = places.mounts.flatMap(({ share, root }) => {
    const base = segments(share.path);
    if (!sameNetworkFolder({ ...share, path: "" }, { ...folder, path: "" }) || base.length > wanted.length) return [];
    if (base.some((part, index) => part.toLowerCase() !== wanted[index].toLowerCase())) return [];
    return [paths.join(root, ...wanted.slice(base.length))];
  });
  if (platform === "win32" && !folder.share.startsWith("/")) candidates.push(`\\\\${[folder.server, folder.share, ...wanted].join("\\")}`);
  return candidates;
}

/** The drives and sync apps this computer has now. */
export async function sharedPlaces(): Promise<Places> {
  const [mounts, clouds] = await Promise.all([networkMounts(), cloudRoots().catch(() => [])]);
  return { mounts, clouds };
}

/** Where the folder may be here, Google Drive's top folder in this computer's language too. Names of top folders only, never documents. */
async function candidatesOf(folder: ProjectSharedFolder, places: Places): Promise<string[]> {
  const candidates = sharedFolderCandidates(folder, places);
  const [top, ...rest] = segments(folder.path);
  if (folder.kind === "cloud" && isGoogleDrive(folder.service) && rest.length) {
    for (const { root, service } of places.clouds) {
      if (!sameService(service, folder.service)) continue;
      for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory() && entry.name.toLowerCase() !== top.toLowerCase()) candidates.push(join(root, entry.name, ...rest));
      }
    }
  }
  return [...new Set(candidates)];
}

/** The folder on this computer, when its drive is connected or its sync app has it here now. */
export async function findSharedFolder(folder: ProjectSharedFolder, places?: Places): Promise<string | undefined> {
  for (const candidate of await candidatesOf(folder, places ?? await sharedPlaces())) {
    if (await isSharedDirectory(candidate)) return candidate;
  }
  return undefined;
}

/**
 * A shared folder's marker: a small hidden file LegalWork writes into a
 * folder shared from a drive or sync app, naming the connections it is. The
 * drive or sync app carries it to every colleague, so their computers know
 * the folder for sure, wherever it is there and whatever its top folders are
 * called. Not a document: never synced as one (hidden), never read as one.
 */
export const FOLDER_MARKER = ".legalwork-folder.json";
// Both legacy record badges and portable connections use this file. Updating either must preserve the other.
const markerSchema = z.object({
  version: z.literal(1).optional(),
  record: folderLinkSchema.optional(),
  connections: z.array(z.string().max(100)).max(200).optional(),
});

async function readMarker(path: string) {
  const data = await readFile(join(path, FOLDER_MARKER), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return markerSchema.parse(data === undefined ? {} : JSON.parse(data));
}

/** The connections a folder's marker names; none without a (readable) marker. */
export async function folderMarker(path: string): Promise<string[]> {
  try {
    return (await readMarker(path)).connections ?? [];
  } catch {
    return [];
  }
}

/**
 * Keeps a folder's marker out of sight in Explorer, where a leading dot does
 * not hide a file. Some sync apps then leave it out (shared-folders docs);
 * colleagues' computers find such a folder by where it is.
 */
export function hideFolderMarker(path: string): void {
  windowsNative()?.setFileHidden(join(path, FOLDER_MARKER), true);
}

/** Marks a folder shared from this computer as the connection's. Best effort: a folder that takes no marker is still found by where it is. */
export async function markSharedFolder(path: string, connectionId: string): Promise<void> {
  const { record, connections = [] } = await readMarker(path);
  if (connections.includes(connectionId)) return hideFolderMarker(path);
  await writeMarker(path, record, [...connections, connectionId].slice(-50));
}

export async function writeRecordMarker(path: string, record: FolderLink | null) {
  const { connections = [] } = await readMarker(path);
  await writeMarker(path, record ?? undefined, connections);
}

async function writeMarker(path: string, record: FolderLink | undefined, connections: string[]) {
  if (!record && !connections.length) return rm(join(path, FOLDER_MARKER), { force: true });
  const marker = {
    ...(record && { version: 1, record }),
    ...(connections.length && { about: "LegalWork recognizes this shared folder on colleagues' computers by this file. Leave it in place.", connections }),
  };
  const temporary = join(path, `${FOLDER_MARKER}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(marker, null, 2)}\n`, { flag: "wx" });
    // The new file replaces a hidden one but comes visible.
    await rename(temporary, join(path, FOLDER_MARKER));
    hideFolderMarker(path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Whether a folder found where the reference points is surely that folder:
 * a share, or a firm-wide cloud area (certainPlace) on this computer too. A
 * personal area may hold someone else's folder of that name.
 */
function certainHere(folder: ProjectSharedFolder, candidate: string, places: Places): boolean {
  if (folder.kind === "network") return true;
  if (!certainPlace(folder)) return false;
  if (!isGoogleDrive(folder.service)) return true;
  const place = cloudPlace(candidate, places.clouds);
  return Boolean(place && certainPlace({ kind: "cloud", ...place }));
}

/**
 * Where this computer has a colleague's folder: `at` when it is surely that
 * folder (its marker names the connection, or it is at a place that is the
 * same for everyone), else `maybe`, a folder to offer that may be it.
 */
export async function locateSharedFolder(
  folder: ProjectSharedFolder,
  places?: Places,
  page?: ReadonlySet<string>,
): Promise<{ at?: string; maybe?: string }> {
  const known = places ?? await sharedPlaces();
  const found: string[] = [];
  // Files already knows which paths are present. Avoid probing unrelated drives for every visible record.
  for (const candidate of await candidatesOf(folder, known)) {
    if ((!page || page.has(candidate)) && await isSharedDirectory(candidate)) found.push(candidate);
  }
  const likely = await likelySharedFolders(folder, known, page);
  for (const candidate of [...found, ...likely]) {
    if ((await folderMarker(candidate)).includes(folder.id)) return { at: candidate };
  }
  const at = found.find((candidate) => certainHere(folder, candidate, known));
  if (at) return { at };
  const maybe = found[0] ?? likely[0];
  return maybe ? { maybe } : {};
}

/**
 * A folder at a shorter end of a cloud reference's path in this computer's
 * folders of the same service: one shared on its own sits at the top of a
 * colleague's Nextcloud, say. Only to offer: it may be another of that name.
 */
export async function likelySharedFolder(folder: ProjectSharedFolder, places?: Places): Promise<string | undefined> {
  return (await likelySharedFolders(folder, places))[0];
}

async function likelySharedFolders(folder: ProjectSharedFolder, places?: Places, page?: ReadonlySet<string>): Promise<string[]> {
  if (folder.kind !== "cloud") return [];
  const wanted = segments(folder.path);
  const roots = (places ?? await sharedPlaces()).clouds.filter((cloud) => sameService(cloud.service, folder.service));
  const found: string[] = [];
  for (let start = 1; start < wanted.length; start++) {
    for (const { root } of roots) {
      const candidate = join(root, ...wanted.slice(start));
      if ((!page || page.has(candidate)) && await isSharedDirectory(candidate)) found.push(candidate);
    }
  }
  return found;
}

/** LegalWork data an older app kept inside the folder. Such a folder is never taken over unasked: registering it would copy that data. */
export async function holdsProjectData(path: string): Promise<boolean> {
  const names = [".opencode", ".legalwork", ".opencode.legalwork-migrated", ".legalwork.legalwork-migrated"];
  return (await Promise.all(names.map((name) => lstat(join(path, name)).then(() => true, () => false)))).some(Boolean);
}

/**
 * The shared project folder of an arriving project, when this computer has
 * it at a place that is surely the same folder: the copy is then made on it.
 */
export async function findSharedProjectFolder(remote: ProjectRemote): Promise<string | undefined> {
  const main = splitProjectRemote(remote).shared.find((folder) => folder.main);
  if (!main || !certainPlace(main)) return undefined;
  const found = await findSharedFolder(main);
  return found && !await holdsProjectData(found) ? found : undefined;
}

/**
 * Where a colleague's copy of the project has its documents: the connected
 * folder that opens the shared project folder, unless this computer's own
 * project folder is that folder already.
 */
export async function sharedDocumentsFolder(workspace: WorkspaceInfo, details: { sharedFolders?: ProjectSharedFolder[]; localFolders?: { path: string }[] }): Promise<string | undefined> {
  const main = details.sharedFolders?.find((folder) => folder.main);
  if (!main || !details.localFolders?.length) return undefined;
  if (sameSharedFolder(main, await folderLocation(workspaceContentPath(workspace)))) return undefined;
  for (const folder of details.localFolders) {
    if (sameSharedFolder(main, await folderLocation(folder.path))) return folder.path;
  }
  return undefined;
}
