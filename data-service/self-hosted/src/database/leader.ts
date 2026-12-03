// Which replica talks to Eigenwelt (docs/data-service.md). Every replica serves
// requests; the one holding this Postgres lock also pairs, copies a hosted
// firm's data, polls and runs the jobs. The lock lives on its own connection,
// so it goes with that replica and another one takes over.

import pg from "pg";
import { databaseTls } from "@teameigenweltlabs/data-service-core/db/tls";

const LOCK = "LegalWork.DataService.Leader.v1";
const HEARTBEAT_MS = 15_000;

export type Leadership = { release: () => Promise<void> };

/**
 * Takes the lock unless another replica holds it (then null). `onLost` runs
 * once if the lock's connection breaks: this replica must stop its background
 * work then, as another may already have taken over.
 */
export async function tryLead(onLost: (error: Error) => void, databaseUrl = process.env.DATABASE_URL): Promise<Leadership | null> {
  const client = new pg.Client({ connectionString: databaseUrl, ssl: databaseTls(), keepAlive: true, query_timeout: 10_000 });
  let leading = false;
  let heartbeat: NodeJS.Timeout | undefined;
  const stop = () => {
    leading = false;
    clearInterval(heartbeat);
    return client.end().catch(() => {});
  };
  const lost = (error: Error) => {
    if (!leading) return;
    void stop();
    onLost(error);
  };
  client.on("error", lost);
  client.on("end", () => lost(new Error("the lock's connection closed")));

  await client.connect();
  try {
    const { rows } = await client.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS held", [LOCK]);
    if (!rows[0]?.held) {
      await stop();
      return null;
    }
    // If this replica vanishes without closing the connection, Postgres frees the lock after a minute of silence.
    await client.query("SET idle_session_timeout = '60s'");
  } catch (error) {
    await stop();
    throw error;
  }

  leading = true;
  heartbeat = setInterval(() => void client.query("SELECT 1").catch(lost), HEARTBEAT_MS);
  heartbeat.unref();
  return { release: async () => { await stop(); } };
}
