import type { SyncResourceKind } from "../access.ts";
import { normalizeProjectPath, scopeAllows, toScope, type ProjectRow } from "../wire.ts";

/** Wikis carry every ordinary file; project-only hidden review data stays project-only. */
export function normalizeResourcePath(input: string, kind: SyncResourceKind): string | null {
  const path = normalizeProjectPath(input);
  return path !== null && (kind === "project" || !path.split("/").some((part) => part.startsWith("."))) ? path : null;
}

export function resourceCarries(resource: ProjectRow, path: string, reviewed: ReadonlySet<string>, attached: ReadonlySet<string>): boolean {
  return resource.kind === "wiki"
    ? normalizeResourcePath(path, "wiki") !== null
    : scopeAllows(toScope(resource.scope), path, reviewed, attached);
}
