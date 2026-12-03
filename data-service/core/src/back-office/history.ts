import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  BackOfficeModelSchema,
  backOfficeProjectAllowed,
  BackOfficeViewSchema,
  pageBackOfficeHistory,
  readableBackOfficeHistory,
  type BackOfficeHistoryTarget,
} from "../contract/index.ts";
import {
  backOfficeModels,
  backOfficeRecords,
  orgPolicies,
} from "../db/schema.ts";
import { directoryActor } from "./service.ts";
import { canReadDirectoryRecord, directoryProjectIds, parseDirectoryRecord } from "./permissions.ts";
import { supportsLegacyField } from "./sync-compatibility.ts";
import {
  platformAuditActor,
  readBackOfficeRevisions,
  signPlatformHistoryExport,
  withBackOfficeRevisions,
} from "./revision-history.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";

export async function platformBackOfficeHistory(
  caller: DataCaller,
  target: BackOfficeHistoryTarget,
  options: { limit: number; cursor: string | null; export: boolean; orderedListFields?: boolean },
) {
  await directoryActor(caller);
  return withBackOfficeRevisions(caller, "history.initialize", async (tx) => {
    // Hold the local authorization policy steady until the selected history
    // has been filtered. Clerk membership is rechecked by caller resolution.
    await tx
      .select()
      .from(orgPolicies)
      .where(eq(orgPolicies.orgId, caller.orgId))
      .for("share");
    const actor = await directoryActor(caller);
    if (target.type === "model" && !actor.model)
      throw new IntakeError(
        403,
        "forbidden",
        "Model administrator permission is required.",
      );
    const [root] = await tx
      .select()
      .from(backOfficeModels)
      .where(eq(backOfficeModels.orgId, caller.orgId));
    if (!root)
      throw new IntakeError(404, "not_found", "The history is unavailable.");
    const model = BackOfficeModelSchema.parse(root.model),
      views = z.array(BackOfficeViewSchema).parse(root.views);
    const stored = await tx
      .select()
      .from(backOfficeRecords)
      .where(eq(backOfficeRecords.orgId, caller.orgId));
    const records = stored.map(row => parseDirectoryRecord(row.data));
    const projectIds = await directoryProjectIds(tx, caller);
    if (target.type === "record") {
      const record = records.find((record) => record.id === target.id);
      if (
        !record ||
        !canReadDirectoryRecord(record, records, actor) ||
        !backOfficeProjectAllowed(record, projectIds)
      )
        throw new IntakeError(
          404,
          "not_found",
          "The record history is unavailable.",
        );
    }
    if (target.type === "view") {
      const view = views.find((view) => view.id === target.id);
      if (
        !view ||
        (!actor.finance &&
          ["feeAgreements", "billingItems", "invoices"].includes(view.objectId))
      )
        throw new IntakeError(
          404,
          "not_found",
          "The view history is unavailable.",
        );
    }
    const evidence = await readBackOfficeRevisions(tx, caller.orgId);
    if (!evidence)
      throw new Error("Back Office revision history is unavailable.");
    const items = readableBackOfficeHistory({
      entries: evidence.entries,
      model,
      records,
      views,
      actor,
      target,
      projectIds,
      supportsField: options.orderedListFields === false ? supportsLegacyField : undefined,
    });
    const heads = [evidence.head];
    if (options.export)
      return signPlatformHistoryExport({
        format: "legalwork.back-office.history.v2",
        exportId: randomUUID(),
        exportedAt: new Date().toISOString(),
        scope: caller.orgId,
        target,
        source: "platform",
        exportedBy: await platformAuditActor(caller),
        heads,
        proofs: evidence.entries.map((entry) => entry.proof),
        items,
        withheldPayloads:
          evidence.entries.length -
          items.filter((item) => item.payload !== null).length,
      });
    try {
      return {
        ...pageBackOfficeHistory(items, options.limit, options.cursor),
        heads,
        source: "platform",
        independentlyAcknowledged: false,
      };
    } catch (error) {
      throw new IntakeError(
        409,
        "conflict",
        error instanceof Error ? error.message : "Refresh the history.",
      );
    }
  });
}
