// Erase of a private record (LegalWork docs/back-office.md, "History"): its owner
// removes the content of a record of a plain type that nobody else reads. In one
// signed transaction the record leaves the signed history if it has not yet
// (migrations/0014), its files go (their objects through the deletion queue),
// it becomes a tombstone (backOfficeErasedRecord), its plain versions but the
// tombstone's go, and one signed `directory` entry `erase:<id>` says that it was
// erased, without content. What stays: the signed chain, the record's signed
// entries from before its release (sealed, no longer shown), its access entries.

import { and, eq, sql } from "drizzle-orm";
import {
  BACK_OFFICE_HISTORY_ACTIONS,
  backOfficeErasedRecord,
  BackOfficeModelSchema,
  backOfficePrivateRecord,
} from "../contract/index.ts";
import { backOfficeFiles, backOfficeModels, backOfficeRecords } from "../db/schema.ts";
import { resolveIntakeCaller } from "../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../http/errors.ts";
import { parseOrThrow, UuidSchema } from "../http/request.ts";
import { canReadDirectoryRecord } from "./permissions.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { accessRecords, recordsById } from "./sync-page.ts";
import { sharedProjects } from "./task-records.ts";

type Params = { params: Promise<{ id: string }> };

/** `POST /api/back-office/records/:id/erase`: answers the tombstone. */
export const eraseRecord = (req: Request, { params }: Params) => (async () => {
  const caller = await resolveIntakeCaller(req);
  enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
  const id = parseOrThrow(UuidSchema, (await params).id, "record id");
  const actor = await directoryActor(caller);
  return intakeJson(await withBackOfficeRevisions(caller, BACK_OFFICE_HISTORY_ACTIONS.erase, async (tx) => {
    const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
    const [record] = await recordsById(tx, caller.orgId, [id]);
    const model = root && BackOfficeModelSchema.parse(root.model);
    if (!model || !record || !canReadDirectoryRecord(record, [record, ...(await accessRecords(tx, caller.orgId, model, [record]))], actor, model))
      throw new IntakeError(404, "not_found", "The record is unavailable.");
    if (record.ownerId !== caller.userId) throw new IntakeError(403, "forbidden", "Only its owner can erase a record.");
    const project = record.values.project;
    const shared = typeof project === "string" && (await sharedProjects(tx, caller.orgId, [project], record.objectId)).has(project.toLowerCase());
    if (!backOfficePrivateRecord(record, model, shared))
      throw new IntakeError(409, "conflict", "Only a private record without signed history can be erased.");
    const at = new Date().toISOString(), seq = root.cursor + 1;
    const erased = backOfficeErasedRecord(record, at);
    const own = and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, id));
    await tx.update(backOfficeRecords).set({ data: erased, revision: erased.revision, seq }).where(own);
    await tx.delete(backOfficeFiles).where(and(eq(backOfficeFiles.orgId, caller.orgId), eq(backOfficeFiles.recordId, id)));
    await tx.execute(sql`DELETE FROM back_office_record_versions WHERE org_id = ${caller.orgId} AND record_id = ${id}
      AND version < (SELECT max(version) FROM back_office_record_versions WHERE org_id = ${caller.orgId} AND record_id = ${id})`);
    await tx.execute(sql`INSERT INTO back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
      VALUES (${caller.orgId}, txid_current(), 'directory', ${`erase:${id}`}, NULL, ${JSON.stringify({ erasedAt: at, by: caller.userId })}::jsonb,
        current_setting('app.back_office_actor')::jsonb, ${BACK_OFFICE_HISTORY_ACTIONS.erase}, ${model.revision})`);
    await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    return erased;
  }));
})().catch(intakeErrorResponse);
