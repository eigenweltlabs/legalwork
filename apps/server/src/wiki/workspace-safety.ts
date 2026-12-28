import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { WikiRegistration } from "@legalwork/types/wiki";
import { ApiError } from "../errors.js";
import type { WorkspaceInfo } from "../types.js";
import { cachedCanonicalPath } from "../canonical-path-cache.js";
import { pathKeyWithin, projectPathKey } from "../workspace-path-match.js";

/** Also canonicalize folders not yet created, including symlinks in existing parents. */
export async function canonicalFolderPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try { return await realpath(absolute); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(await canonicalFolderPath(parent), basename(absolute));
  }
}

const RECHECK_MS = 10_000;
const unreachable = new Set<string>();
let recheck: ReturnType<typeof setTimeout> | undefined;
/** The real folder. While its drive cannot be reached it serves no files, so its path as written is
 * compared instead, and the drive is asked again in the background: requests do not wait for it. */
async function comparedFolderPath(path: string): Promise<string> {
  if (!unreachable.has(path)) {
    try { return await cachedCanonicalPath("folder", path, canonicalFolderPath); }
    catch {
      unreachable.add(path);
      recheck ??= setTimeout(recheckUnreachableFolders, RECHECK_MS).unref();
    }
  }
  return resolve(path);
}
/** One folder at a time: a lookup holds one of Node's few file threads until the drive gives up. */
export async function recheckUnreachableFolders(): Promise<void> {
  for (const path of unreachable) await cachedCanonicalPath("folder", path, canonicalFolderPath).then(() => unreachable.delete(path), () => {});
  clearTimeout(recheck);
  recheck = unreachable.size ? setTimeout(recheckUnreachableFolders, RECHECK_MS).unref() : undefined;
}
/** Windows paths as written can differ in letter case and still be the same folder. */
function overlaps(a: string, b: string): boolean {
  const left = projectPathKey(a), right = projectPathKey(b);
  return pathKeyWithin(left, right) || pathKeyWithin(right, left);
}
function overlapError(): ApiError {
  return new ApiError(409, "wiki_workspace_overlap", "Choose separate wiki and project folders so project file access cannot bypass wiki permissions.");
}
export async function assertWikiFoldersIndependent(wikis: WikiRegistration[], workspaces: WorkspaceInfo[]): Promise<void> {
  if (wikis.length === 0) return;
  const wikiWorkspaceIds = new Set(wikis.map((wiki) => wiki.workspaceId));
  // Checked on every project request: reuse recent answers instead of two
  // filesystem lookups per registered project per request, and resolve the
  // uncached ones concurrently rather than one after another.
  const projectRoots = await Promise.all(workspaces
    .filter(workspace => workspace.workspaceType === "local" && workspace.path && !(workspace.preset === "wiki" && wikiWorkspaceIds.has(workspace.id)))
    .flatMap(workspace => [workspace.path, ...(workspace.contentPath ? [workspace.contentPath] : [])])
    .map(comparedFolderPath));
  for (const wiki of wikis) {
    const root = await comparedFolderPath(wiki.root);
    if (projectRoots.some((project) => overlaps(root, project))) throw overlapError();
  }
}
export async function assertProjectFolderIndependent(path: string, wikis: WikiRegistration[]): Promise<void> {
  const root = await canonicalFolderPath(path);
  for (const wiki of wikis) if (overlaps(root, await canonicalFolderPath(wiki.root))) throw overlapError();
}
