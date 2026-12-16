/**
 * Match an open Office document path to the LegalWork workspace whose folder
 * contains it. Pure and framework-free so it can be unit-tested.
 */

export type WorkspaceLike = { id: string; path?: string | null; contentPath?: string | null };

/**
 * A path in a form that compares equal for the same folder however Windows or
 * macOS spells it: `\\` and `/` are the same separator, case is ignored (drive
 * letters included), repeated and trailing separators are dropped, and the
 * long-path prefix (`\\?\C:\…`, `\\?\UNC\server\share\…`) is removed. A UNC path
 * keeps its leading `//`.
 */
export function comparablePath(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/").replace(/^\/\/[?.]\/(?:unc\/)?/i, (prefix) => (/unc\/$/i.test(prefix) ? "//" : ""));
  const unc = slashed.startsWith("//");
  const collapsed = slashed.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return (unc ? `/${collapsed}` : collapsed).toLowerCase();
}

/**
 * The workspace whose folder contains `docPath` (deepest/most-specific match
 * wins when workspaces nest), compared with `comparablePath`. Returns null for
 * cloud (http) URLs, empty input, remote workspaces without a local path, or
 * no match.
 */
export function matchWorkspaceForDocument<T extends WorkspaceLike>(
  docPath: string | null | undefined,
  workspaces: readonly T[],
): T | null {
  const doc = typeof docPath === "string" ? docPath.trim() : "";
  if (!doc || /^https?:\/\//i.test(doc)) return null;
  const docKey = comparablePath(doc);

  let best: { workspace: T; length: number } | null = null;
  for (const workspace of workspaces) {
    const root = comparablePath(workspace.contentPath || workspace.path || "");
    if (!root) continue;
    if (docKey === root || docKey.startsWith(`${root}/`)) {
      if (!best || root.length > best.length) best = { workspace, length: root.length };
    }
  }
  return best?.workspace ?? null;
}
