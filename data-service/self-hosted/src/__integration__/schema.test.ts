/** This service's database, migrated, has every table, view and column the
 * firm-data code reads and writes (the package's Drizzle schema). */
import * as schema from "@teameigenweltlabs/data-service-core/db/schema";
import { getTableConfig, getViewConfig, PgTable, PgView } from "drizzle-orm/pg-core";
import pg from "pg";
import { expect, it } from "vitest";

it("has every column of the firm-data schema", async () => {
  const declared: string[] = [];
  for (const value of Object.values(schema)) {
    if (value instanceof PgTable) {
      const { name, columns } = getTableConfig(value);
      declared.push(...columns.map((column) => `${name}.${column.name}`));
    } else if (value instanceof PgView) {
      const { name, selectedFields } = getViewConfig(value);
      declared.push(...Object.values(selectedFields).map((column) => `${name}.${(column as { name: string }).name}`));
    }
  }
  expect(declared.length).toBeGreaterThan(200);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ column: string }>(
      "SELECT table_name || '.' || column_name AS column FROM information_schema.columns WHERE table_schema = 'public'");
    const present = new Set(rows.map((row) => row.column));
    expect(declared.filter((column) => !present.has(column))).toEqual([]);
  } finally {
    await client.end();
  }
});

it("indexes Back Office revisions by entity (migrations/0001)", async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ definition: string }>(
      "SELECT indexdef AS definition FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'back_office_revision_entries_entity'");
    expect(rows.map((row) => row.definition)).toEqual([
      "CREATE INDEX back_office_revision_entries_entity ON public.back_office_revision_entries USING btree (org_id, ((proof ->> 'entityKey'::text)), sequence)",
    ]);
  } finally {
    await client.end();
  }
});

it("pokes machines when desktop settings or team storage change (migrations/0002)", async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ trigger: string }>(
      `SELECT tgrelid::regclass::text || ':' || tgname || ':' || encode(tgargs, 'escape') AS trigger FROM pg_trigger
       WHERE tgname IN ('desktop_settings_sync_poke', 'org_storage_connections_sync_poke') ORDER BY 1`);
    expect(rows.map((row) => row.trigger)).toEqual([
      "desktop_settings:desktop_settings_sync_poke:settings\\000",
      "org_storage_connections:org_storage_connections_sync_poke:storage\\000",
    ]);
  } finally {
    await client.end();
  }
});
