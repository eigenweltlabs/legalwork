import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { z } from "zod";
import type { ProjectFolderLocation, ProjectNetworkFolder, ProjectRemote, ProjectRemoteFolder } from "@legalwork/types/workspace";
import { folderLocation, networkMounts, type Share } from "./folder-location.js";
import { projectNetworkFolderSchema } from "./project-schema.js";
import { readProjectDetails, updateProjectNetworkFolders } from "./project-store.js";
import { workspaceContentPath } from "./project-storage.js";
import type { WorkspaceInfo } from "./types.js";

/**
 * Network drives in synced projects. A folder on a share is the same folder
 * for every colleague who has that share connected, so a project shares
 * where the folder is (server, share and path), never its files. Another
 * computer connects it again from its own drive letter or mount point.
 */

/** References travel to the firm beside storage links, in the project's remote folders, which carry references only. */
export const NETWORK_FOLDER_CONNECTION = "legalwork:network-folder";
const NAMESPACE = "network:";

type Place = Pick<ProjectNetworkFolder, "server" | "share" | "path">;
type NetworkLocation = Extract<ProjectFolderLocation, { kind: "network" }>;

const segments = (path: string) => path.split(/[\\/]+/).filter(Boolean);
const folded = (path: string) => segments(path).join("/").toLowerCase();
const isAddress = (server: string) => /^[\d.]+$/.test(server) || server.includes(":");

/** The same folder on the same share. A server one computer reaches by its address may be the one another reaches by name. */
export function sameNetworkFolder(a: Place, b: Place): boolean {
  return a.share.toLowerCase() === b.share.toLowerCase() && folded(a.path) === folded(b.path)
    && (a.server.toLowerCase() === b.server.toLowerCase() || isAddress(a.server) || isAddress(b.server));
}

/** One id for one folder on every computer, so the same folder shared from two computers is one reference. */
function referenceId(place: Place): string {
  const hash = createHash("sha256").update(`${place.server.toLowerCase()}\n${place.share.toLowerCase()}\n${folded(place.path)}`).digest("hex");
  const variant = (8 | (parseInt(hash[16], 16) & 3)).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function networkReference(location: NetworkLocation, main: boolean): ProjectNetworkFolder {
  const path = segments(location.path).join("/");
  return { id: referenceId({ ...location, path }), main, server: location.server, share: location.share, path, name: (segments(path).at(-1) ?? location.share).slice(0, 255) };
}

/** The share as people type it: \\server\share\path on Windows, smb://server/share/path elsewhere, server:/export/path for NFS. */
export function networkAddress(place: Place, platform: NodeJS.Platform = process.platform): string {
  const rest = segments(place.path);
  if (place.share.startsWith("/")) return `${place.server}:${[place.share.replace(/\/+$/, ""), ...rest].join("/")}`;
  return platform === "win32" ? `\\\\${[place.server, place.share, ...rest].join("\\")}` : `smb://${[place.server, place.share, ...rest].join("/")}`;
}

export function toRemoteFolder(folder: ProjectNetworkFolder): ProjectRemoteFolder {
  return {
    id: folder.id,
    connectionId: NETWORK_FOLDER_CONNECTION,
    connectionName: "Network drive",
    connectionFingerprint: createHash("sha256").update(`network:${folder.server.toLowerCase()}/${folder.share.toLowerCase()}`).digest("hex"),
    folder: { path: folder.path, name: folder.name, id: folder.main ? "main" : "folder", namespace: NAMESPACE + JSON.stringify([folder.server, folder.share]) },
  };
}

function fromRemoteFolder(folder: ProjectRemoteFolder): ProjectNetworkFolder[] {
  try {
    const [server, share] = z.tuple([z.string(), z.string()]).parse(JSON.parse(folder.folder.namespace?.slice(NAMESPACE.length) ?? ""));
    return [projectNetworkFolderSchema.parse({ id: folder.id, main: folder.folder.id === "main", server, share, path: folder.folder.path, name: folder.folder.name })];
  } catch {
    // A reference a newer app wrote differently: never a storage link either.
    return [];
  }
}

/** What the firm keeps in one list, apart again: storage links stay the project's remote folders, network references go beside them. */
export function splitProjectRemote(remote: ProjectRemote): { remote: ProjectRemote; network: ProjectNetworkFolder[] } {
  const network = remote.folders.filter((folder) => folder.connectionId === NETWORK_FOLDER_CONNECTION);
  return {
    remote: { ...remote, folders: remote.folders.filter((folder) => folder.connectionId !== NETWORK_FOLDER_CONNECTION) },
    network: network.flatMap(fromRemoteFolder),
  };
}

/** The list the firm keeps. A project that never had network references goes up as before; an emptied list goes up empty. */
export function joinProjectRemote(remote: ProjectRemote | undefined, network: ProjectNetworkFolder[] | undefined): ProjectRemote | undefined {
  if (!network) return remote;
  const base: ProjectRemote = remote ?? { version: 1, folders: [], initialization: "none" };
  const storage = base.folders.filter((folder) => folder.connectionId !== NETWORK_FOLDER_CONNECTION);
  return { ...base, folders: [...storage, ...network.slice(0, Math.max(0, 30 - storage.length)).map(toRemoteFolder)] };
}

/**
 * The project's own folders on network drives join its shared references:
 * its project folder and the further folders connected to it. `removed`, a
 * folder just disconnected here, leaves them. References from colleagues
 * stay. Whether the references changed.
 */
export async function shareNetworkFolders(workspace: WorkspaceInfo, removed?: string): Promise<boolean> {
  const details = await readProjectDetails(workspace.path);
  const current = details.networkFolders ?? [];
  const [main, gone, ...connected] = await Promise.all([workspaceContentPath(workspace), removed, ...(details.localFolders ?? []).map((folder) => folder.path)]
    .map((path) => path ? folderLocation(path) : undefined));
  const next = current.filter((folder) => !(gone?.kind === "network" && !folder.main && sameNetworkFolder(folder, gone)));
  const own = [main, ...connected].flatMap((location, index) => location?.kind === "network" ? [networkReference(location, index === 0)] : []);
  for (const folder of own) if (!next.some((item) => sameNetworkFolder(item, folder))) next.push(folder);
  if (JSON.stringify(next) === JSON.stringify(current)) return false;
  await updateProjectNetworkFolders(workspace.path, () => next);
  return true;
}

/** Where a computer with these shares connected has the folder: under a drive letter or mount point, or at the share's own address on Windows. */
export function networkFolderCandidates(folder: Place, mounts: { share: Share; root: string }[], platform: NodeJS.Platform = process.platform): string[] {
  const paths = platform === "win32" ? win32 : posix;
  const wanted = segments(folder.path);
  const candidates = mounts.flatMap(({ share, root }) => {
    const base = segments(share.path);
    if (!sameNetworkFolder({ ...share, path: "" }, { ...folder, path: "" }) || base.length > wanted.length) return [];
    if (base.some((part, index) => part.toLowerCase() !== wanted[index].toLowerCase())) return [];
    return [paths.join(root, ...wanted.slice(base.length))];
  });
  if (platform === "win32" && !folder.share.startsWith("/")) candidates.push(`\\\\${[folder.server, folder.share, ...wanted].join("\\")}`);
  return candidates;
}

/** The folder on this computer, when its share is connected here now. */
export async function findNetworkFolder(folder: Place, mounts?: { share: Share; root: string }[]): Promise<string | undefined> {
  for (const candidate of networkFolderCandidates(folder, mounts ?? await networkMounts())) {
    if (await stat(candidate).then((info) => info.isDirectory(), () => false)) return candidate;
  }
  return undefined;
}

/**
 * Where a colleague's copy of the project has its documents: the connected
 * folder that opens the shared project folder, unless this computer's own
 * project folder is that folder already.
 */
export async function sharedDocumentsFolder(workspace: WorkspaceInfo, details: { networkFolders?: ProjectNetworkFolder[]; localFolders?: { path: string }[] }): Promise<string | undefined> {
  const main = details.networkFolders?.find((folder) => folder.main);
  if (!main || !details.localFolders?.length) return undefined;
  const own = await folderLocation(workspaceContentPath(workspace));
  if (own.kind === "network" && sameNetworkFolder(own, main)) return undefined;
  for (const folder of details.localFolders) {
    const location = await folderLocation(folder.path);
    if (location.kind === "network" && sameNetworkFolder(location, main)) return folder.path;
  }
  return undefined;
}
