import type { Tx } from "../db/client.ts";
import { projects } from "../db/schema.ts";
import { projectVisible } from "../projects/access.ts";
import { isInternalBillingObject } from "./timesheet-storage.ts";
import { fieldPreview } from "./sync-compatibility.ts";
import {
  BackOfficeRecordSchema,
  backOfficeProjectAllowed,
  readableBackOfficeRecord,
  withStoredTimeProject,
  backOfficeRecordLinks,
  backOfficeRecordRole,
  type BackOfficeAccessRole,
  type BackOfficeActor,
  type BackOfficeField,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeSyncRecord,
} from "../contract/index.ts";
import { type DataCaller } from "../host/contract.ts";

export function parseDirectoryRecord(data: unknown): BackOfficeRecord {
  return withStoredTimeProject(BackOfficeRecordSchema.parse(data), data);
}

export async function directoryProjectIds(reader: Pick<Tx, "select">, caller: DataCaller) {
  const rows = await reader.select({ id: projects.id }).from(projects).where(projectVisible(caller));
  return new Set(rows.map(project => project.id));
}

/**
 * The actor's role on a record (null: not readable), decided with the records at
 * hand: its matter and what it follows must be among them (accessRecords).
 */
export function directoryRole(
  record: BackOfficeRecord,
  records: BackOfficeRecord[] | ReadonlyMap<string, BackOfficeRecord>,
  actor: BackOfficeActor,
  model: Pick<BackOfficeModel, "objects">,
): BackOfficeAccessRole | null {
  if (isInternalBillingObject(record.objectId)) return null;
  return backOfficeRecordRole(record, actor, model, {
    record: id => Array.isArray(records) ? records.find(item => item.id === id) : records.get(id),
    linking: (objectId, fieldId, id) => (Array.isArray(records) ? records : [...records.values()])
      .filter(item => backOfficeRecordLinks(item, objectId, fieldId, id)),
  });
}

export function canReadDirectoryRecord(
  record: BackOfficeRecord,
  records: BackOfficeRecord[] | ReadonlyMap<string, BackOfficeRecord>,
  actor: BackOfficeActor,
  model: Pick<BackOfficeModel, "objects">,
): boolean {
  return directoryRole(record, records, actor, model) !== null;
}

export function directorySnapshotRecords(
  model: BackOfficeModel,
  records: BackOfficeRecord[],
  actor: BackOfficeActor,
  projectIds: ReadonlySet<string>,
  parents: BackOfficeRecord[] = [],
  previewFields?: ReadonlyMap<string, readonly BackOfficeField[]>,
): BackOfficeSyncRecord[] {
  const byId = new Map([...records, ...parents].map(record => [record.id, record]));
  return records.flatMap((record) => {
    if (!canReadDirectoryRecord(record, byId, actor, model)) return [];
    if (!backOfficeProjectAllowed(record, projectIds)) return [];
    const object = model.objects.find(
      (object) => object.id === record.objectId,
    );
    if (!object) return [];
    const visible = readableBackOfficeRecord(record, object, actor);
    const previews = previewFields?.get(object.id)?.flatMap(field => {
      const { id, label, visibility } = field;
      if ((visibility === "finance" && !actor.finance) ||
          (visibility === "private" && record.ownerId !== actor.userId)) return [];
      return [{ id, label, visibility, value: fieldPreview(field, record.values[id]) }];
    });
    return [previews?.length ? { ...visible, fieldPreviews: previews } : visible];
  });
}
