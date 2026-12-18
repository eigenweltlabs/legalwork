import type { SyncResourceKind } from "../access.ts";
import { fileCategory, normalizeProjectPath, scopeAllows, toScope, type ProjectRow } from "../wire.ts";

/** Wikis carry every ordinary file; project-only hidden review data stays project-only. */
export function normalizeResourcePath(input: string, kind: SyncResourceKind): string | null {
  const path = normalizeProjectPath(input);
  return path !== null && (kind === "project" || !path.split("/").some((part) => part.startsWith("."))) ? path : null;
}

export function resourceCarries(resource: ProjectRow, path: string, reviewed: ReadonlySet<string>, attached: ReadonlySet<string>): boolean {
  if (resource.kind === "wiki") return normalizeResourcePath(path, "wiki") !== null;
  // A layout 2 project's notes and Tabular Reviews are records, never files (a copy not yet moved would send them).
  if (resource.layout === 2 && (fileCategory(path) === "notes" || fileCategory(path) === "reviews")) return false;
  return scopeAllows(toScope(resource.scope), path, reviewed, attached);
}
