// Before new migrations change the schema, the data service writes a pg_dump
// of its database to the firm's bucket (docs/data-service.md). If an update goes
// wrong, the firm restores it into an empty database and starts the previous
// version.
//
// Most tables force row security, so even their owner reads nothing without a
// policy. pg_dump therefore reads as legalwork_backup: no login, read-only, and
// let through by a SELECT policy on each such table. It takes nothing from the
// owner, who could turn row security off anyway.

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { databaseTls } from "@teameigenweltlabs/data-service-core/db/tls";
import { objectStore } from "@teameigenweltlabs/data-service-core/storage/object-store";
import { VERSION } from "../config";

/** Gives legalwork_backup read access to every table, including ones a migration added since the last backup. */
const BACKUP_ACCESS = `DO $$
DECLARE
  s record;
  t record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'legalwork_backup') THEN
    CREATE ROLE legalwork_backup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT pg_has_role(current_user, 'legalwork_backup', 'SET') THEN
    EXECUTE 'GRANT legalwork_backup TO CURRENT_USER';
  END IF;
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO legalwork_backup', s.nspname);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO legalwork_backup', s.nspname);
    EXECUTE format('GRANT SELECT ON ALL SEQUENCES IN SCHEMA %I TO legalwork_backup', s.nspname);
  END LOOP;
  FOR t IN SELECT c.oid::regclass AS rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'data_service_backup') LOOP
    EXECUTE format('CREATE POLICY data_service_backup ON %s FOR SELECT TO legalwork_backup USING (true)', t.rel);
  END LOOP;
END $$`;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** pg_dump's view of DATABASE_URL: the password apart (not on its command line), and our TLS settings in libpq's words. */
async function dumpTarget(databaseUrl: string): Promise<{ connection: string; password: string; cleanup: () => Promise<void> }> {
  const url = new URL(databaseUrl);
  const password = decodeURIComponent(url.password);
  url.password = "";
  const tls = databaseTls({ ...process.env, DATABASE_URL: databaseUrl });
  if (!tls) return { connection: url.toString(), password, cleanup: async () => {} };
  const dir = await mkdtemp(join(tmpdir(), "data-service-backup-"));
  await writeFile(join(dir, "ca.pem"), tls.ca, { mode: 0o600 });
  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.set("sslrootcert", join(dir, "ca.pem"));
  if (isIP(url.hostname)) {
    url.searchParams.set("hostaddr", url.hostname);
    url.hostname = tls.servername;
  }
  return { connection: url.toString(), password, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * Dumps the database to `backups/data-service/` in the firm's bucket and
 * answers the object's key. Throws, leaving no object behind, if either the
 * dump or the upload fails.
 */
export async function backUpDatabase(owner: pg.Client, databaseUrl: string, pgDump = "pg_dump", label = `before-${VERSION}`): Promise<string> {
  await owner.query(BACKUP_ACCESS);
  const key = `backups/data-service/${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.dump`;
  const target = await dumpTarget(databaseUrl);
  try {
    const child = spawn(pgDump, ["--format=custom", "--role=legalwork_backup", "--enable-row-security", `--dbname=${target.connection}`], {
      env: { ...process.env, PGPASSWORD: target.password },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString(); });
    const exited = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    const uploaded = objectStore().putStream(key, child.stdout);
    // pg_dump would block on a full pipe once nobody reads it.
    void uploaded.catch(() => child.kill());
    const [exit, upload] = await Promise.allSettled([exited, uploaded]);
    if (exit.status === "fulfilled" && exit.value === 0 && upload.status === "fulfilled") return key;
    await objectStore().remove([key]).catch(() => {});
    if (exit.status === "rejected") throw new Error(`database backup failed: ${message(exit.reason)}`);
    if (exit.value !== 0) throw new Error(`database backup failed: pg_dump exited with ${exit.value}: ${stderr.trim()}`);
    throw new Error(`database backup failed: ${upload.status === "rejected" ? message(upload.reason) : "upload failed"}`);
  } finally {
    await target.cleanup();
  }
}

/**
 * A backup on request (`main.js backup`), to move the data service to another
 * host: on managed Postgres nobody else can read every row (docs/data-service.md).
 */
export async function backUpOnRequest(databaseUrl = process.env.DATABASE_URL, pgDump = "pg_dump"): Promise<string> {
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const owner = new pg.Client({ connectionString: databaseUrl, ssl: databaseTls() });
  await owner.connect();
  try {
    return await backUpDatabase(owner, databaseUrl, pgDump, VERSION);
  } finally {
    await owner.end();
  }
}
