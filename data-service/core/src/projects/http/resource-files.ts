import type { SyncResourceKind } from "../access.ts";
import { normalizeProjectPath, scopeAllows, toScope, type ProjectRow } from "../wire.ts";

/** Wikis carry every ordinary file; project-only hidden review data stays project-only. */
export function normalizeResourcePath(input: string, kind: SyncResourceKind): string | null {
  const path = normalizeProjectPath(input);
  if (path === null) return null;
  // A folder's documents are its own files only: its subfolders are folders of their own.
  if (kind === "folder") return path.includes("/") || path.startsWith(".") ? null : path;
  return kind === "project" || !path.split("/").some((part) => part.startsWith(".")) ? path : null;
}

export function resourceCarries(resource: ProjectRow, path: string, reviewed: ReadonlySet<string>, attached: ReadonlySet<string>): boolean {
  return resource.kind === "wiki" || resource.kind === "folder"
    ? normalizeResourcePath(path, resource.kind) !== null
    : scopeAllows(toScope(resource.scope), path, reviewed, attached);
}
