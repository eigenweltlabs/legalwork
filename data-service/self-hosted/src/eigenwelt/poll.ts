// The poll (docs/data-service.md): this data service's only line to Eigenwelt. Every few
// seconds it reports its health and policy revision and gets back the firm's
// directory, revoked members and tasks intake handed over; it files those
// tasks, keeps the directory tables current and reports the firm's workflows
// for intake triage and its calendar links.

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DataStateResponse } from "@teameigenweltlabs/data-service-core/contract";
import { isDataFeature } from "@teameigenweltlabs/data-service-core/host";
import { listWorkflows, policyRevision } from "@teameigenweltlabs/data-service-core/api";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { objectStore } from "@teameigenweltlabs/data-service-core/storage/object-store";
import { replaceRevocations, revokedBeforeMillis } from "../auth/data-tokens";
import { config, VERSION } from "../config";
import { errorText, log } from "../log";
import { rememberUpdate, updaterStatus } from "../updates/updater-api";
import * as platform from "./client";
import { applyDirectory } from "./directory";
import { fileHandover } from "./handover";
import { requireServiceState, updateServiceState } from "./state";

let reportedWorkflows: string | null = null;
let reportedCalendarFeeds: string | null = null;

/** Test seam: report the workflows and calendar links again, as after a restart. */
export function resetPollingForTest(): void {
  reportedWorkflows = null;
  reportedCalendarFeeds = null;
}

/** How long the storage check may take: a poll does not wait for storage that does not answer. */
const STORAGE_CHECK_MS = 5_000;

/** One read of an object that is there: `.health`, written the first time it is missing. */
async function storageAnswers(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(reject, STORAGE_CHECK_MS, new Error("storage did not answer")); });
  const check = async () => { if ((await objectStore().size(".health")) === null) await objectStore().put(".health", Buffer.from("ok")); };
  try {
    await Promise.race([check(), late]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function health(orgId: string) {
  const storage = storageAnswers();
  let database = true;
  let revision = 0;
  try { revision = await withServiceDatabase("data-service/health", () => policyRevision(orgId)); } catch { database = false; }
  return { policyRevision: revision, database, storage: await storage };
}

/** One poll: report, then apply what Eigenwelt answered. */
export async function pollOnce(): Promise<DataStateResponse> {
  const state = requireServiceState();
  const { policyRevision: revision, database, storage } = await health(state.orgId);
  const updater = await updaterStatus();
  const answer = await platform.pollState(state.platformUrl,
    { version: VERSION, policyRevision: revision, database, storage, ...(updater ? { updater } : {}) }, state.directoryHash);
  await rememberUpdate(answer.update);
  // Held-back removals keep the old hash, so Eigenwelt sends the directory again next time.
  const complete = answer.directory ? await applyDirectory(state.orgId, answer.directory, answer.directoryHash) : true;
  await withServiceDatabase("data-service/revocations", async () => await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM data_service_revocations`);
    for (const entry of answer.revocations) {
      // A date that cannot be read revokes every token of that member ('infinity').
      const before = revokedBeforeMillis(entry.revokedBefore);
      await tx.execute(sql`INSERT INTO data_service_revocations (user_id, revoked_before)
        VALUES (${entry.userId}, ${Number.isFinite(before) ? new Date(before).toISOString() : "infinity"}::timestamptz)`);
    }
  }));
  replaceRevocations(answer.revocations);
  const status = answer.status === "moving" || answer.status === "active" || answer.status === "disabled" ? answer.status : state.status;
  await updateServiceState({
    status,
    directoryHash: complete ? answer.directoryHash : state.directoryHash,
    ...(answer.directory ? { plan: { ...answer.directory.firm.plan, features: answer.directory.firm.plan.features.filter(isDataFeature) } } : {}),
  });
  // Tasks only once the firm's data is here; while it moves they wait upstream.
  if (status === "active") {
    for (const item of answer.handover) {
      try { await fileHandover(requireServiceState(), item); }
      catch (error) { log("data_service_task_failed", { taskId: item.id, error: error instanceof Error ? error.message : String(error) }); }
    }
    await reportWorkflowsIfChanged();
    await reportCalendarFeedsIfChanged();
  }
  return answer;
}

async function reportWorkflowsIfChanged(): Promise<void> {
  const state = requireServiceState();
  const workflows = await withServiceDatabase("data-service/workflows", () => listWorkflows(state.orgId));
  const report = { workflows: workflows.map((workflow) => ({ ...workflow, description: workflow.description ?? null })) };
  const hash = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  if (hash === reportedWorkflows) return;
  await platform.reportWorkflows(state.platformUrl, report);
  reportedWorkflows = hash;
}

/**
 * The calendar subscription links made here, by hash and member: LegalWork hands
 * calendar apps links at Eigenwelt, which sends them on to this data service,
 * wherever it runs. Nothing of the calendars leaves.
 */
async function reportCalendarFeedsIfChanged(): Promise<void> {
  const state = requireServiceState();
  const result = await withServiceDatabase("data-service/calendar-feeds", async () => await db.execute<{ hash: string; user_id: string }>(
    sql`SELECT hash, user_id FROM calendar_feeds WHERE org_id = ${state.orgId} ORDER BY hash`));
  const report = { feeds: result.rows.map((row) => ({ hash: row.hash, userId: row.user_id })) };
  const hash = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  if (hash === reportedCalendarFeeds) return;
  await platform.reportCalendarFeeds(state.platformUrl, report);
  reportedCalendarFeeds = hash;
}

/** Polls until stopped. A failed poll is logged and retried; the data stays served meanwhile. */
export function startPolling(onStatus?: (status: string) => void): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    try {
      const answer = await pollOnce();
      onStatus?.(answer.status);
    } catch (error) {
      // A firm admin disconnected it, or an operator's reset made Eigenwelt forget its key:
      // tokens already issued run out, new ones are not, and it asks to be connected. An
      // active one is not stopped by other refusals, which it may owe to its own clock.
      // Approved anew elsewhere under the same key (this is an old copy of the database): the same.
      const disconnected = error instanceof platform.PlatformError && (error.code === "data_service_disabled" ||
        error.code === "data_service_unknown" || error.code === "data_service_replaced" ||
        (error.status === 401 && requireServiceState().status === "disabled"));
      if (disconnected) {
        if (requireServiceState().status !== "disabled") await updateServiceState({ status: "disabled" });
        onStatus?.("disabled");
      } else {
        log("data_service_poll_failed", { error: errorText(error) });
      }
    }
    if (!stopped) timer = setTimeout(tick, config.pollSeconds() * 1000);
  };
  void tick();
  return () => { stopped = true; clearTimeout(timer); };
}
