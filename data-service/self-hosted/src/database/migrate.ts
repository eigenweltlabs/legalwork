// Applies this data service's migrations (migrations/*.sql, in name order)
// once each, under an advisory lock so replicas starting together are safe,
// then sets up the Back Office audit authority as the platform's deploy does.
// Every start also restores what the first migration grants on the schema
// itself, which a restore on another server can lose (docs/data-service.md).
// Before an existing database gets new migrations, it is backed up
// (./backup.ts); without a backup nothing is migrated.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseTls } from "@teameigenweltlabs/data-service-core/db/tls";
// The same setup Eigenwelt's platform runs at its deploys.
import { configureBackOfficeAuditAuthority } from "@teameigenweltlabs/data-service-core/back-office/audit-authority";
import { config, VERSION } from "../config";
import { log } from "../log";
import { backUpDatabase } from "./backup";


/**
 * The first migration's grants on the schema itself. pg_restore restores a
 * schema's grants as one statement: from a dump that also names the old
 * server's own roles (Cloud SQL's cloudsqlsuperuser, say) it fails whole, and
 * where the schema is closed to PUBLIC the data service could read nothing.
 * Only what is missing is granted, so a start never needs more rights than it has.
 */
const SCHEMA_GRANTS = `DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'legalwork_tenant', 'SET') THEN GRANT legalwork_tenant TO CURRENT_USER; END IF;
  IF NOT pg_has_role(current_user, 'legalwork_service', 'SET') THEN GRANT legalwork_service TO CURRENT_USER; END IF;
  IF NOT has_schema_privilege('legalwork_tenant', 'public', 'USAGE') THEN GRANT USAGE ON SCHEMA public TO legalwork_tenant; END IF;
  IF NOT has_schema_privilege('legalwork_service', 'public', 'USAGE') THEN GRANT USAGE ON SCHEMA public TO legalwork_service; END IF;
END $$`;

/**
 * The migrations, data-service-core's: DATA_SERVICE_MIGRATIONS, or the
 * folder next to dist/ (the image copies them there), or the package's own
 * (from source: the tests, a local run).
 */
export function migrationsFolder(): string {
  if (process.env.DATA_SERVICE_MIGRATIONS) return fileURLToPath(new URL(process.env.DATA_SERVICE_MIGRATIONS, import.meta.url));
  const beside = fileURLToPath(new URL("../migrations/", import.meta.url));
  if (existsSync(beside)) return beside;
  return path.join(path.dirname(createRequire(import.meta.url).resolve("@teameigenweltlabs/data-service-core/package.json")), "migrations");
}

export async function migrate(databaseUrl = process.env.DATABASE_URL, options: { pgDump?: string } = {}): Promise<string[]> {
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const client = new pg.Client({ connectionString: databaseUrl, ssl: databaseTls() });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('LegalWork.DataService.Migrate.v1'))");
    await client.query(`CREATE TABLE IF NOT EXISTS public.data_service_migrations (
      name text PRIMARY KEY, hash text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    // The backup taken before an update's migrations, until the database serves again: a start
    // that fails and is restarted (a migration that fails, say) does not dump it again each time.
    await client.query(`CREATE TABLE IF NOT EXISTS public.data_service_backups (
      pending text PRIMARY KEY, key text NOT NULL, taken_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map((await client.query<{ name: string; hash: string }>("SELECT name, hash FROM public.data_service_migrations")).rows.map((row) => [row.name, row.hash]));
    const folder = migrationsFolder();
    const files = readdirSync(folder).filter((file) => file.endsWith(".sql")).sort();
    // A database a newer version migrated may hold what this version cannot read or would break:
    // going back takes that version, or the backup taken before it.
    const newer = [...done.keys()].filter((name) => !files.includes(name)).sort();
    if (newer.length > 0) {
      log("data_service_database_newer", { version: VERSION, migrations: newer });
      throw new Error(`this database was migrated by a newer version of the data service (${newer.join(", ")}): run that version or a newer one, or restore the backup taken before it (docs/data-service.md)`);
    }
    const pending: { name: string; sql: string; hash: string }[] = [];
    for (const name of files) {
      const sql = readFileSync(`${folder}/${name}`, "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      const previous = done.get(name);
      if (previous === hash) continue;
      if (previous) throw new Error(`migration ${name} changed after it was applied; add a new migration instead`);
      pending.push({ name, sql, hash });
    }
    // A fresh database has nothing to keep.
    if (pending.length > 0 && done.size > 0 && config.backupBeforeMigrate()) {
      const before = pending.map((migration) => migration.name);
      const attempt = createHash("sha256").update(JSON.stringify(pending.map(({ name, hash }) => [name, hash]))).digest("hex");
      const taken = (await client.query<{ key: string }>("SELECT key FROM public.data_service_backups WHERE pending = $1", [attempt])).rows[0];
      // The same update tried again, with nothing served in between: its backup still stands.
      if (taken) log("data_service_backup_reused", { before, key: taken.key });
      else {
        log("data_service_backup_started", { before });
        const key = await backUpDatabase(client, databaseUrl, options.pgDump);
        await client.query(`INSERT INTO public.data_service_backups (pending, key) VALUES ($1, $2)
          ON CONFLICT (pending) DO UPDATE SET key = excluded.key, taken_at = now()`, [attempt, key]);
        log("data_service_backed_up", { key });
      }
    }
    for (const { name, sql, hash } of pending) {
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.data_service_migrations (name, hash) VALUES ($1, $2)", [name, hash]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      applied.push(name);
      log("data_service_migrated", { name });
    }
    // Up to date and about to serve: the next update backs up what the database holds then.
    await client.query("DELETE FROM public.data_service_backups");
    await client.query(SCHEMA_GRANTS);
    const auditKey = process.env.BACK_OFFICE_AUDIT_ENCRYPTION_KEY?.trim();
    if (auditKey) await configureBackOfficeAuditAuthority(client, auditKey);
    else log("data_service_back_office_audit_unconfigured");
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('LegalWork.DataService.Migrate.v1'))").catch(() => {});
    await client.end();
  }
  return applied;
}
