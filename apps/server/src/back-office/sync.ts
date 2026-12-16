import { isSigningOut, syncDownloadSignal, syncUploadSignal } from "../signout-sync.js";
import { onSyncWorkStop, syncWork, syncWorkSignal } from "../sync-work.js";
import { SyncInbox } from "./sync-inbox.js";
import { scheduleOrgPolicySync } from "../org-policy.js";
import { pullDirectory } from "./paged-sync.js";
import { readableRecordsOf } from "./record-query.js";
import { firmBillingRecords, firmNamesTaken } from "./firm-reads.js";
import { ONLINE_BILLING_OBJECTS, isUnreachable } from "./billing-online.js";
import { bytes, CONTAINER_REQUEST_BYTES, ContainersUnsupported, HELD_BYTES, pullContainers } from "./container-sync.js";
import { createHash, randomUUID } from "node:crypto";
import { applyConfirmedProjectLinks } from "./local-project-links.js";
import { firstSyncBatch, assignLocalRecords, firstSyncStatus, unknownRecords, connectFirstSyncProjects, stageFirstSync } from "./first-sync.js";
import { syncProjectRecords } from "./project-records.js";
import { syncRecordFiles } from "./file-sync.js";
import { backOfficeAccess, refreshBackOfficeActor } from "./access.js";
import { backOfficeStore, existingBackOfficeStore, type BackOfficeStore } from "./store.js";
import { mergePublishModel } from "./publish-model.js";
import {
  BACK_OFFICE_CONTAINER_PROTOCOL,
  BackOfficeRecordSchema,
  backOfficeRecordContainer,
  BackOfficeSnapshotSchema,
  BackOfficeDeltaSchema,
  directoryBuckets,
  directoryBucketHashes,
  expandDirectoryDelta,
  type BackOfficeRecord,
  type BackOfficeSnapshot,
  type BackOfficeActor,
} from "./schema.js";
import { intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { announceSyncChange } from "../app-sync-events.js";
import { ApiError } from "../errors.js";
import { projectSyncStore } from "../project-sync-store.js";
import { acknowledgeFirmDataset, newFirmDataset } from "../firm-dataset.js";
import type { ServerConfig } from "../types.js";
import { syncTaskRecords } from "../task-records.js";
import { syncCalendarRecords } from "../calendar/records.js";
import { syncProjectItemRecords } from "../project-item-records.js";
import { runExternalPasses } from "./external.js";
import { BackOfficeSyncRounds } from "./sync-rounds.js";
import { connectedBackOfficePrincipal, requireBackOfficePrincipal } from "./accounts.js";
import { backOfficeAuthorKey, backOfficeDirectoryKey, backOfficePrincipalKey } from "./principal.js";

const rounds = new BackOfficeSyncRounds(),
  scheduled = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * Firms that answered protocol 2 as a bad request (a firm server from before it), or whose
 * containers do not fit a request: protocol 1 until then. Kept in memory, so an app start asks again.
 */
const protocolOne = new Map<string, number>();
const PROTOCOL_RETRY_MS = 24 * 60 * 60_000;
const containersFor = (firm: string) => (protocolOne.get(firm) ?? 0) <= Date.now();
/** Protocol 2: what this computer holds, when it fits a request with room for changes; null otherwise. */
function heldFor(store: BackOfficeStore, scope: string, actor: BackOfficeActor, firm: string) {
  const held = store.heldContainers(scope, actor) ?? [];
  if (bytes(held) <= HELD_BYTES) return held;
  protocolOne.set(firm, Date.now() + PROTOCOL_RETRY_MS);
  return null;
}
/** Back to `batch` what does not fit one request beside `held` (at least one change goes). */
function fitChanges(chunk: unknown[], batch: unknown[], held: unknown) {
  let size = bytes(held) + bytes(chunk);
  while (chunk.length > 1 && size > CONTAINER_REQUEST_BYTES) {
    const last = chunk.pop();
    batch.unshift(last);
    size -= bytes(last) + 1;
  }
  return size <= CONTAINER_REQUEST_BYTES;
}
export async function backOfficePlatform(
  config: ServerConfig,
  changes: unknown[] = [],
  expectedPrincipal?: string,
  baseline?: BackOfficeRecord[],
): Promise<BackOfficeSnapshot> {
  const principal = expectedPrincipal ?? await connectedBackOfficePrincipal(config);
  if (!principal) throw new ApiError(403, "back_office_firm", "Sign in to your firm to open team records.");
  await ensureFreshPlatformToken(config);
  const client = requireIntakeClient(await requireBackOfficePrincipal(config, principal));
  const buckets = baseline && directoryBuckets(baseline);
  const response = await intakeRequest(client, "POST", "/api/back-office", {
    protocol: 1, orderedListFields: true, readOnlyFieldPreviews: true, changes, cursor: 0,
    recordBuckets: buckets && directoryBucketHashes(buckets, text => createHash("sha256").update(text).digest("hex")),
  });
  const snapshot = buckets && response && typeof response === "object" && "recordDelta" in response
    ? expandDirectoryDelta(buckets, BackOfficeDeltaSchema.parse(response))
    : BackOfficeSnapshotSchema.parse(response);
  await requireBackOfficePrincipal(config, principal);
  return snapshot;
}
/**
 * A sync inside a user's request: the request goes on with the directory as the sync left it. A round can start this
 * computer's copy anew (a billing switch, a revocation: a new replica), and the request's actor follows (never its account).
 */
export async function syncInRequest(config: ServerConfig, scope: string, actor: BackOfficeActor) {
  await syncBackOffice(config);
  await refreshBackOfficeActor(config, scope, actor);
}
/** `signal`: the server run of the work that asks for it (sync-work.ts); a run that ended starts none. */
export function syncBackOffice(config: ServerConfig, options: { uploadOnly?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const run = syncWorkSignal(config, options.signal);
  if (run.aborted) return Promise.resolve();
  return syncWork(config, "Back Office sync", syncBackOfficeNow(config, options, run));
}
async function syncBackOfficeNow(config: ServerConfig, options: { uploadOnly?: boolean }, run: AbortSignal): Promise<void> {
  if (isSigningOut(config) && !options.uploadOnly) return;
  const connection = await readEigenweltConnection(config);
  if (!connection.account || !connection.platformURL || !connection.platformToken) return;
  const initialPrincipal = backOfficePrincipalKey(connection.platformURL, connection.account.orgId, connection.account.userId);
  const key = `${config.configPath}:${initialPrincipal}`;
  if (options.uploadOnly) await rounds.wait(key);
  // The server stopping ends it too, its requests in flight included.
  const signal = AbortSignal.any([options.uploadOnly ? syncUploadSignal(config) : syncDownloadSignal(config), run]);
  return rounds.run(key, async () => {
    if (!options.uploadOnly && signal?.aborted) return;
    let scope: string;
    let actor: BackOfficeActor;
    try {
      ({ scope, actor } = await backOfficeAccess(config, true));
      if (actor.principalKey !== initialPrincipal) return;
    } catch (error) {
      if (error instanceof ApiError && error.status === 403)
        (await backOfficeStore(config)).suspendAccount(
          connection.account!.orgId,
          initialPrincipal,
          error.message,
          initialPrincipal,
        );
      return;
    }
    const store = await backOfficeStore(config);
    // Billing copies held from now on stay through this round (read online).
    store.beginBillingRound(scope);
    const firm = `${config.configPath}:${backOfficeDirectoryKey(connection.platformURL!, scope)}`;
    try {
      store.restrictTeamAccess(scope, actor);
      if (!options.uploadOnly) {
        // Another copy of the firm's data answers now: read it whole, and put back what it lacks.
        const dataset = await newFirmDataset(config, "backOffice");
        if (dataset?.orgId === scope) {
          store.startRebase(scope);
          await acknowledgeFirmDataset(config, "backOffice", dataset);
        }
      }
      const before = store.syncState(scope, actor);
      const replicaBefore = store.replicaId(scope);
      const listFieldsBefore = store.supportsOrderedListFields(scope);
      const batch = firstSyncBatch(store, scope, actor);
      // Every queued project reference must name a project already shared with this firm.
      const links = await projectSyncStore(config);
      for (const change of batch) {
        if (change.kind !== "record") continue;
        const record = BackOfficeRecordSchema.parse(change.data);
        if (record.objectId !== "projectLinks") continue;
        const localId = record.values.projectId;
        const project =
          typeof localId === "string" ? links.linkByWorkspace(localId) : null;
        if (project && project.orgId === scope) {
          record.values.projectId = project.projectId;
          change.data = record;
        } else if (typeof localId === "string" && localId.startsWith("ws_"))
          throw new ApiError(
            409,
            "back_office_project_sync",
            "Share the linked project before sending this matter link to the team.",
          );
      }
      if (options.uploadOnly) {
        // Send only queued writes; never page through or apply the directory on exit.
        while (batch.length) {
          const modelIndex = batch.findIndex(change => change.kind === "model");
          const chunk = batch.splice(0, modelIndex === 0 ? 1 : modelIndex > 0 ? modelIndex : batch.length);
          await syncRecordFiles(config, chunk, actor.principalKey, signal);
          const position = store.directoryPosition(scope, actor);
          const client = { ...requireIntakeClient(await requireBackOfficePrincipal(config, initialPrincipal)), signal };
          // Under protocol 2 with what this computer holds: its answer is not applied, only its receipts.
          const held = containersFor(firm) ? heldFor(store, scope, actor, firm) : null;
          const send = (containers: boolean) => intakeRequest(client, "POST", "/api/back-office", containers
            ? { protocol: BACK_OFFICE_CONTAINER_PROTOCOL, orderedListFields: true, readOnlyFieldPreviews: true, held, changes: chunk }
            : { protocol: 1, orderedListFields: true, readOnlyFieldPreviews: true, changes: chunk, cursor: position?.cursor ?? 0, page: { access: position?.access ?? null } });
          let raw: unknown;
          if (held && fitChanges(chunk, batch, held)) {
            try {
              raw = await send(true);
            } catch (error) {
              if (!(error instanceof ApiError && error.status === 400 && error.code === "intake_invalid_request")) throw error;
              protocolOne.set(firm, Date.now() + PROTOCOL_RETRY_MS);
            }
          }
          const response = BackOfficeSnapshotSchema.pick({ accepted: true, conflicts: true }).parse(raw ?? await send(false));
          store.acknowledgeUploads(scope, actor, response.accepted);
          if (response.conflicts.length || response.accepted.length < chunk.length) break;
        }
        return;
      }
      let accepted = false, conflicted = false, pulled = false, more = false;
      do {
        // A file field must exist on the platform before its bytes are prepared.
        // Preserve operation order while splitting model changes from record batches.
        const modelIndex = batch.findIndex((change) => change.kind === "model");
        const chunk = batch.splice(
          0,
          modelIndex === 0 ? 1 : modelIndex > 0 ? modelIndex : batch.length,
        );
        store.requireAccount(scope, actor);
        await syncRecordFiles(config, chunk, actor.principalKey, signal);
        store.requireAccount(scope, actor);
        const position=store.directoryPosition(scope,actor);
        const inbox=await SyncInbox.open();
        const localProjects=new Map(links.links().filter(link=>link.orgId===scope).map(link=>[link.projectId,link.workspaceId]));
        const translate=(record: BackOfficeRecord) => {
          if (record.objectId !== "projectLinks" || typeof record.values.projectId !== "string") return;
          record.values.projectId=localProjects.get(record.values.projectId) ?? record.values.projectId;
        };
        try {
          // Protocol 2 when the firm has it; refused as a bad request, the same changes go by protocol 1.
          const held = containersFor(firm) ? heldFor(store, scope, actor, firm) : null;
          const containers = held && fitChanges(chunk, batch, held)
            ? await pullContainers(config, initialPrincipal, held, chunk, store.syncState(scope).cursor, inbox, translate, signal).catch((error: unknown) => {
              if (!(error instanceof ContainersUnsupported)) throw error;
              protocolOne.set(firm, Date.now() + PROTOCOL_RETRY_MS);
              return null;
            })
            : null;
          if (containers) {
            pulled ||= containers.changed;
            const { snapshot } = containers;
            const echo = containers.containers.billingEcho ?? "off";
            if (!containers.changed && !chunk.length && !before.error && listFieldsBefore === !!snapshot.orderedListFields &&
                !store.billingSwitchDue(scope, echo)) break;
            // From before what this computer holds (a restored backup, another copy): as under protocol 1,
            // nothing it lacks is deleted here, and newer versions go back to it.
            if (containers.behind) store.startRebase(scope);
            // A firm that reads billing online does not send billing records: a refused billing change is rebased or
            // settled against the firm's current version, fetched for it (the review and /sync/resolve read the firm too).
            if ((echo !== "off" || store.billingOnline(scope)) && snapshot.conflicts.length) await fetchRefusedBilling(config, store, scope, actor, snapshot.conflicts, inbox, translate);
            const replicaId = store.receive(scope, snapshot, actor, undefined, false, inbox, containers.containers);
            if (replicaId) actor = { ...actor, replicaId };
            // Billing read online starts or ends at the end of a complete read whose pages agree, at most once in
            // ten minutes (switchBilling); every container is read again then, once.
            if (store.switchBilling(scope, actor, echo)) { more = true; scheduleBackOfficeSync(config, undefined, run); }
            accepted ||= snapshot.accepted.length > 0;
            conflicted ||= snapshot.conflicts.length > 0;
            if (snapshot.conflicts.length || snapshot.accepted.length < chunk.length) break;
            continue;
          }
          const result=await pullDirectory(config,initialPrincipal,position,chunk,inbox,translate,()=>{
            store.requireAccount(scope,actor);
            store.suspendTeam(scope,"Directory permissions changed while reconnecting.");
            announceSyncChange(config,"backOffice");
          }, signal);
          const snapshot=result.snapshot;
          if (result.more) { more = true; scheduleBackOfficeSync(config, undefined, run); }
          if (result.incremental && snapshot.cursor===position?.cursor && !chunk.length && !before.error && listFieldsBefore === !!snapshot.orderedListFields && !store.billingSwitchDue(scope, "off")) break;
          // A whole listing from before what this computer holds: the server went back (a restored
          // backup). Nothing it lacks is deleted here, and newer versions go back to it.
          if (store.isBehind(scope, snapshot.cursor, result.incremental)) store.startRebase(scope);
          if (!result.position) snapshot.records.forEach(translate);
          const replicaId=store.receive(scope,snapshot,actor,result.position,result.incremental,result.position ? inbox : undefined);
          // Protocol 1 knows no billing online: a firm that went back to it ends it (switchBilling).
          if (store.switchBilling(scope, replicaId ? { ...actor, replicaId } : actor, "off")) { more = true; scheduleBackOfficeSync(config, undefined, run); }
          if (replicaId) actor={...actor,replicaId};
          accepted ||= snapshot.accepted.length>0;
          conflicted ||= snapshot.conflicts.length>0;
          if (snapshot.conflicts.length || snapshot.accepted.length<chunk.length) break;
        } finally {
          inbox.close();
        }
      } while (batch.length);
      store.requireAccount(scope, actor);
      const staged = stageFirstSync(store, scope, actor, new Set(links.links().filter(link => link.orgId === scope && link.state === "active").flatMap(link => [link.workspaceId, link.projectId])));
      const linked = applyConfirmedProjectLinks(store, scope, actor);
      if (staged || linked || ((accepted || conflicted) && firstSyncBatch(store, scope, actor).length > 0))
        scheduleBackOfficeSync(config, undefined, run);
      await connectFirstSyncProjects(config, store, scope, actor, backOfficeDirectoryKey(connection.platformURL!, scope));
      // Project records that came or changed: the projects here take them (and a project's own record is made).
      if (staged || linked || pulled || before.cursor !== store.syncState(scope, actor).cursor) void syncProjectRecords(config, undefined, run).catch(() => undefined);
      retryDelay.delete(config.configPath ?? "default");
      // Tasks: their parts, arrivals and what moves into the firm's directory (task-records.ts).
      void syncTaskRecords(config, { complete: !more, signal: run }).catch(error => console.warn("[tasks] Task sync failed", error instanceof Error ? error.message : "unknown error"));
      // Calendar entries: the same, without parts (calendar/records.ts).
      void syncCalendarRecords(config, { complete: !more, signal: run }).catch(error => console.warn("[calendar] Calendar sync failed", error instanceof Error ? error.message : "unknown error"));
      // A layout 2 project's notes and Tabular Reviews: the same, with their files (project-item-records.ts).
      void syncProjectItemRecords(config, { complete: !more, signal: run }).catch(error => console.warn("[project-items] Notes and reviews sync failed", error instanceof Error ? error.message : "unknown error"));
      // Records from another system: the passes that are due (external.ts).
      void runExternalPasses(config, { access: { scope, actor }, signal: run }).catch(error => console.warn("[back-office] Records from another system could not be updated", error instanceof Error ? error.message : "unknown error"));
      const after = store.syncState(scope, actor);
      if (accepted || staged || pulled || before.cursor !== after.cursor || before.pending !== after.pending ||
          listFieldsBefore !== store.supportsOrderedListFields(scope) || before.enabled !== after.enabled || before.error !== after.error || replicaBefore !== store.replicaId(scope))
        announceSyncChange(config, "backOffice");
    } catch (error) {
      if (signal?.aborted) return;
      if (await connectedBackOfficePrincipal(config) !== initialPrincipal) return;
      if (actor.replicaId && actor.replicaId !== store.replicaId(scope)) return;
      if (error instanceof ApiError && ["back_office_replica_changed", "back_office_snapshot_stale"].includes(error.code)) return;
      const message =
        error instanceof Error
          ? error.message
          : "The team directory is temporarily unavailable.";
      // A refused token is not lost access: the request already asked for a new one, and a
      // member who lost access is signed out by that refresh. Only a refusal says so.
      if (error instanceof ApiError && error.status === 403) {
        store.suspendTeam(scope, message);
        announceSyncChange(config, "backOffice");
        // Reconcile the cached grant before another screen can select this firm.
        await scheduleOrgPolicySync(config, { force: true }).catch(() => undefined);
      } else {
        store.syncError(scope, message);
        const key = config.configPath ?? "default";
        const delay = Math.min((retryDelay.get(key) ?? 1000) * 2, 60_000);
        retryDelay.set(key, delay);
        scheduleBackOfficeSync(config, delay, run);
      }
    }
  });
}
const retryDelay = new Map<string, number>();
onSyncWorkStop(cancelScheduledBackOfficeSync);
export function cancelScheduledBackOfficeSync(config: ServerConfig) {
  const key = config.configPath ?? "default";
  retryDelay.delete(key);
  clearTimeout(scheduled.get(key));
  scheduled.delete(key);
}
/**
 * A poke from the firm. `containers` names the containers that changed (`core`, any other as the first
 * 16 hex digits of the SHA-256 of its name): when this computer holds none of them, there is nothing
 * to ask. Without the list, or on protocol 1, it syncs as before.
 */
export async function pokeBackOffice(config: ServerConfig, containers?: string[] | null) {
  if (containers && !(await holdsAny(config, containers).catch(() => true))) return;
  scheduleBackOfficeSync(config);
}
async function holdsAny(config: ServerConfig, named: string[]) {
  const connection = await readEigenweltConnection(config), account = connection.account;
  if (!account || !connection.platformURL) return true;
  const principalKey = backOfficePrincipalKey(connection.platformURL, account.orgId, account.userId);
  const held = (await existingBackOfficeStore(config))?.heldContainers(account.orgId, { userId: account.userId, principalKey, model: false, edit: false, finance: false });
  if (!held) return true;
  const names = new Set(named);
  return held.some(group => group.containers.some(container =>
    names.has(container === "core" ? container : createHash("sha256").update(container).digest("hex").slice(0, 16))));
}
/** `signal`: the run of the work that asks (sync-work.ts); after its end no timer is set. */
export function scheduleBackOfficeSync(config: ServerConfig, delay = 1000, signal?: AbortSignal) {
  const key = config.configPath ?? "default";
  if (scheduled.has(key) || syncWorkSignal(config, signal).aborted) return;
  const timer = setTimeout(() => {
    scheduled.delete(key);
    void syncBackOffice(config).catch(error => console.warn("[back-office] Background sync failed", error instanceof Error ? error.message : "unknown error"));
  }, delay);
  timer.unref?.();
  scheduled.set(key, timer);
}
// Compatibility for clients which still use the two-step publish endpoints.
const publishPlans = new Map<string, { principal: string; selection: string | null; revision: number; expires: number }>();
export async function previewBackOfficePublish(config: ServerConfig) {
  const { scope, actor } = await backOfficeAccess(config, true), store = await backOfficeStore(config);
  store.requireAccount(scope, actor);
  const { selection } = firstSyncStatus(store, scope, actor);
  const records = unknownRecords(store, scope).map(row => store.raw("local", String(row.id))!);
  // Names the team already has, per type of a record to publish (read a page at a time).
  const taken = new Map(records.map(record => [record.objectId, new Set<unknown>()]));
  for (const [objectId, names] of taken) {
    // Read online, billing names are the firm's (offline: said so).
    if (store.billingOnline(scope) && ONLINE_BILLING_OBJECTS.includes(objectId)) {
      const asked = records.flatMap(record => record.objectId === objectId && typeof record.values.name === "string" ? [record.values.name] : []);
      for (const name of (await firmNamesTaken(config, objectId, asked)).values()) names.add(name);
    } else for (const other of readableRecordsOf(store, scope, actor, objectId)) names.add(other.values.name);
  }
  const planId = randomUUID(), now = Date.now();
  for (const [id, plan] of publishPlans) if (plan.expires < now) publishPlans.delete(id);
  const local = store.model("local"), shared = store.model(scope);
  publishPlans.set(planId, { principal: backOfficeAuthorKey(actor), selection, revision: local.revision, expires: now + 600000 });
  return { planId, count: records.length,
    records: records.map(record => ({ id: record.id, objectId: record.objectId, name: record.values.name,
      duplicate: Boolean(taken.get(record.objectId)?.has(record.values.name)) })),
    needsModelUpdate: records.length > 0 && JSON.stringify(mergePublishModel(local, shared).objects) !== JSON.stringify(shared.objects),
  };
}
export async function publishBackOffice(config: ServerConfig, planId: string) {
  const { scope, actor } = await backOfficeAccess(config, true), store = await backOfficeStore(config);
  const plan = publishPlans.get(planId);
  if (!actor.edit || !plan || plan.principal !== backOfficeAuthorKey(actor) || plan.expires < Date.now() || plan.revision !== store.model("local").revision)
    throw new ApiError(409, "back_office_publish", "Preview publishing your directory again.");
  if (plan.selection) assignLocalRecords(store, scope, actor, plan.selection);
  publishPlans.delete(planId);
  await syncInRequest(config, scope, actor);
  return store.syncState(scope, actor);
}

export async function signOutBackOffice(
  config: ServerConfig,
  options: { force: boolean; apply: boolean; skipSync?: boolean },
) {
  const connection = await readEigenweltConnection(config),
    scope = connection?.account?.orgId;
  const account = connection.account;
  if (!scope || !account || !connection.platformURL) return 0;
  let store;
  try {
    store = await existingBackOfficeStore(config);
    if (!store) return 0;
    store.checkIntegrity();
  } catch {
    // Preserve blocked Back Office evidence; do not turn its integrity error
    // into an app-wide sign-out lock. Connection cleanup also fails closed.
    console.warn("[back-office] Back Office is blocked; its preserved data will not prevent account sign-out.");
    return 0;
  }
  const replicaId = store.replicaId(scope);
  const principalKey = backOfficePrincipalKey(connection.platformURL, scope, account.userId);
  const actor: BackOfficeActor = { userId: account.userId, principalKey, edit: false, model: false, finance: false };
  if (!options.skipSync) {
    // A round already running (the sign-out stopped it) ends first. Then only
    // what still waits goes up: with nothing to send, no round and no request.
    await rounds.wait(`${config.configPath}:${principalKey}`);
    let waiting = true;
    try { waiting = store.accountPendingCount(scope, actor) > 0; } catch { /* Another account's cache: the round sorts it out, as before. */ }
    if (waiting) await syncBackOffice(config, { uploadOnly: true });
  }
  if (await connectedBackOfficePrincipal(config) !== principalKey) return 0;
  if (store.replicaId(scope) !== replicaId) return 0;
  const pending = store.accountPendingCount(scope, actor);
  if (pending && !options.force) return pending;
  if (options.apply) store.clearTeam(scope, actor);
  return 0;
}

/**
 * Read online, the firm does not send billing records: the current version of each refused billing change's record is
 * fetched (POST /api/back-office/query with ids), so the change is rebased or settled on it as any refused change is.
 * Unreachable: it waits for the next round.
 */
async function fetchRefusedBilling(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor,
  conflicts: readonly { id: string }[], inbox: SyncInbox, translate: (record: BackOfficeRecord) => void) {
  const refused = new Set(conflicts.map(conflict => conflict.id)), waiting = store.billingWaitingIds(scope);
  const drafts = store.pending(scope, 0, actor).flatMap(entry => entry.change.kind === "record" && refused.has(entry.change.id) ? [BackOfficeRecordSchema.parse(entry.change.data)] : [])
    .filter(draft => waiting.has(draft.id) && !inbox.get(draft.id));
  if (!drafts.length) return;
  const found = await firmBillingRecords(config, [...new Set(drafts.map(draft => draft.id))], [...new Set(drafts.map(draft => draft.objectId))]).catch((error: unknown) => {
    if (isUnreachable(error)) return [];
    throw error;
  });
  for (const record of found) inbox.add([record], translate, backOfficeRecordContainer(record));
}
