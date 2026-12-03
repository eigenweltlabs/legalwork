/** A restore on another server can lose the grants on the schema itself
 * (docs/data-service.md): pg_restore applies them as one statement, which fails whole
 * when it also names the old server's own roles. Every start grants them again. */
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { migrate } from "../database/migrate";

const url = process.env.DATABASE_URL ?? "";

async function query<T extends pg.QueryResultRow>(text: string, role?: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (role) await client.query(`SET ROLE ${role}`);
    return (await client.query<T>(text)).rows;
  } finally {
    await client.end();
  }
}

const usage = async () => (await query<{ tenant: boolean; service: boolean }>(
  "SELECT has_schema_privilege('legalwork_tenant', 'public', 'USAGE') AS tenant, has_schema_privilege('legalwork_service', 'public', 'USAGE') AS service",
))[0];

afterAll(async () => {
  await query("GRANT USAGE ON SCHEMA public TO PUBLIC");
});

describe("the data service's grants on its schema", () => {
  it("come back at the next start after a restore lost them, where the schema is closed to PUBLIC", async () => {
    // A hardened database, restored without the schema's grants.
    await query("REVOKE USAGE ON SCHEMA public FROM PUBLIC, legalwork_tenant, legalwork_service");
    expect(await usage()).toEqual({ tenant: false, service: false });
    await expect(query("SELECT count(*) FROM public.projects", "legalwork_tenant")).rejects.toThrow(/permission denied for schema public/);

    expect(await migrate(url)).toEqual([]);

    expect(await usage()).toEqual({ tenant: true, service: true });
    expect(await query("SELECT count(*)::int AS n FROM public.projects", "legalwork_tenant")).toEqual([{ n: 0 }]);
  });

  it("changes nothing when they are in place", async () => {
    expect(await migrate(url)).toEqual([]);
    expect(await usage()).toEqual({ tenant: true, service: true });
  });
});
