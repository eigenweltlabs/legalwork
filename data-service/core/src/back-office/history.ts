import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  BackOfficeModelSchema,
  backOfficeProjectAllowed,
  BackOfficeRecordVersionSchema,
  BackOfficeViewSchema,
  pageBackOfficeHistory,
  readableBackOfficeHistory,
  readableBackOfficeVersions,
  BackOfficeStoredRecordSchema,
  type BackOfficeHistoryEntry,
  type BackOfficeHistoryItem,
  type BackOfficeHistoryTarget,
} from "../contract/index.ts";
import {
  backOfficeModels,
  backOfficeRecords,
  backOfficeRecordVersions,
  orgPolicies,
} from "../db/schema.ts";
import { directoryActor } from "./service.ts";
import { accessRecords } from "./sync-page.ts";
import { canReadDirectoryRecord, directoryProjectIds, parseDirectoryRecord } from "./permissions.ts";
import { recordData } from "./timesheet-storage.ts";
import { supportsLegacyField } from "./sync-compatibility.ts";
import {
  platformAuditActor,
  readBackOfficeEntityRevisions,
  readBackOfficeRevisions,
  signPlatformHistoryExport,
  withBackOfficeRevisions,
} from "./revision-history.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";

export async function platformBackOfficeHistory(
  caller: DataCaller,
  target: BackOfficeHistoryTarget,
  /** `plainVersions`: a record's plain versions too, and each item's `source` (BackOfficeVersionedHistoryPageSchema). */
  options: { limit: number; cursor: string | null; export: boolean; orderedListFields?: boolean; plainVersions?: boolean },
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
    // A page of one record's or the model's history reads that entry's part of
    // the chain and the rows it refers to (readBackOfficeEntityRevisions);
    // exports and view histories read and verify the whole chain.
    const partial = !options.export && target.type !== "view";
    const readRecords = async (ids?: string[]) =>
      (
        await tx
          .select({ data: recordData() })
          .from(backOfficeRecords)
          .where(
            ids
              ? and(eq(backOfficeRecords.orgId, caller.orgId), inArray(backOfficeRecords.id, ids))
              : eq(backOfficeRecords.orgId, caller.orgId),
          )
      ).map((row) => parseDirectoryRecord(row.data));
    let records = partial ? [] : await readRecords();
    const projectIds = await directoryProjectIds(tx, caller);
    if (target.type === "record") {
      if (partial) {
        const own = await readRecords([target.id]);
        records = [...own, ...(await accessRecords(tx, caller.orgId, model, own))];
      }
      const record = records.find((record) => record.id === target.id);
      if (
        !record ||
        !canReadDirectoryRecord(record, records, actor, model) ||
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
    const part =
      partial && target.type !== "view"
        ? await readBackOfficeEntityRevisions(tx, caller.orgId, { type: target.type, id: target.id })
        : null;
    const evidence = partial ? part : await readBackOfficeRevisions(tx, caller.orgId);
    if (!evidence)
      throw new Error("Back Office revision history is unavailable.");
    if (part?.recordIds.length) records = await readRecords(part.recordIds);
    // What the records follow (a task's project), for who reads them through it.
    const reading = [...records, ...(await accessRecords(tx, caller.orgId, model, records))];
    const items = readableBackOfficeHistory({
      entries: evidence.entries,
      model,
      records,
      views,
      actor,
      target,
      projectIds,
      supportsField: options.orderedListFields === false ? supportsLegacyField : undefined,
      followedNow: (id) => reading.some((record) => record.id === id && canReadDirectoryRecord(record, reading, actor, model)),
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
    // A released record's plain versions came after all its signed entries (migrations/0014).
    const versions = options.plainVersions && target.type === "record"
      ? (await tx.select().from(backOfficeRecordVersions).where(and(eq(backOfficeRecordVersions.orgId, caller.orgId), eq(backOfficeRecordVersions.recordId, target.id)))
        .orderBy(asc(backOfficeRecordVersions.version))).map(row => BackOfficeRecordVersionSchema.parse({ ...row, recordedAt: row.recordedAt.toISOString() }))
      : [];
    // The records the versions' relations name, now.
    const named = versions.flatMap(version => Object.values(BackOfficeStoredRecordSchema.safeParse(version.data).data?.values ?? {}).flat())
      .flatMap(value => (typeof value === "string" && z.string().uuid().safeParse(value).success ? [value] : []));
    const related = named.length ? await readRecords(named) : [];
    const signed: BackOfficeHistoryEntry[] = items.map(item => ({ ...item, source: "signed" }));
    const shown: readonly (BackOfficeHistoryItem | BackOfficeHistoryEntry)[] = options.plainVersions ? [
      ...readableBackOfficeVersions({
        versions, model, records: [...records, ...related], actor,
        supportsField: options.orderedListFields === false ? supportsLegacyField : undefined,
        followedNow: (id) => reading.some((record) => record.id === id && canReadDirectoryRecord(record, reading, actor, model)),
      }),
      ...signed,
    ] : items;
    try {
      return {
        ...pageBackOfficeHistory(shown, options.limit, options.cursor),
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
