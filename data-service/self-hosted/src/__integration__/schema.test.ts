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
