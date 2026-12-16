import { databaseTls } from "./tls.ts";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool, type QueryConfig } from "pg";
import * as schema from "./schema.ts";
import { databaseContext } from "./context.ts";
import { databaseRoles } from "./roles.ts";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: databaseTls(),
  max: 5,
});

const ownerDb = drizzle(pool, { schema });

function context() {
  const current = databaseContext.getStore();
  if (!current) throw new Error("Database access requires an explicit tenant or service context");
  return current;
}

/** Checked names (db/roles.ts), so quoting them is enough. */
function setRole(kind: "tenant" | "service"): string {
  return `SET LOCAL ROLE "${databaseRoles()[kind]}"`;
}

// Standalone queries use short transactions. A request doing network I/O or
// streaming must not hold a database connection for its entire lifetime.
const adapter = {
  async query(query: string | QueryConfig, values?: unknown[]) {
    const scope = context();
    const client = await pool.connect();
    let discardConnection = false;
    try {
      await client.query("BEGIN");
      await client.query(setRole(scope.kind));
      await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)",
        [scope.kind === "tenant" ? scope.orgId ?? "" : "", scope.kind === "tenant" ? scope.userId ?? "" : ""]);
      const result = await client.query(query, values);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => { discardConnection = true; });
      throw error;
    } finally {
      client.release(discardConnection);
    }
  },
};
// Drizzle's query paths only require query(). Its transaction path is handled
// explicitly below so BEGIN/configuration/the callback use one connection.
const scopedDb = drizzle(adapter as unknown as Pool, { schema });

export const db: typeof scopedDb = new Proxy(scopedDb, {
  get(target, property) {
    if (property === "transaction") return transaction;
    const active = databaseContext.getStore()?.transaction ?? target;
    const value = Reflect.get(active, property);
    return typeof value === "function" ? value.bind(active) : value;
  },
});

export type Db = typeof db;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const transaction: Db["transaction"] = async (run, config) => {
  const scope = context();
  if (scope.transaction) {
    return scope.transaction.transaction(tx => databaseContext.run({ ...scope, transaction: tx }, () => run(tx)));
  }
  return ownerDb.transaction(async tx => {
    await tx.execute(sql.raw(setRole(scope.kind)));
    await tx.execute(sql`SELECT set_config('app.org_id', ${scope.kind === "tenant" ? scope.orgId ?? "" : ""}, true),
      set_config('app.user_id', ${scope.kind === "tenant" ? scope.userId ?? "" : ""}, true)`);
    return databaseContext.run({ ...scope, transaction: tx }, () => run(tx));
  }, config);
};

/**
 * Serialize all money mutations for one org (credit sync vs grant processing).
 * Transaction-scoped advisory lock: released automatically at commit/rollback.
 */
export async function withOrgLock<T>(
  orgId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${orgId}))`);
    return fn(tx);
  });
}
