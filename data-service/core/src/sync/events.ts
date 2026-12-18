import { databaseTls } from "../db/tls.ts";
// Pokes for connected LegalWork machines (/api/sync/events). Postgres signals
// every change a machine has to fetch (the tables' sync triggers NOTIFY
// `eigenwelt_sync` with the firm and what kind of thing changed, on commit
// only); each platform instance listens on one connection of its own and
// passes the signal to the machines of that firm connected to it. A poke
// names no project or task: each machine pulls, through the routes that check
// what it may see, and nothing leaks through the poke. A Back Office poke may
// name the containers that changed: `core`, any other only as a digest of its
// name, which a machine matches against those it holds.
//
// Postgres, not Redis: one connection per instance, no other service. It
// needs a direct connection (Cloud SQL's socket), never a transaction pooler.

import { Client, type Notification } from "pg";
import { z } from "zod";

/** What changed. `models`, `entitlements`, `settings` and `storage` name parts of the platform's
 * desktop state (GET /api/desktop/state): `models` and `entitlements` come from the platform's own
 * tables (its migration 0064), `settings` and `storage` from desktop_settings and
 * org_storage_connections (migrations/0002). */
const KINDS = ["backOffice", "projects", "wikis", "tasks", "policy", "hub", "models", "entitlements", "settings", "storage"] as const;
export type PokeKind = (typeof KINDS)[number] | "resync";
/** With `backOffice`: the containers that changed (sync-containers.ts), as the record index's
 * trigger names them (`core`, else a digest of the name, migrations/0009); null or absent: any. */
type Poke = (kind: PokeKind, containers?: string[] | null) => void;
type Subscriber = { orgId: string; poke: Poke };

const subscribers = new Set<Subscriber>();
const PayloadSchema = z.object({ org: z.string(), kind: z.enum(KINDS), containers: z.array(z.string()).nullable().optional() });
/** Back off this long before listening again after the connection dropped. */
const RELISTEN_MS = 2_000;

let listening: Promise<void> | null = null;

/** Settles once this instance listens; a new one while it listens again after a drop. */
function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
let ready = deferred();

function payloadOf(message: Notification): unknown {
  try {
    return JSON.parse(message.payload ?? "null");
  } catch {
    return null;
  }
}

function deliver(message: Notification): void {
  const parsed = PayloadSchema.safeParse(payloadOf(message));
  if (!parsed.success) return;
  for (const subscriber of subscribers) {
    if (subscriber.orgId === parsed.data.org) subscriber.poke(parsed.data.kind, parsed.data.containers);
  }
}

/** Listen for the instance's lifetime, again after any drop; signals missed meanwhile become a resync. */
async function listen(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: databaseTls() });
    try {
      await client.connect();
      await client.query("LISTEN eigenwelt_sync");
      client.on("notification", deliver);
      ready.resolve();
      if (attempt > 0) for (const subscriber of subscribers) subscriber.poke("resync");
      await new Promise<void>((resolve) => {
        client.once("error", () => resolve());
        client.once("end", () => resolve());
      });
    } catch (error) {
      console.error("sync events: listening failed", error);
    } finally {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
    }
    ready = deferred();
    await new Promise((resolve) => setTimeout(resolve, RELISTEN_MS));
  }
}

/**
 * Be poked when anything of this firm changes; returns the unsubscribe. The
 * first poke is a resync, once this instance listens: pulling then misses
 * nothing from before, nor from while it was not listening yet.
 */
export function subscribeToSyncPokes(orgId: string, poke: Poke): () => void {
  listening ??= listen();
  const subscriber = { orgId, poke };
  subscribers.add(subscriber);
  void ready.promise.then(() => {
    if (subscribers.has(subscriber)) poke("resync");
  });
  return () => {
    subscribers.delete(subscriber);
  };
}
