// The database owner's own connection, for what only the owner may do: run
// migrations and fill tables with their triggers off during a move. Every
// request and job uses @/db/client, which always acts as a scoped role.

import pg from "pg";
import { databaseTls } from "@teameigenweltlabs/data-service-core/db/tls";

let pool: pg.Pool | null = null;

function ownerPool(): pg.Pool {
  pool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseTls(), max: 2 });
  return pool;
}

/** Runs `work` in one transaction on an owner connection. */
export async function ownerTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await ownerPool().connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function closeOwnerPool(): Promise<void> {
  await pool?.end();
  pool = null;
}
