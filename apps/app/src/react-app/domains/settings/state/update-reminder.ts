const WAITING_KEY = "legalwork.react.updates.waiting";
const INSTALLING_KEY = "legalwork.react.updates.installing";
const DAY_MS = 24 * 60 * 60 * 1_000;

/** A small card after three days, a dialog after a week. Nothing after that: the sidebar card stays. */
export const CARD_REMINDER_AFTER_MS = 3 * DAY_MS;
export const DIALOG_REMINDER_AFTER_MS = 7 * DAY_MS;

export type UpdateReminder = "card" | "dialog";
type WaitingUpdate = {
  /** The version that is running while a newer one waits. */
  installed: string;
  since: number;
  shown: UpdateReminder | "none";
};

function isWaitingUpdate(value: unknown): value is WaitingUpdate {
  return typeof value === "object" && value !== null
    && "installed" in value && typeof value.installed === "string"
    && "since" in value && typeof value.since === "number"
    && "shown" in value && (value.shown === "none" || value.shown === "card" || value.shown === "dialog");
}

// Without browser storage there are no reminders; the sidebar card still shows.
function readWaiting(): WaitingUpdate | null {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(WAITING_KEY) ?? "null");
    return isWaitingUpdate(saved) ? saved : null;
  } catch {
    return null;
  }
}

function store(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { /* See readWaiting. */ }
}

/** Starts the clock when the running version is first known to be outdated. Newer releases do not restart it. */
export function noteWaitingUpdate(installed: string) {
  const current = readWaiting();
  if (current?.installed === installed && current.since <= Date.now()) return;
  store(WAITING_KEY, JSON.stringify({ installed, since: Date.now(), shown: "none" } satisfies WaitingUpdate));
}

export function clearWaitingUpdate() {
  store(WAITING_KEY, null);
}

export function dueReminder(now: number): UpdateReminder | null {
  const waiting = readWaiting();
  if (!waiting) return null;
  const waited = now - waiting.since;
  if (waited >= DIALOG_REMINDER_AFTER_MS) return waiting.shown === "dialog" ? null : "dialog";
  return waited >= CARD_REMINDER_AFTER_MS && waiting.shown === "none" ? "card" : null;
}

export function markReminderShown(shown: UpdateReminder) {
  const waiting = readWaiting();
  if (waiting) store(WAITING_KEY, JSON.stringify({ ...waiting, shown }));
}

/** Remembers the version being installed: still being offered it afterwards means the installation failed. */
export function noteInstalling(version: string | null) {
  store(INSTALLING_KEY, version);
}

export function installationFailed(version: string): boolean {
  try {
    return window.localStorage.getItem(INSTALLING_KEY) === version;
  } catch {
    return false;
  }
}
