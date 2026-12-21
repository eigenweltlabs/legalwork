import { announceSyncChange } from "./app-sync-events.js";
import { syncWork, syncWorkSignal } from "./sync-work.js";
import { scheduleBackOfficeSync, syncBackOffice } from "./back-office/sync.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import {
  recordAddNote,
  recordDeleteAttachment,
  recordIntakeSubmission,
  recordListAttachments,
  recordListNotes,
  recordUploadAttachment,
  requireIntakeClient,
  type IntakeClient,
} from "./eigenwelt-intake.js";
import { backOfficeRoleAllows } from "./back-office/schema.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { ApiError } from "./errors.js";
import { arrivalNotification, noteArrival } from "./task-notifications.js";
import { taskStore, type TaskPartChange, type TaskStore } from "./task-store.js";
import type { ServerConfig } from "./types.js";

/**
 * Tasks are `tasks` records of the Back Office store (docs/back-office.md,
 * "Tasks and calendar entries"). A change made here waits in the record queue
 * and goes with the next record sync; a task's notes and attachments go by the
 * firm's record part routes, from the parts queue of task-store.ts.
 */

/** A task changed here, or the firm said its tasks changed: a record sync soon. */
export function scheduleTaskSync(config: ServerConfig, delay = 1000): void {
  scheduleBackOfficeSync(config, delay);
}

/** A sync now (the Tasks pane's refresh button). */
export async function runTaskSync(config: ServerConfig): Promise<void> {
  await syncBackOffice(config);
  await syncTaskRecords(config);
}

const lastSync = new Map<string, { at: number; error: string | null }>();
const running = new Map<string, Promise<void>>();

/**
 * After a record sync: this computer's own tasks and the old tables' firm
 * tasks go into the firm's directory, texts the firm kept over a change made
 * here become conflicts to decide, arrivals are noted, the parts queue goes
 * up and changed parts come down. One run at a time per computer.
 */
export function syncTaskRecords(config: ServerConfig, options: { complete?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const key = config.configPath ?? "default";
  const signal = syncWorkSignal(config, options.signal);
  // The server's run ended: the next start's first record round.
  if (signal.aborted) return Promise.resolve();
  const current = running.get(key);
  if (current) return current;
  const run = syncTaskRecordsNow(config, options.complete ?? false, signal).finally(() => running.delete(key));
  running.set(key, run);
  return syncWork(config, "tasks", run);
}

async function syncTaskRecordsNow(config: ServerConfig, complete: boolean, signal: AbortSignal): Promise<void> {
  const store = await taskStore(config);
  const scope = store.scope;
  if (scope === "local") return;
  const me = (await readEigenweltConnection(config)).account?.userId ?? null;
  store.clearSignedOut();
  // A task the firm did not deliver is given up only after a whole read.
  const whole = complete && store.records.rebaseState(scope) === null;
  const rejoined = store.rejoinHeld(whole);
  const adopted = store.adoptLocalTasks();
  const migrated = await store.migrateFirm(whole);
  const linked = store.migrateLinks();
  await store.forgetVanished();
  store.noteTextConflicts(store.records.takeTextConflicts(scope));
  for (const { before, task } of store.takeArrivals()) {
    const arrival = arrivalNotification(before, task, me);
    if (arrival) noteArrival(store, task, arrival, arrival === "assigned" ? task.updatedAt : "");
  }
  if (rejoined || adopted || migrated || linked) scheduleBackOfficeSync(config, undefined, signal);
  let error: string | null = null;
  try {
    // The server's run ending ends its requests; the parts left go at the next pass, as they were.
    const client = await firmClient(config, signal);
    if (!signal.aborted) await pushParts(store, client);
    for (const item of store.partsToFetch()) if (!signal.aborted) await fetchParts(store, client, item.taskId, item);
  } catch (caught) {
    if (signal.aborted) return;
    error = caught instanceof Error ? caught.message : "The firm could not be reached.";
  }
  lastSync.set(config.configPath ?? "default", { at: Date.now(), error });
  announceSyncChange(config, "tasks");
}

async function firmClient(config: ServerConfig, signal?: AbortSignal): Promise<IntakeClient> {
  await ensureFreshPlatformToken(config).catch(() => null);
  return { ...requireIntakeClient(await readEigenweltConnection(config)), ...(signal ? { signal } : {}) };
}

/** Refusals the firm will give again: the part goes, and its task says why. */
const REFUSED = [400, 404, 413];

/** This computer's copy of the task says its user may not edit it (a 403 then is the firm's last word). */
function mayNotEdit(store: TaskStore, taskId: string): boolean {
  const record = store.findRecord(taskId);
  return Boolean(record && !backOfficeRoleAllows(store.records.role(store.scope, record, store.directoryActor), "edit"));
}

/**
 * The waiting notes and attachments, oldest first; a task's later parts wait behind one that failed.
 * Nothing goes while the firm's directory may not be synced (they wait for it).
 */
async function pushParts(store: TaskStore, client: IntakeClient): Promise<void> {
  if (!store.records.syncAllowed(store.scope)) return;
  const blocked = new Set<string>();
  for (const part of store.pendingParts(500)) {
    if (blocked.has(part.taskId)) continue;
    // Its record has not reached the firm yet: the next round.
    if (!store.atFirm(part.taskId)) {
      blocked.add(part.taskId);
      continue;
    }
    try {
      await pushPart(store, client, part);
      store.completePart(part);
    } catch (error) {
      // Cut off by the server's run ending: not a failed attempt; it goes as it is at the next pass.
      if (client.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : "The firm did not take this change.";
      if (error instanceof ApiError && (REFUSED.includes(error.status) || (error.status === 403 && mayNotEdit(store, part.taskId)))) {
        store.dropPart(part, message);
        continue;
      }
      // Refused although this copy says the user may edit (sharing not here yet): kept for the next round.
      if (error instanceof ApiError && error.status === 403) {
        store.failPart(part.seq, message);
        blocked.add(part.taskId);
        continue;
      }
      store.failPart(part.seq, message);
      throw error;
    }
  }
}

async function pushPart(store: TaskStore, client: IntakeClient, part: TaskPartChange): Promise<void> {
  if (part.kind === "note") {
    const note = store.note(part.partId);
    if (note) await recordAddNote(client, part.taskId, { id: note.id, body: note.body, createdAt: note.createdAt, source: note.source });
    return;
  }
  if (part.kind === "attachment_add") {
    const attachment = store.getAttachment(part.taskId, part.partId);
    const bytes = attachment ? await store.readAttachment(part.taskId, part.partId) : null;
    if (attachment && bytes) {
      await recordUploadAttachment(client, part.taskId, { id: attachment.id, filename: attachment.filename, contentType: attachment.contentType, bytes });
    }
    return;
  }
  try {
    await recordDeleteAttachment(client, part.taskId, part.partId);
  } catch (error) {
    // Gone at the firm already: done.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}

/** A task's notes, attachment list and intake submission from the firm, as far as asked. */
async function fetchParts(
  store: TaskStore,
  client: IntakeClient,
  taskId: string,
  which: { notes: boolean; attachments: boolean; submission: boolean },
): Promise<void> {
  if (which.notes) store.applyNotes(taskId, await recordListNotes(client, taskId));
  if (which.attachments) await store.applyAttachments(taskId, await recordListAttachments(client, taskId));
  if (which.submission) store.setSubmission(taskId, await recordIntakeSubmission(client, taskId));
}

const refreshedAt = new Map<string, number>();
/** How long a task's parts, once fetched for an opened task, count as fresh. */
const REFRESH_MS = 30_000;

/**
 * The member opened a task: its notes and attachments fresh from the firm,
 * when it is the firm's and the firm answers. The task screen hears of it
 * when something changed.
 */
export function refreshTaskParts(config: ServerConfig, taskId: string, now: number = Date.now()): Promise<void> {
  const signal = syncWorkSignal(config);
  if (signal.aborted) return Promise.resolve();
  return syncWork(config, "a task's notes and attachments", refreshTaskPartsNow(config, taskId, now, signal));
}
async function refreshTaskPartsNow(config: ServerConfig, taskId: string, now: number, signal: AbortSignal): Promise<void> {
  const store = await taskStore(config);
  const key = `${config.configPath ?? "default"}:${store.scope}:${taskId}`;
  if (!store.atFirm(taskId) || now - (refreshedAt.get(key) ?? -Infinity) < REFRESH_MS) return;
  refreshedAt.set(key, now);
  const held = () => JSON.stringify(store.getDetail(taskId));
  const before = held();
  try {
    const submission = store.partsToFetch().find((item) => item.taskId === taskId)?.submission ?? false;
    await fetchParts(store, await firmClient(config, signal), taskId, { notes: true, attachments: true, submission });
  } catch {
    // Offline or refused: what this computer holds is shown.
    return;
  }
  if (held() !== before) announceSyncChange(config, "tasks");
}

/** Before a sign-out takes the firm's records: the waiting parts go up. Answers how many could not. */
export async function uploadTaskParts(config: ServerConfig): Promise<number> {
  const store = await taskStore(config);
  if (store.scope === "local") return 0;
  try {
    await pushParts(store, await firmClient(config));
  } catch {
    // What failed stays queued, and is counted.
  }
  return store.pendingParts(500).length;
}

/** The firm's tasks of `orgId` on this computer, before a sign-out takes them. */
export async function firmTaskIds(config: ServerConfig, orgId: string): Promise<string[]> {
  return (await taskStore(config)).firmTaskIds(orgId);
}

/** The sign-out took the firm's records: their notes, files and notification state go too. */
export async function forgetFirmTasks(config: ServerConfig, orgId: string, taskIds: string[]): Promise<void> {
  await (await taskStore(config)).forgetFirmParts(orgId, taskIds);
  lastSync.delete(config.configPath ?? "default");
}

/** Why tasks are not shared with the firm right now, while signed in to it. */
export type TaskSharingPause = "server_update" | "blocked" | "unavailable";

/** Where the tasks stand against the firm, for the Tasks pane. */
export async function taskSyncStatus(config: ServerConfig) {
  const store = await taskStore(config);
  const connection = await readEigenweltConnection(config);
  const signedIn = Boolean(connection.platformToken) || Boolean(connection.refreshToken);
  const orgId = signedIn ? connection.account?.orgId ?? null : null;
  const last = lastSync.get(config.configPath ?? "default");
  const firm = store.scope !== "local";
  // Signed in, and the tasks stay here: the firm's server has no tasks yet (or a type of the firm's own holds them back), or sync is not available (switched off, no subscription).
  const block = orgId && !firm ? store.firmBlock(orgId) : null;
  const paused: TaskSharingPause | null = !orgId || firm ? null
    : block ? "blocked"
    : store.firmModel(orgId) === "without-tasks" ? "server_update"
    : !store.records.syncAllowed(orgId) || store.records.syncState(orgId).error ? "unavailable" : null;
  return {
    connected: orgId !== null,
    orgId,
    accountUserId: connection.account?.userId ?? null,
    pending: store.pendingCount(),
    lastSyncAt: last?.at ?? null,
    paused,
    blockedBy: block?.plural ?? null,
    error: block
      ? `Your firm's Back Office object “${block.plural}” has an ID that LegalWork needs. Until it is removed, your tasks stay on this computer. Back Office > Data model says what your firm can do.`
      : paused === "server_update"
      ? "Your firm's server needs an update before tasks can be shared. Until then your tasks stay on this computer."
      : paused === "unavailable"
        ? "Sharing tasks with your firm is not available at the moment. Your tasks stay on this computer."
        : (firm ? store.records.syncState(store.scope).error : null) ?? last?.error ?? null,
    // Signed out after a sign-out took the firm's tasks: the pane says so
    // rather than showing a bare empty list. Nothing about the firm is kept.
    signedOut: orgId === null && store.signedOutBefore(),
  };
}
