import { createHash } from "node:crypto";
import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import {
  BACK_OFFICE_FOLLOW_DEPTH,
  BackOfficeModelSchema,
  backOfficeAccessRule,
  backOfficeSharing,
  BackOfficeViewSchema,
  readableBackOfficeView,
  upgradeBackOfficeModel,
  z,
  type BackOfficeActor,
  type BackOfficeModel,
  type BackOfficePageRequestSchema,
  type BackOfficeRecord,
  type BackOfficeSyncRecord,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeErasures, backOfficeModels, backOfficeRecords } from "../db/schema.ts";
import { directoryProjectIds, directorySnapshotRecords, parseDirectoryRecord } from "./permissions.ts";
import { verifyDirectoryRead } from "./revision-history.ts";
import { syncProjection, type BackOfficeSyncCapabilities } from "./sync-compatibility.ts";
import { backfillPending } from "./task-records.ts";
import { recordData } from "./timesheet-storage.ts";
import { type DataCaller } from "../host/contract.ts";

const pageSize = 512;
const isId = (id: unknown): id is string =>
  typeof id === "string" && z.string().uuid().safeParse(id).success;

/** Whether its owner erased the record (back-office/erase.ts): one key lookup, made only for an archived record. */
export async function erasedRecord(tx: Tx, org: string, record: { id: string; archivedAt: string | null } | undefined) {
  if (!record?.archivedAt) return false;
  return (await tx.select({ id: backOfficeErasures.recordId }).from(backOfficeErasures)
    .where(and(eq(backOfficeErasures.orgId, org), eq(backOfficeErasures.recordId, record.id))).limit(1)).length > 0;
}

/**
 * The records as the firm answers them: one its owner erased (back_office_erasures) says so with
 * `erased: true`. Derived here, never stored, signed or taken from a client.
 */
export async function markErased<T extends { id: string; archivedAt: string | null; erased?: true }>(tx: Tx, org: string, records: T[]): Promise<T[]> {
  const archived = records.flatMap(record => record.archivedAt ? [record.id] : []);
  if (!archived.length) return records;
  const erased = new Set((await tx.select({ id: backOfficeErasures.recordId }).from(backOfficeErasures)
    .where(and(eq(backOfficeErasures.orgId, org), sql`${backOfficeErasures.recordId} = ANY(${sql.param(archived)}::uuid[])`))).map(row => row.id.toLowerCase()));
  return erased.size ? records.map(record => erased.has(record.id.toLowerCase()) ? { ...record, erased: true } : record) : records;
}

export async function recordsById(tx: Tx, org: string, ids: Iterable<string>) {
  const unique = [...new Set(ids)].filter(isId);
  if (!unique.length) return [];
  const rows = await tx
    .select({ data: recordData() })
    .from(backOfficeRecords)
    .where(
      and(
        eq(backOfficeRecords.orgId, org),
        sql`${backOfficeRecords.id} = ANY(${sql.param(unique)}::uuid[])`,
      ),
    );
  return rows.map((row) => parseDirectoryRecord(row.data));
}
/**
 * The records access to these is decided with (docs/back-office.md, "Access"):
 * their matters, and the records they follow, as many links deep as access follows.
 */
export async function accessRecords(
  tx: Tx,
  org: string,
  model: Pick<BackOfficeModel, "objects">,
  records: BackOfficeRecord[],
) {
  const known = new Map(records.map((row) => [row.id, row]));
  const found: BackOfficeRecord[] = [];
  let round = records;
  for (let depth = 0; depth <= BACK_OFFICE_FOLLOW_DEPTH && round.length; depth++) {
    const ids: unknown[] = [];
    const linking = new Map<string, { objectId: string; fieldId: string; ids: string[] }>();
    for (const row of round) {
      ids.push(row.values.matter);
      const object = backOfficeSharing(row).follows ? model.objects.find((item) => item.id === row.objectId) : undefined;
      const follow = object && backOfficeAccessRule(object).follow;
      if (!follow) continue;
      if (!follow.objectId) {
        ids.push(...[row.values[follow.fieldId]].flat());
        continue;
      }
      const key = `${follow.objectId}:${follow.fieldId}`;
      const entry = linking.get(key) ?? { objectId: follow.objectId, fieldId: follow.fieldId, ids: [] };
      linking.set(key, entry);
      entry.ids.push(row.id);
    }
    const next = await recordsById(tx, org, ids.filter(isId).filter((id) => !known.has(id)));
    for (const { objectId, fieldId, ids: targets } of linking.values()) {
      const rows = await tx.select({ data: recordData() }).from(backOfficeRecords).where(and(
        eq(backOfficeRecords.orgId, org), eq(backOfficeRecords.objectId, objectId),
        sql`EXISTS (SELECT 1 FROM back_office_record_relations l WHERE l.org_id = ${org} AND l.record_id = ${backOfficeRecords.id}
          AND l.field_id = ${fieldId} AND l.target_id = ANY(${sql.param(targets)}::text[]))`,
      ));
      next.push(...rows.map((row) => parseDirectoryRecord(row.data)));
    }
    round = next.filter((row) => !known.has(row.id) && known.set(row.id, row));
    found.push(...round);
  }
  return found;
}
export async function readSyncPage(
  caller: DataCaller,
  position: z.infer<typeof BackOfficePageRequestSchema>,
  since: number,
  authorize: () => Promise<BackOfficeActor>,
  settle: string[],
  capabilities: BackOfficeSyncCapabilities,
) {
  return db.transaction(
    async (tx) => {
      const actor = await authorize();
      const [root] = await tx
        .select()
        .from(backOfficeModels)
        .where(eq(backOfficeModels.orgId, caller.orgId));
      if (!root) return null;
      const model = BackOfficeModelSchema.parse(root.model);
      if (
        upgradeBackOfficeModel(model) !== model ||
        await backfillPending(tx, caller.orgId, model) ||
        !(await verifyDirectoryRead(tx, caller.orgId))
      )
        return null;
      const { model: projectedModel, accessKey, previewFields } = syncProjection(model, capabilities);
      const projectIds = await directoryProjectIds(tx, caller);
      // A sharing change to a matter may change visibility of every child. A
      // project membership change can revoke links without advancing the CRM cursor.
      const epochs =
        await tx.execute(sql`SELECT max((result->>'cursor')::bigint) AS epoch
      FROM back_office_operations WHERE org_id=${caller.orgId} AND result ? 'reauthorize'`);
      const access = createHash("sha256")
        .update(
          JSON.stringify([
            "project-bound-time",
            caller.orgId,
            actor,
            model.revision,
            [...projectIds].sort(),
            epochs.rows[0]?.epoch ?? null,
            ...(accessKey ? [accessKey] : []),
          ]),
        )
        .digest("hex");
      const reset = position.access !== access || since > root.cursor;
      const through = reset
        ? root.cursor
        : Math.min(position.through ?? root.cursor, root.cursor);
      const sinceCursor = reset ? 0 : since;
      let after = reset ? undefined : position.after;
      const project = async (rows: BackOfficeRecord[]) => markErased(tx, caller.orgId,
        directorySnapshotRecords(
          projectedModel,
          rows,
          actor,
          projectIds,
          await accessRecords(tx, caller.orgId, model, rows),
          previewFields,
        ));
      const visible: BackOfficeSyncRecord[] = [];
      // Seek through inaccessible rows internally. Only visible IDs may appear
      // as continuation tokens. Initial reads also include imported seq=0 rows.
      if (reset || sinceCursor < through || after) {
        while (visible.length <= pageSize) {
          const rows = await tx
            .select({ data: recordData(), id: backOfficeRecords.id })
            .from(backOfficeRecords)
            .where(
              and(
                eq(backOfficeRecords.orgId, caller.orgId),
                sinceCursor
                  ? gt(backOfficeRecords.seq, sinceCursor)
                  : undefined,
                lte(backOfficeRecords.seq, through),
                after ? gt(backOfficeRecords.id, after) : undefined,
              ),
            )
            .orderBy(asc(backOfficeRecords.id))
            .limit(pageSize + 1);
          visible.push(
            ...(await project(
              rows.map((row) => parseDirectoryRecord(row.data)),
            )),
          );
          if (rows.length < pageSize + 1) break;
          after = rows[rows.length - 1].id;
        }
      }
      const next = visible.length > pageSize ? visible[pageSize - 1].id : null;
      const records = visible.slice(0, pageSize);
      const views = z.array(BackOfficeViewSchema).parse(root.views);
      const filterIds = views
        .flatMap((view) => [
          ...Object.values(view.filters).flat(),
          ...(view.filterCriteria?.conditions.flatMap(
            (condition) => condition.values,
          ) ?? []),
        ])
        .filter(isId);
      const readable = new Set(
        (await project(await recordsById(tx, caller.orgId, filterIds))).map(
          (row) => row.id,
        ),
      );
      if (settle.length) {
        const known = new Set(records.map((row) => row.id));
        records.push(
          ...(
            await project(await recordsById(tx, caller.orgId, settle))
          ).filter((row) => !known.has(row.id)),
        );
      }
      return {
        protocol: 1 as const,
        nativeLinks: true,
        orderedListFields: true,
        cursor: through,
        model: projectedModel,
        records,
        views: views.flatMap(
          (view) => readableBackOfficeView(view, projectedModel, actor, readable) ?? [],
        ),
        page: { access, reset, next, latest: root.cursor },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
