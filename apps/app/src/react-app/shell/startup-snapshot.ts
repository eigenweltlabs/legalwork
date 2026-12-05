import { create } from "zustand";

/**
 * The last known state of Home and the sidebar, saved in this window's
 * localStorage whenever the live project or chat list changes. At the next
 * start it is shown (read-only, marked as not live) until the server answers.
 *
 * Stored: project ids, names and kind (project or wiki); which project was
 * open; per project the ids, titles and last-change times of its newest chats
 * and of pinned chats. Not stored: tokens, server addresses, folder paths,
 * messages, documents or any other content.
 */
export const STARTUP_SNAPSHOT_KEY = "legalwork.startup-snapshot.v1";
const MAX_CHATS_PER_PROJECT = 8;
const MAX_PROJECTS = 200;

export type StartupSnapshotChat = { id: string; title: string; updated: number };
export type StartupSnapshotProject = { id: string; name: string; wiki: boolean; chats: StartupSnapshotChat[] };
/** Texts of the start view in the language in use when it was saved, so the
 * page can draw it before the app (and its translations) has loaded. */
export type StartupSnapshotLabels = { pinned: string; projects: string; recent: string; status: string; projectFallback: string; navigation: string; opensWhenReady: string; opening: string };
export type StartupSnapshot = {
  version: 1; savedAt: number; selectedProjectId: string | null; projects: StartupSnapshotProject[];
  pinnedIds?: string[]; labels?: StartupSnapshotLabels;
};

export type SnapshotSource = {
  workspaces: Array<{ id: string; name: string; wiki: boolean }>;
  sessionsByWorkspaceId: Record<string, Array<{ id: string; title?: string | null; parentID?: string | null; time: { updated: number } }>>;
  selectedWorkspaceId: string | null;
  pinnedIds: ReadonlySet<string>;
  labels?: StartupSnapshotLabels;
  /** Chat title as shown (generated titles replaced), stored so the page shows the same. */
  displayTitle?: (title: string) => string;
};

export function buildStartupSnapshot(source: SnapshotSource, now = Date.now()): StartupSnapshot {
  const title = source.displayTitle ?? ((value: string) => value);
  const projects = source.workspaces.slice(0, MAX_PROJECTS).map(workspace => {
    const roots = (source.sessionsByWorkspaceId[workspace.id] ?? []).filter(session => !session.parentID);
    const newest = [...roots].sort((a, b) => b.time.updated - a.time.updated);
    const chats = newest.filter((session, index) => index < MAX_CHATS_PER_PROJECT || source.pinnedIds.has(session.id));
    return { id: workspace.id, name: workspace.name, wiki: workspace.wiki,
      chats: chats.map(session => ({ id: session.id, title: title(session.title ?? ""), updated: session.time.updated })) };
  });
  const chatIds = new Set(projects.flatMap(project => project.chats.map(chat => chat.id)));
  return {
    version: 1,
    savedAt: now,
    selectedProjectId: source.selectedWorkspaceId || null,
    projects,
    pinnedIds: [...source.pinnedIds].filter(id => chatIds.has(id)),
    ...(source.labels ? { labels: source.labels } : {}),
  };
}

function parseLabels(value: unknown): StartupSnapshotLabels | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { pinned, projects, recent, status, projectFallback, navigation, opensWhenReady, opening } = value;
  if (typeof pinned !== "string" || typeof projects !== "string" || typeof recent !== "string" || typeof status !== "string"
    || typeof projectFallback !== "string" || typeof navigation !== "string" || typeof opensWhenReady !== "string" || typeof opening !== "string") return null;
  return { pinned, projects, recent, status, projectFallback, navigation, opensWhenReady, opening };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChat(value: unknown): StartupSnapshotChat | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.title !== "string" || typeof value.updated !== "number") return null;
  return { id: value.id, title: value.title, updated: value.updated };
}

function parseProject(value: unknown): StartupSnapshotProject | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.name !== "string" || typeof value.wiki !== "boolean" || !Array.isArray(value.chats)) return null;
  const chats = value.chats.map(parseChat);
  if (chats.some(chat => chat === null)) return null;
  return { id: value.id, name: value.name, wiki: value.wiki, chats: chats.filter(chat => chat !== null) };
}

/** A snapshot that is missing, from another version or damaged in any way is
 * ignored as a whole: the app then starts exactly as without one. */
export function parseStartupSnapshot(raw: string | null): StartupSnapshot | null {
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!isRecord(value) || value.version !== 1 || typeof value.savedAt !== "number" || !Array.isArray(value.projects)) return null;
  if (value.selectedProjectId !== null && typeof value.selectedProjectId !== "string") return null;
  const projects = value.projects.map(parseProject);
  if (projects.some(project => project === null) || projects.length === 0) return null;
  const labels = parseLabels(value.labels);
  if (labels === null) return null;
  const pinnedIds = value.pinnedIds;
  if (pinnedIds !== undefined && (!Array.isArray(pinnedIds) || pinnedIds.some(id => typeof id !== "string"))) return null;
  return { version: 1, savedAt: value.savedAt, selectedProjectId: value.selectedProjectId, projects: projects.filter(project => project !== null),
    ...(Array.isArray(pinnedIds) ? { pinnedIds: pinnedIds.filter(id => typeof id === "string") } : {}), ...(labels ? { labels } : {}) };
}

export function readStartupSnapshot(): StartupSnapshot | null {
  try {
    const raw = localStorage.getItem(STARTUP_SNAPSHOT_KEY);
    const snapshot = parseStartupSnapshot(raw);
    if (raw && !snapshot) localStorage.removeItem(STARTUP_SNAPSHOT_KEY);
    return snapshot;
  } catch {
    return null;
  }
}

let lastWrittenContent = "";

/** Writes only when projects or chats changed, not on every refresh. Without
 * projects there is nothing to show: the saved view is removed instead. */
export function writeStartupSnapshot(snapshot: StartupSnapshot) {
  const content = JSON.stringify({ ...snapshot, savedAt: 0 });
  if (content === lastWrittenContent) return;
  try {
    if (snapshot.projects.length) localStorage.setItem(STARTUP_SNAPSHOT_KEY, JSON.stringify(snapshot));
    else localStorage.removeItem(STARTUP_SNAPSHOT_KEY);
    lastWrittenContent = content;
  } catch {
    // Storage full or unavailable: the next start shows the plain start screen.
  }
}

/** What the user clicked in the not-yet-live start screen. Nothing runs then;
 * the app opens it once the live project list confirms it still exists. */
export type StartupIntent = { workspaceId: string; sessionId: string | null };
export const useStartupIntentStore = create<{ intent: StartupIntent | null }>(() => ({ intent: null }));

export function setStartupIntent(intent: StartupIntent) {
  useStartupIntentStore.setState({ intent });
}

/** The page's own start view (public/startup-view.js) is drawn before the app
 * has loaded; the app replaces it once its start screen is on screen, taking
 * over a click made there. */
export const STATIC_START_VIEW_ID = "lw-startup-static";

export function takeOverStaticStartView() {
  const element = document.getElementById(STATIC_START_VIEW_ID);
  if (!element) return;
  const workspaceId = element.dataset.intentWorkspace;
  if (workspaceId) setStartupIntent({ workspaceId, sessionId: element.dataset.intentSession || null });
  element.remove();
}

export function takeStartupIntent(): StartupIntent | null {
  const { intent } = useStartupIntentStore.getState();
  if (intent) useStartupIntentStore.setState({ intent: null });
  return intent;
}
