import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  BACK_OFFICE_ERASED,
  BackOfficeFileSchema,
  BackOfficeFilesSchema,
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  backOfficeProjectAllowed,
  BackOfficeHistoryExportSchema,
  defaultBackOfficeModel,
  upgradeBackOfficeModel,
  type BackOfficeFile,
} from "../contract/index.ts";
import { db } from "../db/client.ts";
import { backOfficeFiles, backOfficeModels } from "../db/schema.ts";
import { objectStore } from "../storage/object-store.ts";
import { discardUntrackedObject } from "../storage/object-deletions.ts";
import { directoryActor } from "./service.ts";
import { canReadDirectoryRecord, directoryProjectIds } from "./permissions.ts";
import { accessRecords, erasedRecord, recordsById } from "./sync-page.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { platformBackOfficeHistory } from "./history.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";

/**
 * Whether `caller` may read (`write`: attach to) the record's file field: decided with the record and
 * what it follows (accessRecords), never the firm's whole directory, as a read of the directory decides it.
 */
export async function authorizeFile(
  caller: DataCaller,
  recordId: string,
  fieldId: string,
  objectId: string,
  write: boolean,
  allowNew = false,
) {
  const actor = await directoryActor(caller);
  const [root] = await db
    .select()
    .from(backOfficeModels)
    .where(eq(backOfficeModels.orgId, caller.orgId));
  const model = root
    ? upgradeBackOfficeModel(BackOfficeModelSchema.parse(root.model))
    : defaultBackOfficeModel();
  const { record, records, erased } = await db.transaction(async (tx) => {
    const [record] = await recordsById(tx, caller.orgId, [recordId]);
    return { record, records: record ? [record, ...await accessRecords(tx, caller.orgId, model, [record])] : [], erased: write && await erasedRecord(tx, caller.orgId, record) };
  });
  const object = model.objects.find(
    (item) => item.id === objectId && !item.archived,
  );
  const field = object?.fields.find(
    (item) => item.id === fieldId && item.type === "file",
  );
  if (
    !object ||
    !field ||
    (!record && !allowNew) ||
    (record &&
      (record.objectId !== objectId ||
        !canReadDirectoryRecord(record, records, actor, model) ||
        (record.objectId === "timeEntries" && typeof record.values.projectId === "string" &&
          !backOfficeProjectAllowed(record, await directoryProjectIds(db, caller))))) ||
    (["feeAgreements", "billingItems", "invoices"].includes(objectId) &&
      !actor.finance) ||
    (field.visibility === "finance" && !actor.finance) ||
    (field.visibility === "private" &&
      record &&
      record.ownerId !== actor.userId)
  )
    throw new IntakeError(404, "not_found", "The attachment is unavailable.");
  if (erased) throw new IntakeError(409, "conflict", BACK_OFFICE_ERASED);
  if (write && (!actor.edit || record?.archivedAt))
    throw new IntakeError(
      403,
      "forbidden",
      "You cannot attach files to this record.",
    );
  return { actor, record, field };
}
const fileWhere = (orgId: string, id: string) =>
  and(eq(backOfficeFiles.orgId, orgId), eq(backOfficeFiles.id, id));
const stagingKey = (orgId: string, id: string) =>
  `uploads/back-office/${encodeURIComponent(orgId)}/${id}`;

export async function prepareFile(
  caller: DataCaller,
  objectId: string,
  file: BackOfficeFile,
) {
  return withBackOfficeRevisions(caller, "file.prepare", async (tx) => {
    const access = await authorizeFile(
      caller,
      file.recordId,
      file.fieldId,
      objectId,
      true,
      true,
    );
    await tx
      .insert(backOfficeFiles)
      .values({
        orgId: caller.orgId,
        id: file.id,
        recordId: file.recordId,
        fieldId: file.fieldId,
        objectId,
        data: file,
        createdBy: caller.userId,
        objectKey: stagingKey(caller.orgId, file.id),
      })
      .onConflictDoNothing();
    const [stored] = await tx
      .select()
      .from(backOfficeFiles)
      .where(fileWhere(caller.orgId, file.id));
    if (!access.record && stored.createdBy !== caller.userId)
      throw new IntakeError(404, "not_found", "The attachment is unavailable.");
    if (
      JSON.stringify(BackOfficeFileSchema.parse(stored.data)) !==
        JSON.stringify(file) ||
      stored.objectId !== objectId
    )
      throw new IntakeError(
        409,
        "conflict",
        "This file identity belongs to a different attachment version.",
      );
    if (stored.uploadedAt) return { uploaded: true };
    return {
      uploaded: false,
      url: await objectStore().uploadLink(stored.objectKey, file.size),
    };
  });
}
export async function commitFile(caller: DataCaller, id: string) {
  const [entry] = await db
    .select()
    .from(backOfficeFiles)
    .where(fileWhere(caller.orgId, id));
  if (!entry)
    throw new IntakeError(
      404,
      "not_found",
      "The attachment upload is unavailable.",
    );
  const access = await authorizeFile(
    caller,
    entry.recordId,
    entry.fieldId,
    entry.objectId,
    true,
    true,
  );
  if (!access.record && entry.createdBy !== caller.userId)
    throw new IntakeError(
      404,
      "not_found",
      "The attachment upload is unavailable.",
    );
  let copiedKey: string | null = null;
  try {
    return await withBackOfficeRevisions(caller, "file.commit", async (tx) => {
      const [row] = await tx
        .select()
        .from(backOfficeFiles)
        .where(fileWhere(caller.orgId, id))
        .for("update");
      await authorizeFile(
        caller,
        row.recordId,
        row.fieldId,
        row.objectId,
        true,
        true,
      );
      const file = BackOfficeFileSchema.parse(row.data);
      if (row.uploadedAt) return { file };
      const bytes = await objectStore().get(row.objectKey);
      if (
        !bytes ||
        bytes.byteLength !== file.size ||
        createHash("sha256").update(bytes).digest("hex") !== file.sha256
      ) {
        // The next upload starts clean: in Azure, one over bytes read once would not replace them.
        if (bytes) await objectStore().remove([row.objectKey]).catch(() => undefined);
        throw new IntakeError(
          409,
          "invalid_request",
          "The uploaded bytes do not match the attachment version.",
        );
      }
      const key = `back-office/${encodeURIComponent(caller.orgId)}/${file.id}/${file.sha256}`;
      await objectStore().put(key, bytes);
      copiedKey = key;
      await tx
        .update(backOfficeFiles)
        .set({ objectKey: key, uploadedAt: new Date() })
        .where(fileWhere(caller.orgId, id));
      return { file };
    });
  } catch (error) {
    if (copiedKey) await discardUntrackedObject(copiedKey);
    throw error;
  }
}
export async function downloadFile(
  caller: DataCaller,
  recordId: string,
  fieldId: string,
  id: string,
  eventId?: string,
) {
  const [row] = await db
    .select()
    .from(backOfficeFiles)
    .where(fileWhere(caller.orgId, id));
  if (
    !row ||
    row.recordId !== recordId ||
    row.fieldId !== fieldId ||
    !row.uploadedAt
  )
    throw new IntakeError(404, "not_found", "The attachment is unavailable.");
  if (eventId) {
    const exported = BackOfficeHistoryExportSchema.parse(await platformBackOfficeHistory(caller, { type: "record", id: recordId }, { limit: 100, cursor: null, export: true }));
    const item = exported.body.items.find(item => item.eventId === eventId);
    const exact = item && [item.before, item.after].some(value => {
      const record = BackOfficeRecordSchema.safeParse(value);
      if (!record.success) return false;
      const files = BackOfficeFilesSchema.safeParse(record.data.values[fieldId]);
      return files.success && files.data.some(file => JSON.stringify(file) === JSON.stringify(BackOfficeFileSchema.parse(row.data)));
    });
    if (!exact) throw new IntakeError(404, "not_found", "This historical attachment is unavailable with your current access.");
    return { url: await objectStore().downloadLink(row.objectKey) };
  }
  const { record } = await authorizeFile(
    caller,
    recordId,
    fieldId,
    row.objectId,
    false,
  );
  const linked = BackOfficeFilesSchema.parse(
    record?.values[fieldId] ?? [],
  ).find((file) => file.id === id);
  if (!linked)
    throw new IntakeError(
      404,
      "not_found",
      "The attachment is no longer linked to this record.",
    );
  return { url: await objectStore().downloadLink(row.objectKey) };
}
