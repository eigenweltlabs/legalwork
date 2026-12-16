import { useEffect } from "react";

/**
 * A document tab that was still opening when the window died (out of memory,
 * a renderer crash) is not opened again at the next start, where it would
 * take the window down again. A tab is marked while its content opens and
 * unmarked once it has stayed open for a while, or when it closes.
 */
const KEY = "legalwork:panel-tabs:opening:v1";
/** Timers do not run while the window is frozen: a tab that froze it stays marked until it is responsive again. */
export const TAB_SETTLED_MS = 10_000;

function read(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

function write(ids: string[]) {
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids));
    else localStorage.removeItem(KEY);
  } catch { /* Without storage nothing is restored either. */ }
}

/** Per storage: read once, when this window restores its tabs, before it marks its own. */
const unfinished = new WeakMap<object, ReadonlySet<string>>();

/** Tabs that were still opening when the previous window ended. */
export function tabsOpeningAtLastExit(): ReadonlySet<string> {
  let storage: object;
  try { storage = localStorage; } catch { return new Set(); }
  let ids = unfinished.get(storage);
  if (!ids) {
    ids = new Set(read());
    unfinished.set(storage, ids);
    write([]);
  }
  return ids;
}

/** Mark the tab while its content opens. */
export function useTabOpenGuard(tabId: string) {
  useEffect(() => {
    tabsOpeningAtLastExit();
    write([...new Set([...read(), tabId])]);
    const settled = () => write(read().filter(id => id !== tabId));
    const timer = setTimeout(settled, TAB_SETTLED_MS);
    return () => { clearTimeout(timer); settled(); };
  }, [tabId]);
}
