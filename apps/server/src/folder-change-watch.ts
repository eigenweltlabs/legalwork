import { watch, type FSWatcher } from "node:fs";
import { sep } from "node:path";

/**
 * The folders a Files panel shows: each listed folder is watched (not its
 * subfolders), so a window hears that it changed instead of re-reading it on
 * a timer. Only the most recently listed folders are kept; an older one is
 * listed again, and so watched again, when a window shows it.
 */
const MAX_FOLDERS = 8;
/** A file written in many chunks announces once, not per chunk. */
const QUIET_MS = 300;

type Watched = { watcher: FSWatcher; timer: ReturnType<typeof setTimeout> | null };
const folders = new Map<string, Watched>();

function forget(path: string) {
  const watched = folders.get(path);
  if (!watched) return;
  folders.delete(path);
  if (watched.timer) clearTimeout(watched.timer);
  watched.watcher.close();
}

/** Watch a folder that was just listed; `changed` runs when an entry in it is added, removed, renamed or written. */
export function watchListedFolder(path: string, changed: () => void): void {
  const known = folders.get(path);
  if (known) {
    // Most recently listed last: the oldest is the first to go.
    folders.delete(path);
    folders.set(path, known);
    return;
  }
  let watcher: FSWatcher;
  try {
    watcher = watch(path, { persistent: false });
  } catch {
    return; // Not watchable here (network drive, permissions): the window refreshes on focus and on its slow fallback.
  }
  const watched: Watched = { watcher, timer: null };
  watcher.on("change", () => {
    watched.timer ??= setTimeout(() => {
      watched.timer = null;
      changed();
    }, QUIET_MS);
  });
  // The folder itself was removed or became unreadable: the next listing watches it again.
  watcher.on("error", () => forget(path));
  folders.set(path, watched);
  for (const oldest of folders.keys()) {
    if (folders.size <= MAX_FOLDERS) break;
    forget(oldest);
  }
}

/** Stop watching these folders and everything below them, before they are moved or deleted (a watched folder stays locked on Windows). */
export function releaseWatchedFolders(paths: string[]): void {
  for (const path of [...folders.keys()]) {
    if (paths.some(target => path === target || path.startsWith(target.endsWith(sep) ? target : `${target}${sep}`))) forget(path);
  }
}

/** Watched folders, oldest first (tests). */
export function watchedFolders(): string[] {
  return [...folders.keys()];
}
