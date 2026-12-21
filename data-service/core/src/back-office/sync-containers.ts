// Protocol 2: Back Office sync by container (docs/back-office.md, "Containers and
// protocol 2"). A computer says which containers it holds, each at the position the
// firm last gave it; the firm answers with the containers the caller may hold now,
// per container the records changed since that position that the caller may read
// (as directorySnapshotRecords serves them), and the ids to remove: records the
// caller could read at that position or since, and cannot now (access-changes.ts).
//
// A position is opaque to the computer. Complete: `2.<index epoch>.<model digest>.<mark>.<seq>`,
// where `seq` is the firm's one cursor (back_office_models.cursor, one write order per
// firm): the computer holds the container as it was then. A record comes again once its
// `sync_seq` (its write, or a change of who reads it) passes that. While a read takes
// several pages: `2.<epoch>.<digest>.<mark>.<since>.<f|i>.<seq>.<record id>`: read from nothing
// (f) or from `since` (i), done up to that row. Another epoch (a rebuilt index), digest
// (the fields served for that kind of container) or format reads the container again.
// `mark` names the newest entry of the firm's signed history at that read (`<sequence>~<event
// id>`, `0` before any): every Back Office write seals its entries in its own transaction, and
// event ids are random. A position whose entry this firm lacks or holds as another event, or
// whose seq (or the request's `cursor`) is past the firm's cursor, in any epoch, is from data
// this firm does not have (restored to an older copy, also one that has been written to since,
// or another copy answers): the answer says `behind` and reads every container from the start.
// With a cursor per container, the seq is judged by its own container's; the mark stays the firm's.

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  backOfficeOwnTimeEntry,
  BACK_OFFICE_CONTAINER_PROTOCOL,
  BackOfficeContainerSyncSchema,
  BackOfficeModelSchema,
  BackOfficeViewSchema,
  backOfficeRecordContainer,
  canonicalBackOfficeAudit,
  readableBackOfficeView,
  upgradeBackOfficeModel,
  z,
  type BackOfficeContainerPage,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeSyncRecord,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { type DataCaller } from "../host/contract.ts";
import { BackOfficeReadersSchema, readsRecord } from "./access-changes.ts";
import { directoryProjectIds, directorySnapshotRecords, parseDirectoryRecord } from "./permissions.ts";
import { verifyDirectoryRead } from "./revision-history.ts";
import { applyDirectory, directoryActor } from "./service.ts";
import { syncProjection } from "./sync-compatibility.ts";
import { accessRecords, markErased, recordsById } from "./sync-page.ts";
import { backfillPending } from "./task-records.ts";
import { recordData } from "./timesheet-storage.ts";

const PAGE = 512;
const REMOVALS = 4096;
const FORMAT = "2";
const MIN_ID = "00000000-0000-0000-0000-000000000000";
const MAX_ID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
/** A row's place in the firm's write order. */
type Bound = { seq: number; after: string };
const later = (a: Bound, b: Bound) => (a.seq === b.seq ? a.after > b.after : a.seq > b.seq);
/**
 * Where a computer is in a container: it held it as at `since` (nothing if `fresh`),
 * and has had every row up to `bound` since.
 */
type Place = { since: number; fresh: boolean; bound: Bound };
const RowSchema = z.object({ id: z.string(), container: z.string(), seq: z.coerce.number(), sync_seq: z.coerce.number(), data: z.unknown(), offline: z.boolean().optional() });
const BILLING = ["invoices", "billingItems", "feeAgreements"];
type Row = z.infer<typeof RowSchema> & { record: BackOfficeRecord };
const ChangeSchema = z.object({ record_id: z.string(), seq: z.coerce.number(), readers: BackOfficeReadersSchema });
const MoveSchema = RowSchema.extend({ left: z.string(), since: z.coerce.number() });
const kindOf = (container: string) => container.split(":")[0];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The fields served for each kind of container (whether the caller has finance, reads billing online): another digest reads those containers again. */
function digests(model: BackOfficeModel, accessKey: string | null, finance: boolean, online: boolean) {
  const kinds = new Map<string, unknown[]>();
  for (const object of model.objects) {
    // A project's content is in the core without a project: its type is served for both kinds.
    const placed = new Set([null, MIN_ID].map(project => kindOf(backOfficeRecordContainer({ id: MIN_ID, objectId: object.id, values: project ? { project } : {}, ownerId: "-" }))));
    for (const kind of placed)
      kinds.set(kind, [...(kinds.get(kind) ?? []), [object.id, object.fields.map(field => [field.id, field.type, field.visibility ?? "normal"])]]);
  }
  return (container: string) => createHash("sha256").update(canonicalBackOfficeAudit(
    z.json().parse([accessKey, kinds.get(kindOf(container)) ?? [], ...finance ? [] : ["no finance"], ...online ? ["billing online"] : []]))).digest("hex").slice(0, 8);
}

async function rows(tx: Tx, query: ReturnType<typeof sql>): Promise<Row[]> {
  const result = await tx.execute(query);
  return result.rows.map(row => {
    const parsed = RowSchema.parse(row);
    return { ...parsed, record: parseDirectoryRecord(parsed.data) };
  });
}

async function readContainers(caller: DataCaller, input: z.infer<typeof BackOfficeContainerSyncSchema>, settle: string[]): Promise<BackOfficeContainerPage | null> {
  return db.transaction(async (tx) => {
    const actor = await directoryActor(caller);
    const org = caller.orgId;
    const [root] = (await tx.execute(sql`SELECT model, views, cursor FROM back_office_models WHERE org_id = ${org}`)).rows;
    const [state] = (await tx.execute(sql`SELECT version, epoch FROM back_office_index_state WHERE org_id = ${org}`)).rows;
    if (!root || !state || Number(state.version) !== 3) return null;
    const model = BackOfficeModelSchema.parse(root.model);
    if (upgradeBackOfficeModel(model) !== model || await backfillPending(tx, org, model) || !(await verifyDirectoryRead(tx, org))) return null;
    const latest = Number(root.cursor), epoch = String(state.epoch).slice(0, 8);
    const { model: projected, accessKey, previewFields } = syncProjection(model, input);
    // billingOnline: billing stays at the firm but the caller's own time entries: owned and worked by them (record-query.ts).
    const online = input.billingOnline === true;
    const digest = digests(projected, accessKey, actor.finance, online);
    const offline = online ? sql`, (r.object_id = ANY(${sql.param(BILLING)}::text[]) OR r.object_id = 'timeEntries' AND (r.data->>'ownerId' IS DISTINCT FROM ${caller.userId}
      OR EXISTS (SELECT 1 FROM back_office_time_states t WHERE t.org_id = r.org_id AND t.id = r.id AND t.kind = 'entry' AND t.worker_id <> ${caller.userId}))) AS offline` : sql``;
    const projectIds = await directoryProjectIds(tx, caller);
    const serve = async (records: BackOfficeRecord[]) => new Map((await markErased(tx, org, directorySnapshotRecords(projected, records, actor, projectIds,
      await accessRecords(tx, org, model, records), previewFields))).map(record => [record.id, record]));

    // What the computer holds, and where: a position from another epoch, model or format is read again.
    const seqOf = (text: string | undefined) => (text && /^\d{1,15}$/.test(text) && Number(text) <= latest ? Number(text) : null);
    const placeOf = (position: string, container: string): Place | null => {
      const [format, at, kind, , since, mode, seq, after, ...rest] = position.split(".");
      if (format !== FORMAT || at !== epoch || kind !== digest(container) || rest.length) return null;
      const from = seqOf(since);
      if (from === null) return null;
      if (mode === undefined) return { since: from, fresh: false, bound: { seq: from, after: MAX_ID } };
      const to = seqOf(seq);
      return (mode === "f" || mode === "i") && to !== null && after && uuid.test(after) ? { since: from, fresh: mode === "f", bound: { seq: to, after } } : null;
    };
    // The newest entry of the signed history, and those the positions name.
    const markOf = (row: Record<string, unknown> | undefined) => row ? `${Number(row.sequence)}~${String(row.event_id).replaceAll("-", "").slice(0, 12)}` : "0";
    const [newest] = (await tx.execute(sql`SELECT sequence, event_id FROM back_office_revision_entries WHERE org_id = ${org} ORDER BY sequence DESC LIMIT 1`)).rows;
    const mark = markOf(newest);
    const positions = input.held.map(group => group.position.split(".")).filter(([format]) => format === FORMAT);
    const named = [...new Set(positions.map(([, , , at]) => at?.split("~")[0]).filter((text): text is string => !!text && /^\d{1,15}$/.test(text)))].map(Number);
    const entries = new Set(named.length ? (await tx.execute(sql`SELECT sequence, event_id FROM back_office_revision_entries
      WHERE org_id = ${org} AND sequence = ANY(${sql.param(named)}::bigint[])`)).rows.map(markOf) : []);
    const ahead = ([, , , at, since, , seq]: string[]) => (at !== "0" && !entries.has(at ?? "")) ||
      [since, seq].some(text => text !== undefined && /^\d{1,15}$/.test(text) && Number(text) > latest);
    const behind = (input.cursor ?? 0) > latest || positions.some(ahead);
    const held = new Map<string, Place | null>();
    if (!behind) for (const group of input.held) for (const container of group.containers) held.set(container, placeOf(group.position, container));

    // The containers the caller may hold: the core, and each project whose record they read. Since the
    // core's position only projects whose record changed (or who reads it) can have come or gone.
    const core = held.get("core") ?? null;
    const projects = await rows(tx, sql`SELECT r.id, i.container, r.seq, i.sync_seq, ${recordData("r")} AS data FROM back_office_record_index i
      JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id
      WHERE i.org_id = ${org} AND i.object_id = 'projects' AND i.sync_seq > ${core?.since ?? -1}`);
    const readable = await serve(projects.map(row => row.record));
    const listed = new Set(["core", ...[...held.keys()].filter(container => core && container.startsWith("project:"))]);
    for (const row of projects) {
      if (readable.has(row.id)) listed.add(row.container);
      else listed.delete(row.container);
    }
    // A container read from nothing is read as of now.
    const places = new Map([...listed].map((container): [string, Place] =>
      [container, held.get(container) ?? { since: latest, fresh: true, bound: { seq: -1, after: MIN_ID } }]));

    type Update = BackOfficeContainerPage["updates"][number];
    const updates = new Map<string, Update>();
    for (const [container, place] of places)
      if (place.fresh && place.bound.seq < 0) updates.set(container, { container, reset: true, records: [], removed: [] });
    const update = (container: string) => {
      const found = updates.get(container) ?? { container, reset: false, records: [], removed: [] };
      updates.set(container, found);
      return found;
    };
    const sent = new Set<string>();
    const push = (container: string, record: BackOfficeSyncRecord) => {
      update(container).records.push(record);
      sent.add(record.id);
    };
    let removed = 0, boundary: Bound | null = null;
    const key = (row: Row): Bound => ({ seq: row.sync_seq, after: row.id });
    for (;;) {
      const open = [...places].filter(([, place]) => later({ seq: latest, after: MAX_ID }, place.bound));
      // Each container's next rows in write order, then the first of all of them.
      const found = open.length ? await rows(tx, sql`SELECT x.* FROM unnest(${sql.param(open.map(([container]) => container))}::text[],
          ${sql.param(open.map(([, place]) => place.bound.seq))}::bigint[], ${sql.param(open.map(([, place]) => place.bound.after))}::uuid[]) AS b(container, seq, after)
        CROSS JOIN LATERAL (SELECT r.id, i.container, r.seq, i.sync_seq, ${recordData("r")} AS data${offline} FROM back_office_record_index i
          JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id
          WHERE i.org_id = ${org} AND i.container = b.container AND (i.sync_seq, i.record_id) > (b.seq, b.after) AND i.sync_seq <= ${latest}
          ORDER BY i.sync_seq, i.record_id LIMIT ${PAGE + 1}) x
        ORDER BY x.sync_seq, x.id LIMIT ${PAGE + 1}`) : [];
      const round = found.slice(0, PAGE);
      const cut = found.length > PAGE ? key(round[PAGE - 1]) : null;
      const served = await serve(round.map(row => row.record));
      // Who could read these since the computer's position.
      const changes = new Map<string, z.infer<typeof ChangeSchema>[]>();
      if (round.length) {
        const found = await tx.execute(sql`SELECT record_id, seq, readers FROM back_office_access_changes WHERE org_id = ${org}
          AND record_id = ANY(${sql.param(round.map(row => row.id))}::uuid[]) AND seq > ${Math.min(...round.map(row => places.get(row.container)?.since ?? latest))}`);
        for (const change of found.rows.map(row => ChangeSchema.parse(row))) changes.set(change.record_id, [...(changes.get(change.record_id) ?? []), change]);
      }
      let stopped: Bound | null = null;
      for (const row of round) {
        const place = places.get(row.container);
        if (!place) continue;
        const visible = served.get(row.id);
        // Access changes count readers with finance (access-changes.ts): billing ids go only to who has it.
        const since = actor.finance || !BILLING.includes(row.record.objectId)
          ? (changes.get(row.id) ?? []).filter(change => change.seq > place.since).map(change => readsRecord(change.readers, caller.userId)) : [];
        // Left at the firm (billingOnline): removed where the computer may hold it, as it changed since and the caller reads it or could.
        if (row.offline) {
          if (!place.fresh && (visible || since.includes(true))) {
            update(row.container).removed.push(row.id);
            removed++;
          }
        }
        // Sent unless the computer has it as it is: read from its position on, unchanged since.
        else if (visible && (place.fresh || row.seq > place.since || since.includes(false))) push(row.container, visible);
        // Removed when they could read it at their position or since, and cannot now.
        else if (!visible && since.includes(true)) {
          update(row.container).removed.push(row.id);
          removed++;
        }
        if (sent.size >= PAGE || removed >= REMOVALS) {
          stopped = key(row);
          break;
        }
      }
      boundary = stopped ?? cut;
      if (!boundary) break;
      for (const [container, place] of places) if (later(boundary, place.bound)) places.set(container, { ...place, bound: boundary });
      if (stopped) break;
    }

    // Records that left a container the computer holds since its position (a task moved to another
    // project, into one or out of one): removed there, unless the caller holds and reads them where
    // they are now, and only if the caller could read them at that position or since.
    const left = boundary ? [] : [...places].filter(([, place]) => !place.fresh);
    if (left.length) {
      const moved = (await tx.execute(sql`SELECT DISTINCT b.container AS left, b.since, r.id, i.container, r.seq, i.sync_seq, ${recordData("r")} AS data
        FROM unnest(${sql.param(left.map(([container]) => container))}::text[], ${sql.param(left.map(([, place]) => place.since))}::bigint[]) AS b(container, since)
        JOIN back_office_container_moves m ON m.org_id = ${org} AND m.from_container = b.container AND m.seq > b.since AND m.seq <= ${latest}
        JOIN back_office_record_index i ON i.org_id = m.org_id AND i.record_id = m.record_id
        JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id`)).rows
        .map(row => { const parsed = MoveSchema.parse(row); return { ...parsed, record: parseDirectoryRecord(parsed.data) }; });
      const served = await serve(moved.map(row => row.record));
      const changes = moved.length ? (await tx.execute(sql`SELECT record_id, seq, readers FROM back_office_access_changes WHERE org_id = ${org}
        AND record_id = ANY(${sql.param(moved.map(row => row.id))}::uuid[]) AND seq > ${Math.min(...moved.map(row => row.since))}`)).rows.map(row => ChangeSchema.parse(row)) : [];
      for (const row of moved) {
        const visible = served.has(row.id);
        if (visible && listed.has(row.container)) continue;
        const could = visible || (actor.finance || !BILLING.includes(row.record.objectId)) && changes.some(change => change.record_id === row.id && change.seq > row.since && readsRecord(change.readers, caller.userId));
        const removals = update(row.left).removed;
        if (could && !removals.includes(row.id)) removals.push(row.id);
      }
    }

    // The records this computer just sent, as the firm keeps them.
    if (settle.length)
      for (const record of (await serve(await recordsById(tx, org, settle))).values()) {
        const container = backOfficeRecordContainer(record);
        if (listed.has(container) && !sent.has(record.id) && !(online && (BILLING.includes(record.objectId) || record.objectId === "timeEntries" && !backOfficeOwnTimeEntry(record, caller.userId))))
          push(container, record);
      }
    const views = z.array(BackOfficeViewSchema).parse(root.views);
    const filterIds = views.flatMap(view => [...Object.values(view.filters).flat(), ...(view.filterCriteria?.conditions.flatMap(condition => condition.values) ?? [])])
      .filter((id): id is string => typeof id === "string");
    const filterReadable = await serve(await recordsById(tx, org, filterIds));
    const groups = new Map<string, string[]>();
    for (const [container, place] of places) {
      const at = [FORMAT, epoch, digest(container), mark, ...(boundary
        ? [place.since, place.fresh ? "f" : "i", place.bound.seq, place.bound.after]
        : [latest])].join(".");
      groups.set(at, [...(groups.get(at) ?? []), container]);
    }
    return {
      protocol: BACK_OFFICE_CONTAINER_PROTOCOL,
      nativeLinks: true,
      orderedListFields: true,
      ...online ? { billingOnline: true } : {},
      model: projected,
      views: views.flatMap(view => readableBackOfficeView(view, projected, actor, filterReadable) ?? []),
      held: [...groups].map(([position, containers]) => ({ position, containers })),
      updates: [...updates.values()].filter(item => item.reset || item.records.length || item.removed.length),
      more: boundary !== null,
      cursor: latest,
      behind,
      accepted: [],
      conflicts: [],
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** POST /api/back-office with protocol 2: the queued changes as under protocol 1, then a page by container. */
export async function syncContainers(caller: DataCaller, raw: unknown): Promise<BackOfficeContainerPage> {
  await directoryActor(caller);
  const input = BackOfficeContainerSyncSchema.parse(raw);
  // The changes go exactly as protocol 1's paged sync takes them.
  const legacy = { protocol: 1 as const, cursor: 0, page: { access: null }, changes: input.changes,
    orderedListFields: input.orderedListFields, readOnlyFieldPreviews: input.readOnlyFieldPreviews };
  let receipts: { accepted: string[]; conflicts: { id: string; message: string }[] } = { accepted: [], conflicts: [] };
  if (input.changes.length) receipts = await applyDirectory(caller, legacy);
  const settled = input.changes.flatMap(change => {
    const id = change.kind === "record" ? z.object({ id: z.string().uuid() }).safeParse(change.data) : null;
    return id?.success ? [id.data.id] : [];
  });
  let page = await readContainers(caller, input, settled);
  if (!page) {
    // A firm whose model or index is not up to date yet: brought up to date first, as protocol 1 does.
    await applyDirectory(caller, { ...legacy, changes: [] });
    page = await readContainers(caller, input, settled);
  }
  if (!page) throw new Error("The directory did not finish initializing.");
  return { ...page, ...receipts };
}
