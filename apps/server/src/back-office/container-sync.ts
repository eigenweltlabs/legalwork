// Protocol 2 on the desktop: Back Office by container (docs/back-office.md, "Containers and protocol 2").
import { setTimeout as wait } from "node:timers/promises";
import type { SyncInbox } from "./sync-inbox.js";
import type { BackOfficeContainerUpdate, BackOfficeHeld } from "./store.js";
import {
  BACK_OFFICE_CONTAINER_PROTOCOL,
  BACK_OFFICE_PROTOCOL,
  BackOfficeContainerPageSchema,
  canonicalBackOfficeAudit,
  type BackOfficeRecord,
  type BackOfficeSnapshot,
} from "./schema.js";
import { ApiError } from "../errors.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import type { ServerConfig } from "../types.js";
import { requireBackOfficePrincipal } from "./accounts.js";

/** The firm takes at most this much in one request (`/api/back-office`); some room is left. */
export const CONTAINER_REQUEST_BYTES = 2 * 1024 * 1024 - 64 * 1024;
/** What this computer holds may take this much of a request; more, and it syncs by protocol 1. */
export const HELD_BYTES = 1536 * 1024;
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** A firm server from before protocol 2 refuses it as a bad request, before it applies anything. */
export class ContainersUnsupported extends Error {}

/**
 * Every page of one protocol 2 read, `held` as this computer holds it, the queued `changes`
 * on the first. Records go to `inbox` with their container; the answer is applied in one
 * transaction once the firm has no more (receive), so nothing disappears in between.
 * `cursor` is the firm's cursor this computer last applied; `behind`: the firm has not reached
 * it (restored, or another copy): everything was read from the start, and the round rebases.
 */
export async function pullContainers(
  config: ServerConfig,
  principal: string,
  held: BackOfficeHeld,
  changes: unknown[],
  cursor: number,
  inbox: SyncInbox,
  translate: (record: BackOfficeRecord) => void,
  signal?: AbortSignal,
): Promise<{ snapshot: BackOfficeSnapshot; containers: BackOfficeContainerUpdate; changed: boolean; behind: boolean }> {
  const reset = new Set<string>(), removed = new Map<string, string>();
  let accepted: string[] = [], conflicts: BackOfficeSnapshot["conflicts"] = [], changed = false, behind = false, full = !held.length;
  const echoes = new Set<boolean>();
  for (let first = true; ; first = false) {
    let raw: unknown;
    for (let attempts = 0; ; attempts++) {
      await ensureFreshPlatformToken(config, { signal });
      const client = { ...requireIntakeClient(await requireBackOfficePrincipal(config, principal)), signal };
      try {
        raw = await intakeRequest(client, "POST", "/api/back-office", {
          protocol: BACK_OFFICE_CONTAINER_PROTOCOL, orderedListFields: true, readOnlyFieldPreviews: true, billingOnline: true, cursor, held, changes: first ? changes : [],
        });
        break;
      } catch (error) {
        if (first && error instanceof ApiError && error.status === 400 && error.code === "intake_invalid_request") throw new ContainersUnsupported();
        if (!(error instanceof ApiError) || error.status !== 429 || attempts >= 2) throw error;
        await wait(60_000, undefined, { signal });
      }
    }
    await requireBackOfficePrincipal(config, principal);
    const page = BackOfficeContainerPageSchema.parse(raw);
    echoes.add(page.billingOnline === true);
    if (first) ({ accepted, conflicts } = page);
    // Read from the start: what was staged before is from another copy of the firm's data.
    if (page.behind) {
      inbox.drop([], true);
      removed.clear();
      behind = full = true;
    }
    cursor = page.cursor;
    for (const update of page.updates) {
      if (update.reset) {
        reset.add(update.container);
        inbox.drop([update.container]);
        for (const [id, container] of removed) if (container === update.container) removed.delete(id);
      }
      inbox.add(update.records, translate, update.container);
      for (const record of update.records) removed.delete(record.id);
      for (const id of update.removed) {
        inbox.remove(id);
        removed.set(id, update.container);
      }
    }
    const moved = canonicalBackOfficeAudit(page.held) !== canonicalBackOfficeAudit(held);
    if (page.more && !moved && !page.updates.length) throw new Error("The sync page did not advance.");
    changed ||= moved || page.updates.length > 0;
    held = page.held;
    if (page.more) continue;
    // What came of a container the firm no longer lists stays out.
    inbox.drop(held.flatMap(group => group.containers), true);
    return {
      snapshot: { protocol: BACK_OFFICE_PROTOCOL, orderedListFields: page.orderedListFields, model: page.model, views: page.views, records: [], cursor, accepted, conflicts },
      containers: { held, reset, removed: new Set(removed.keys()), full, billingEcho: echoes.size > 1 ? "mixed" : echoes.has(true) ? "on" : "off" },
      changed,
      behind,
    };
  }
}
