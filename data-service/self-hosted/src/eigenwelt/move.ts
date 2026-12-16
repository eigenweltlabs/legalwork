// Moving a hosted firm's data here (docs/data-service.md). While the firm is
// `moving`, Eigenwelt's firm-data routes refuse it and LegalWork pauses; this
// copies every firm-data row and the bytes behind them, page by page and
// resumably, then tells Eigenwelt to send LegalWork here.
//
// Rows arrive as Postgres rendered them in JSON and go back in through
// json_populate_recordset, so every type survives exactly. Triggers stay off
// while a table fills: these rows are history, not new changes to audit,
// notify or capture. The Back Office starts its own signed history here with
// its first change, whose baseline embeds the copied audit rows.

import { sql } from "drizzle-orm";
import { DATA_EXPORT_DIRECTORY, DATA_EXPORT_TABLES, type DataExportPage } from "@teameigenweltlabs/data-service-core/contract";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { objectStore } from "@teameigenweltlabs/data-service-core/storage/object-store";
import { createMoveKey, sealMovedSecret, type MoveKey } from "@teameigenweltlabs/data-service-core/secrets/moving";
import { ownerTransaction } from "../database/owner";
import { log } from "../log";
import * as platform from "./client";
import { requireServiceState, updateServiceState } from "./state";


/** Every platform instance closes the firm's routes within its placement cache (10 s); wait past it. */
const SETTLE_MS = 20_000;

const TABLES: readonly string[] = [...DATA_EXPORT_DIRECTORY, ...DATA_EXPORT_TABLES];

async function insertableColumns(table: string): Promise<string[]> {
  const result = await withServiceDatabase("data-service/move", async () => await db.execute<{ column_name: string }>(sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table} AND is_generated = 'NEVER'
    ORDER BY ordinal_position`));
  return result.rows.map((row) => row.column_name);
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Tables no runtime role may write, as on the platform: the Back Office audit
 * trail. The copy brings their old rows; the owner lets the service role insert
 * them for one page, inside its transaction, so nothing outlives it.
 */
const WRITTEN_ONLY_BY_THE_COPY = new Set(["back_office_audit"]);

/** Inserts one page as the table owner, with the table's own triggers off. */
async function insertPage(table: string, rows: Record<string, unknown>[], moveKey: MoveKey): Promise<void> {
  if (rows.length === 0) return;
  if (!TABLES.includes(table)) throw new Error(`not a firm-data table: ${table}`);
  // Secrets arrive sealed to this run's move key; they are stored sealed with this service's key ring.
  const sealed = rows.map((row) => sealMovedSecret(table, row, moveKey));
  // Only the columns the rows carry: one Eigenwelt's older version does not have yet takes its default here.
  const sent = new Set(sealed.flatMap((row) => Object.keys(row)));
  const columns = (await insertableColumns(table)).filter((column) => sent.has(column)).map(ident).join(", ");
  const grant = WRITTEN_ONLY_BY_THE_COPY.has(table);
  await ownerTransaction(async (client) => {
    await client.query(`ALTER TABLE public.${ident(table)} DISABLE TRIGGER USER`);
    if (grant) await client.query(`GRANT INSERT ON public.${ident(table)} TO legalwork_service`);
    await client.query("SET LOCAL ROLE legalwork_service");
    await client.query(`INSERT INTO public.${ident(table)} (${columns}) OVERRIDING SYSTEM VALUE
      SELECT ${columns} FROM json_populate_recordset(NULL::public.${ident(table)}, $1::json)
      ON CONFLICT DO NOTHING`, [JSON.stringify(sealed)]);
    await client.query("RESET ROLE");
    if (grant) await client.query(`REVOKE INSERT ON public.${ident(table)} FROM legalwork_service`);
    await client.query(`ALTER TABLE public.${ident(table)} ENABLE TRIGGER USER`);
  });
}

/** One page of a table. A table Eigenwelt's older version does not have yet holds nothing there. */
async function exportPage(platformUrl: string, table: string, offset: number, moveKey: string): Promise<DataExportPage> {
  try {
    return await platform.exportPage(platformUrl, table, offset, moveKey);
  } catch (error) {
    if (!(offset === 0 && error instanceof platform.PlatformError && error.status === 400 && error.code === "invalid_request")) throw error;
    log("data_service_move_table_unknown", { table });
    return { table, rows: [], objectKeys: [], nextOffset: null };
  }
}

/** Serial columns continue after the copied ids. */
async function advanceSequences(): Promise<void> {
  await ownerTransaction(async (client) => {
    // Each row names its own schema: Postgres may call pg_get_serial_sequence
    // before it filters on table_schema, and a catalog table such as pg_proc
    // is not in public.
    const serials = await client.query<{ table_name: string; column_name: string; sequence: string }>(`
      SELECT table_name, column_name, pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) AS sequence
      FROM information_schema.columns
      WHERE table_schema = 'public' AND pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) IS NOT NULL`);
    for (const row of serials.rows) {
      await client.query(`SELECT setval($1, GREATEST((SELECT COALESCE(max(${ident(row.column_name)}), 0) FROM public.${ident(row.table_name)}), 1))`, [row.sequence]);
    }
  });
}

/** Copies the firm's hosted data, resuming where an earlier run stopped, then activates. */
export async function moveFirmData(options: { settleMs?: number } = {}): Promise<void> {
  let state = requireServiceState();
  if (state.status !== "moving") return;
  const progress = state.moveProgress ?? { table: "", offset: 0 };
  if (progress.table === "") await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? SETTLE_MS));
  const store = objectStore();
  // Made for this run and never stored: a run after a restart makes a new one.
  const moveKey = createMoveKey();
  let start = progress.table === "" ? 0 : Math.max(0, TABLES.indexOf(progress.table));
  let offset = progress.table === "" ? 0 : progress.offset;
  for (let index = start; index < TABLES.length; index += 1) {
    const table = TABLES[index];
    let next: number | null = index === start ? offset : 0;
    let copied = 0;
    while (next !== null) {
      state = requireServiceState();
      const page = await exportPage(state.platformUrl, table, next, moveKey.publicKey);
      await insertPage(table, page.rows, moveKey);
      for (const key of page.objectKeys) {
        if ((await store.size(key)) !== null) continue;
        try {
          await store.put(key, await platform.exportObject(state.platformUrl, key));
        } catch (error) {
          // Gone at Eigenwelt too (an upload nobody finished, swept since): nothing to copy, and
          // whoever needs it uploads it again. Anything else stops the copy, to be tried again.
          if (!(error instanceof platform.PlatformError && error.status === 404)) throw error;
          log("data_service_move_object_missing", { table, key });
        }
      }
      copied += page.rows.length;
      next = page.nextOffset;
      await updateServiceState({ moveProgress: { table, offset: next ?? 0 } });
    }
    log("data_service_move_table", { table, rows: copied });
    start = index + 1;
    offset = 0;
  }
  await advanceSequences();
  state = requireServiceState();
  await platform.activate(state.platformUrl);
  await updateServiceState({ status: "active", moveProgress: null });
  log("data_service_move_complete", { orgId: state.orgId });
}
