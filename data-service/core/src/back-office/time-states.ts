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

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
/**
 * The firm's invoice sequence row, once: the old sequence record's number (the firm wrote it, a safe
 * whole number; anything else ends the sequence, as it did), and its invoices counted by number into
 * back_office_invoice_numbers (the only read of all invoices; its trigger keeps them from then on).
 */
async function seedInvoiceSequence(tx: Tx, orgId: string) {
  const made = await tx.execute(sql`INSERT INTO back_office_time_states (org_id, id, kind, number, data, revision)
    SELECT ${orgId}, ${SEQUENCE_ID}, 'sequence', COALESCE((SELECT CASE WHEN r.data #> '{values,number}' IS NULL OR jsonb_typeof(r.data #> '{values,number}') = 'null' THEN 0
        WHEN jsonb_typeof(r.data #> '{values,number}') = 'number' AND (r.data #>> '{values,number}')::numeric BETWEEN 0 AND ${MAX_SAFE}
          AND (r.data #>> '{values,number}')::numeric = trunc((r.data #>> '{values,number}')::numeric) THEN (r.data #>> '{values,number}')::bigint
        ELSE ${MAX_SAFE} END FROM back_office_records r WHERE r.org_id = ${orgId} AND r.id = ${SEQUENCE_ID}), 0), '{}'::jsonb, 0
    WHERE NOT EXISTS (SELECT 1 FROM back_office_time_states t WHERE t.org_id = ${orgId} AND t.id = ${SEQUENCE_ID}) ON CONFLICT DO NOTHING RETURNING id`);
  if (!made.rows.length) return;
  await tx.execute(sql`DELETE FROM back_office_invoice_numbers WHERE org_id = ${orgId}`);
  await tx.execute(sql`INSERT INTO back_office_invoice_numbers (org_id, number, invoices)
    SELECT ${orgId}, n.number, count(*) FROM (SELECT back_office_invoice_number(r.data) AS number FROM back_office_records r
      WHERE r.org_id = ${orgId} AND r.object_id = 'invoices') n WHERE n.number IS NOT NULL GROUP BY n.number`);
}

/**
 * The next invoice number under the sequence row's lock, refused as the timesheet always refused it:
 * `reconcile` while two of the firm's invoices share a number or one is below 1 or past the safe
 * integers, `exhausted` past them; else the higher of the sequence and the firm's highest number, plus
 * one. Index reads of back_office_invoice_numbers, not of the invoices.
 */
export async function nextInvoiceNumber(tx: Tx, orgId: string): Promise<number | "reconcile" | "exhausted"> {
  await seedInvoiceSequence(tx, orgId);
  const [row] = z.array(z.object({ reconcile: z.boolean(), next: z.coerce.number().nullable() })).parse((await tx.execute(sql`SELECT
      n.shared OR n.invalid AS reconcile, CASE WHEN s.next <= ${MAX_SAFE} THEN s.next::bigint END AS next
    FROM (SELECT EXISTS (SELECT 1 FROM back_office_invoice_numbers WHERE org_id = ${orgId} AND invoices > 1) AS shared,
        COALESCE(min(number) < 1 OR max(number) > ${MAX_SAFE}, false) AS invalid, max(number) AS high
      FROM back_office_invoice_numbers WHERE org_id = ${orgId}) n
    CROSS JOIN LATERAL (SELECT GREATEST(t.number::numeric, COALESCE(n.high, 0)) + 1 AS next FROM back_office_time_states t
      WHERE t.org_id = ${orgId} AND t.id = ${SEQUENCE_ID}) s`)).rows);
  if (row.reconcile) return "reconcile";
  if (row.next === null) return "exhausted";
  await tx.update(backOfficeTimeStates).set({ number: row.next, revision: sql`${backOfficeTimeStates.revision} + 1` })
    .where(and(eq(backOfficeTimeStates.orgId, orgId), eq(backOfficeTimeStates.id, SEQUENCE_ID)));
  return row.next;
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
            -- An issued invoice's number for the unique index only when no other row has it: invoices that share one move as they are.
            CASE WHEN n.number IS NOT NULL AND row_number() OVER (PARTITION BY n.number ORDER BY m.id) = 1 AND NOT EXISTS (SELECT 1 FROM back_office_time_states x
              WHERE x.org_id = ${orgId} AND x.kind = 'invoice' AND x.number = n.number) THEN n.number END,
            (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(m.data) e WHERE e.key IN ('timesheet', 'issuedInvoice', 'invoiceCreateDigest', 'timePolicy')),
            m.revision
          FROM m CROSS JOIN LATERAL (SELECT CASE m.object_id WHEN 'timeEntries' THEN 'entry' WHEN 'invoices' THEN 'invoice' ELSE 'policy' END AS kind) k
          CROSS JOIN LATERAL (SELECT CASE WHEN k.kind = 'invoice' AND jsonb_typeof(m.data #> '{issuedInvoice,number}') = 'number'
            AND (m.data #>> '{issuedInvoice,number}') ~ '^[0-9]{1,18}$' THEN (m.data #>> '{issuedInvoice,number}')::bigint END AS number) n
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
