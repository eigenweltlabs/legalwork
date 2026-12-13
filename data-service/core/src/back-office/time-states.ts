// A record's billing state (migrations/0015): what the firm's timesheet kept in hidden keys of the
// record's JSON (`timesheet`, `issuedInvoice` and `invoiceCreateDigest`, `timePolicy`) is a row of
// back_office_time_states with the same keys in `data`, and the firm's last invoice number its
// `sequence` row. Records not moved yet keep their keys; every reader takes the row, else the keys.
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type Tx } from "../db/client.ts";
import { backOfficeTimeStates } from "../db/schema.ts";
import { BACKFILL, asBackfill } from "./task-records.ts";
import { invoiceSequenceObject, stableId, timesheetPolicyObject } from "./timesheet-storage.ts";

/** The id of the firm's invoice number row: the old sequence record's. */
export const SEQUENCE_ID = stableId([invoiceSequenceObject]);

/** The record's JSON with its billing state, from its row or still in its keys (none: no record). */
export async function timeStateOf(tx: Tx, orgId: string, recordId: string) {
  const [row] = (await tx.execute(sql`SELECT r.data || COALESCE(t.data, '{}'::jsonb) AS data FROM back_office_records r
    LEFT JOIN back_office_time_states t ON t.org_id = r.org_id AND t.id = r.id WHERE r.org_id = ${orgId} AND r.id = ${recordId}`)).rows;
  return row && z.record(z.string(), z.unknown()).parse(row.data);
}

type TimeState = Omit<typeof backOfficeTimeStates.$inferInsert, "orgId">;
export async function putTimeState(tx: Tx, orgId: string, state: TimeState) {
  const { id, ...set } = state;
  await tx.insert(backOfficeTimeStates).values({ orgId, id, ...set })
    .onConflictDoUpdate({ target: [backOfficeTimeStates.orgId, backOfficeTimeStates.id], set });
}

/**
 * The firm's invoice number row, once: the highest of its numeric invoice numbers (whole digits,
 * up to 15) and of the old sequence record (the only scan of all invoices; issueInvoice did it at
 * every invoice).
 */
async function seedInvoiceSequence(tx: Tx, orgId: string) {
  await tx.execute(sql`INSERT INTO back_office_time_states (org_id, id, kind, number, data, revision)
    SELECT ${orgId}, ${SEQUENCE_ID}, 'sequence', GREATEST(
      (SELECT max(trim(r.data->'values'->>'invoiceNumber')::bigint) FROM back_office_records r WHERE r.org_id = ${orgId} AND r.object_id = 'invoices'
        AND jsonb_typeof(r.data->'values'->'invoiceNumber') = 'string' AND trim(r.data->'values'->>'invoiceNumber') ~ '^[0-9]{1,15}$'),
      (SELECT floor((r.data->'values'->>'number')::numeric)::bigint FROM back_office_records r WHERE r.org_id = ${orgId} AND r.id = ${SEQUENCE_ID}
        AND jsonb_typeof(r.data->'values'->'number') = 'number' AND (r.data->'values'->>'number')::numeric < 1e15), 0), '{}'::jsonb, 0
    WHERE NOT EXISTS (SELECT 1 FROM back_office_time_states t WHERE t.org_id = ${orgId} AND t.id = ${SEQUENCE_ID}) ON CONFLICT DO NOTHING`);
}

/** The next invoice number, taken under the sequence row's lock; the unique index keeps issued numbers apart. */
export async function nextInvoiceNumber(tx: Tx, orgId: string) {
  await seedInvoiceSequence(tx, orgId);
  const [row] = await tx.update(backOfficeTimeStates).set({ number: sql`${backOfficeTimeStates.number} + 1`, revision: sql`${backOfficeTimeStates.revision} + 1` })
    .where(and(eq(backOfficeTimeStates.orgId, orgId), eq(backOfficeTimeStates.id, SEQUENCE_ID))).returning({ number: backOfficeTimeStates.number });
  return z.number().int().positive().safe().parse(row.number);
}

/** An invoice record written as any record (older LegalWork) with a higher numeric number: the sequence follows it. */
export async function raiseInvoiceSequence(tx: Tx, orgId: string, value: unknown) {
  const number = typeof value === "string" && /^\d{1,15}$/.test(value.trim()) ? Number(value.trim()) : 0;
  if (number > 0) await tx.update(backOfficeTimeStates).set({ number, revision: sql`${backOfficeTimeStates.revision} + 1` })
    .where(and(eq(backOfficeTimeStates.orgId, orgId), eq(backOfficeTimeStates.id, SEQUENCE_ID), sql`${backOfficeTimeStates.number} < ${number}`));
}

/**
 * Whether all of the firm's records are moved: `moved` in its sequence row's data (not a row of
 * back_office_backfills, whose list older firms' answers name).
 */
export async function timeStatesMoved(tx: Pick<Tx, "select">, orgId: string) {
  return (await tx.select({ id: backOfficeTimeStates.id }).from(backOfficeTimeStates).where(and(eq(backOfficeTimeStates.orgId, orgId),
    eq(backOfficeTimeStates.id, SEQUENCE_ID), sql`${backOfficeTimeStates.data} ? 'moved'`))).length > 0;
}

const KEYED = sql.raw(`((r.object_id = '${timesheetPolicyObject}' AND r.data ? 'timePolicy') OR (r.object_id = 'invoices' AND (r.data ? 'issuedInvoice' OR r.data ? 'invoiceCreateDigest'))
  OR (r.object_id = 'timeEntries' AND r.data ? 'timesheet'))`);
const text = (path: string) => sql.raw(`CASE WHEN jsonb_typeof(m.data #> '${path}') = 'string' THEN m.data #>> '${path}' END`);

/**
 * Moves the records that still have billing keys, in signed batches of the caller's transaction
 * (`timeStates.backfill`): billing rules, then invoices (the sequence first), then time entries; each
 * batch writes the rows and takes the keys out of the records, so a record that still has its keys is
 * one not moved (a move interrupted resumes with it). Past `until` it stops after a batch; once no
 * record has keys, the sequence row is marked `moved` (timeStatesMoved). Answers whether some are left.
 */
export async function backfillTimeStates(tx: Tx, orgId: string, until = Infinity) {
  if (await timeStatesMoved(tx, orgId)) return false;
  return asBackfill(tx, async () => {
    await seedInvoiceSequence(tx, orgId);
    for (let first = true; ; first = false) {
      if (!first && Date.now() > until) return true;
      const moved = await tx.execute(sql`WITH m AS (
          SELECT r.id, r.object_id, r.data, r.revision FROM back_office_records r WHERE r.org_id = ${orgId} AND ${KEYED}
          ORDER BY CASE r.object_id WHEN 'timeEntries' THEN 2 WHEN 'invoices' THEN 1 ELSE 0 END, r.id LIMIT ${BACKFILL.batch}),
        s AS (INSERT INTO back_office_time_states (org_id, id, kind, record_id, worker_id, matter_id, project_id, service_date, status, number, data, revision)
          SELECT ${orgId}, m.id, k.kind, m.id,
            CASE WHEN k.kind = 'entry' THEN ${text("{timesheet,entry,workerId}")} END,
            CASE k.kind WHEN 'entry' THEN ${text("{timesheet,entry,matterId}")} WHEN 'invoice' THEN ${text("{values,matter}")} END,
            CASE WHEN k.kind = 'entry' THEN ${text("{timesheet,entry,projectId}")} END,
            CASE k.kind WHEN 'entry' THEN (${text("{timesheet,entry,date}")})::date WHEN 'invoice' THEN left(${text("{issuedInvoice,issuedAt}")}, 10)::date END,
            CASE k.kind WHEN 'entry' THEN ${text("{timesheet,entry,status}")} WHEN 'invoice' THEN 'issued' END,
            CASE WHEN k.kind = 'invoice' AND jsonb_typeof(m.data #> '{issuedInvoice,number}') = 'number' THEN (m.data #>> '{issuedInvoice,number}')::bigint END,
            (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(m.data) e WHERE e.key IN ('timesheet', 'issuedInvoice', 'invoiceCreateDigest', 'timePolicy')),
            m.revision
          FROM m CROSS JOIN LATERAL (SELECT CASE m.object_id WHEN 'timeEntries' THEN 'entry' WHEN 'invoices' THEN 'invoice' ELSE 'policy' END AS kind) k
          RETURNING id)
      UPDATE back_office_records r SET data = r.data - 'timesheet' - 'issuedInvoice' - 'invoiceCreateDigest' - 'timePolicy'
        FROM s WHERE r.org_id = ${orgId} AND r.id = s.id RETURNING r.id`);
      if (moved.rows.length < BACKFILL.batch) break;
    }
    await tx.update(backOfficeTimeStates).set({ data: { moved: true }, revision: sql`${backOfficeTimeStates.revision} + 1` })
      .where(and(eq(backOfficeTimeStates.orgId, orgId), eq(backOfficeTimeStates.id, SEQUENCE_ID)));
    return false;
  }, "timeStates.backfill");
}
