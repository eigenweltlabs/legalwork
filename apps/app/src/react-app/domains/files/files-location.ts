/**
 * Where the Files page was last (its `root`, `path` and `view`), kept
 * between visits and restarts: the sidebar's Files goes back there, and to
 * the overview when nothing is kept.
 */
const KEY = "legalwork.files.location";

export function lastFilesLocation(): string {
  try {
    return window.localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function rememberFilesLocation(search: string): void {
  try {
    if (search) window.localStorage.setItem(KEY, search);
    else window.localStorage.removeItem(KEY);
  } catch {
    // Not kept: Files opens on the overview next time.
  }
}
