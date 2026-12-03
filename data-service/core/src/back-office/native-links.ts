import { createHash } from "node:crypto";
import { z } from "zod";
import { and, eq, isNull, sql } from "drizzle-orm";
import { BackOfficeModelSchema, backOfficeProjectAllowed, isInternalBackOfficeObject } from "../contract/index.ts";
import { db } from "../db/client.ts";
import {
  backOfficeModels,
  backOfficeRecords,
  intakeTasks,
  nativeLinkReceipts,
  nativeRecordLinks,
  projectCalendars,
  projects,
} from "../db/schema.ts";
import { projectVisible } from "../projects/access.ts";
import { directoryActor } from "./service.ts";
import { canReadDirectoryRecord, directoryProjectIds, parseDirectoryRecord } from "./permissions.ts";
import { taskQuery, visibilityPredicate } from "../tasks/wire.ts";
import { type DataCaller } from "../host/contract.ts";

const edge = z.object({
  kind: z.enum(["task", "deadline"]),
  sourceId: z.uuid(),
  projectKey: z.union([z.literal(""), z.uuid()]),
  recordId: z.uuid(),
});
const state = edge.extend({ present: z.boolean(), generation: z.uuid().nullable() });
export const linkSyncInput = z.object({
  generations: z.boolean().optional(),
  changes: z.array(edge.extend({ stamp: z.uuid(), present: z.boolean(), generation: z.uuid().nullable().optional() })).max(200),
});
type Edge = z.infer<typeof edge>;
function key(row: Edge) {
  return [row.kind, row.projectKey, row.sourceId, row.recordId].join(":");
}

export async function syncNativeLinks(caller: DataCaller, input: z.infer<typeof linkSyncInput>) {
  return db.transaction(async (tx) => {
    if (input.changes.length) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"LegalWork.NativeLinks:" + caller.orgId},0))`);
    const actor = await directoryActor(caller);
    const stored = z
      .array(state)
      .parse(await tx.select().from(nativeRecordLinks).where(eq(nativeRecordLinks.orgId, caller.orgId)));
    const candidates = [...stored, ...input.changes];
    if (!candidates.length) return input.generations ? { links: [], accepted: [], states: [] } : { links: [], accepted: [] };
    const sources = new Set<string>();
    const tasks = [...new Set(candidates.filter((e) => e.kind === "task").map((e) => e.sourceId))];
    if (tasks.length) {
      const rows = await taskQuery().where(
        and(
          eq(intakeTasks.orgId, caller.orgId),
          isNull(intakeTasks.deletedAt),
          sql`${intakeTasks.id} = ANY(${sql.param(tasks)}::uuid[])`,
          visibilityPredicate(caller),
        ),
      );
      for (const row of rows) sources.add("task::" + row.id);
    }
    const deadlines = [...new Set(candidates.filter((e) => e.kind === "deadline").map((e) => e.sourceId))];
    if (deadlines.length) {
      const rows = await tx
        .select({ id: projectCalendars.id, project: projects.id })
        .from(projectCalendars)
        .innerJoin(projects, eq(projects.id, projectCalendars.projectId))
        .where(
          and(
            sql`${projectCalendars.id} = ANY(${sql.param(deadlines)}::uuid[])`,
            projectVisible(caller),
            sql`coalesce((${projects.scope}->>'calendar')::boolean,true) and ${projectCalendars.data}->>'kind'='deadline' and ${projectCalendars.data}->>'deletedAt' is null`,
          ),
        );
      for (const row of rows) sources.add("deadline:" + row.project + ":" + row.id);
    }
    const [definition] = await tx
      .select()
      .from(backOfficeModels)
      .where(eq(backOfficeModels.orgId, caller.orgId));
    const objects = new Set(
      definition
        ? BackOfficeModelSchema.parse(definition.model)
            .objects.filter((o) => !o.archived && !isInternalBackOfficeObject(o.id))
            .map((o) => o.id)
        : [],
    );
    const getRecords = async (ids: string[]) =>
      ids.length
        ? (
            await tx
              .select({ data: backOfficeRecords.data })
              .from(backOfficeRecords)
              .where(and(eq(backOfficeRecords.orgId, caller.orgId), sql`${backOfficeRecords.id} = ANY(${sql.param(ids)}::uuid[])`))
          ).map((r) => parseDirectoryRecord(r.data))
        : [];
    const records = await getRecords([...new Set(candidates.map((e) => e.recordId))]);
    const parents = await getRecords([
      ...new Set(
        records.flatMap((r) =>
          typeof r.values.matter === "string" && z.uuid().safeParse(r.values.matter).success
            ? [r.values.matter]
            : [],
        ),
      ),
    ]);
    const byId = new Map([...records, ...parents].map((r) => [r.id, r]));
    const projectIds = records.some(record => typeof record.values.projectId === "string")
      ? await directoryProjectIds(tx, caller) : new Set<string>();
    const targets = new Set(
      records
        .filter((r) => !r.archivedAt && objects.has(r.objectId) && canReadDirectoryRecord(r, byId, actor) &&
          backOfficeProjectAllowed(r, projectIds))
        .map((r) => r.id),
    );
    const allowed = (e: Edge) =>
      sources.has([e.kind, e.projectKey, e.sourceId].join(":")) && targets.has(e.recordId);
    const links = new Map(stored.filter(allowed).map((row) => [key(row), row]));
    const accepted: string[] = [];
    let changed = false;
    for (const change of input.changes) {
      if (!actor.edit || !allowed(change)) continue;
      const row = edge.parse(change);
      const hash = createHash("sha256")
        .update(JSON.stringify(change.generation == null ? [key(row), change.present] : [key(row), change.present, change.generation]))
        .digest("hex");
      const receipt = { orgId: caller.orgId, userId: caller.userId, stamp: change.stamp, hash };
      const inserted = await tx
        .insert(nativeLinkReceipts)
        .values(receipt)
        .onConflictDoNothing()
        .returning({ stamp: nativeLinkReceipts.stamp });
      if (!inserted.length) {
        const [previous] = await tx
          .select({ hash: nativeLinkReceipts.hash })
          .from(nativeLinkReceipts)
          .where(
            and(
              eq(nativeLinkReceipts.orgId, caller.orgId),
              eq(nativeLinkReceipts.userId, caller.userId),
              eq(nativeLinkReceipts.stamp, change.stamp),
            ),
          );
        if (previous?.hash === hash) accepted.push(change.stamp);
        continue;
      }
      accepted.push(change.stamp);
      const previous = links.get(key(row));
      // A removal starts a new generation. An offline addition based on the
      // preceding generation cannot bring a removed link back on either device.
      if ((previous?.generation ?? null) !== (change.generation ?? null)) continue;
      if (change.present && previous?.present) continue;
      const next = { ...row, present: change.present, generation: change.present ? previous?.generation ?? null : change.stamp };
      await tx.insert(nativeRecordLinks).values({ ...next, orgId: caller.orgId }).onConflictDoUpdate({
        target: [nativeRecordLinks.orgId, nativeRecordLinks.kind, nativeRecordLinks.sourceId, nativeRecordLinks.projectKey, nativeRecordLinks.recordId],
        set: { present: next.present, generation: next.generation },
      });
      links.set(key(row), next);
      changed = true;
    }
    if (changed)
      await tx.execute(
        sql`select pg_notify('eigenwelt_sync',${JSON.stringify({ org: caller.orgId, kind: "backOffice" })})`,
      );
    const states = [...links.values()];
    const active = states.filter(row => row.present).map(row => edge.parse(row));
    return input.generations ? { links: active, accepted, states } : { links: active, accepted };
  });
}
