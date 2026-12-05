import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { WikiRegistration } from "@legalwork/types/wiki";
import { ApiError } from "../errors.js";
import type { WorkspaceInfo } from "../types.js";
import { cachedCanonicalPath } from "../canonical-path-cache.js";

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
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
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
    .map(path => cachedCanonicalPath("folder", path, canonicalFolderPath)));
  for (const wiki of wikis) {
    const root = await cachedCanonicalPath("folder", wiki.root, canonicalFolderPath);
    if (projectRoots.some((project) => overlaps(root, project))) throw overlapError();
  }
}
export async function assertProjectFolderIndependent(path: string, wikis: WikiRegistration[]): Promise<void> {
  const root = await canonicalFolderPath(path);
  for (const wiki of wikis) if (overlaps(root, await canonicalFolderPath(wiki.root))) throw overlapError();
}
