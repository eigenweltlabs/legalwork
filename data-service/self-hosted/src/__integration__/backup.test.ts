/** Before an update migrates the firm's database, the data service backs it up
 * to the firm's bucket; without a backup it migrates nothing. pg_dump itself is
 * played by a script that records how it was called. */
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { objectStore } from "@teameigenweltlabs/data-service-core/storage/object-store";
import { backUpOnRequest } from "../database/backup";
import { migrate, migrationsFolder } from "../database/migrate";

const url = process.env.DATABASE_URL ?? "";
let dir = "";
let pgDump = "";

async function backups(): Promise<string[]> {
  const listing = await (await fetch(`${process.env.STORAGE_S3_ENDPOINT}/${process.env.STORAGE_S3_BUCKET}?prefix=backups/`)).text();
  return [...listing.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1]);
}

async function query<T extends pg.QueryResultRow>(text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return (await client.query<T>(text)).rows; } finally { await client.end(); }
}

const applied = async () => (await query<{ name: string }>("SELECT name FROM data_service_migrations")).map((row) => row.name);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "data-service-backup-test-"));
  // The release's migrations, and one that an update brings.
  await cp(migrationsFolder(), join(dir, "migrations"), { recursive: true });
  await writeFile(join(dir, "migrations", "9999_update_probe.sql"), "SELECT 1;\n");
  vi.stubEnv("DATA_SERVICE_MIGRATIONS", `${join(dir, "migrations")}/`);
  pgDump = join(dir, "pg_dump");
  await writeFile(pgDump, [
    "#!/bin/sh",
    `printf '%s\\n' "$@" > "${dir}/args"`,
    `printf '%s' "$PGPASSWORD" > "${dir}/password"`,
    "printf 'dump of the firm database'",
    'exit "${PG_DUMP_EXIT:-0}"',
    "",
  ].join("\n"));
  await chmod(pgDump, 0o755);
});

afterAll(async () => {
  // The test update is no release's: later tests start this database with the release's migrations.
  await query("DELETE FROM data_service_migrations WHERE name = '9999_update_probe.sql'");
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("backing up before migrating", () => {
  it("migrates nothing when the backup fails, and leaves no partial backup", async () => {
    vi.stubEnv("PG_DUMP_EXIT", "3");
    await expect(migrate(url, { pgDump })).rejects.toThrow(/pg_dump exited with 3/);
    expect(await applied()).not.toContain("9999_update_probe.sql");
    expect(await backups()).toEqual([]);
  });

  it("writes a backup to the firm's bucket, then applies the update's migrations", async () => {
    vi.stubEnv("PG_DUMP_EXIT", "0");
    expect(await migrate(url, { pgDump })).toEqual(["9999_update_probe.sql"]);
    const keys = await backups();
    expect(keys).toEqual([expect.stringMatching(/^backups\/data-service\/.+-before-development\.dump$/)]);
    expect((await objectStore().get(keys[0]))?.toString()).toBe("dump of the firm database");

    // pg_dump reads as the backup role, and gets the password by environment, not on its command line.
    const withoutPassword = new URL(url);
    withoutPassword.password = "";
    expect((await readFile(join(dir, "args"), "utf8")).trim().split("\n"))
      .toEqual(["--format=custom", "--role=legalwork_backup", "--enable-row-security", `--dbname=${withoutPassword}`]);
    expect(await readFile(join(dir, "password"), "utf8")).toBe(decodeURIComponent(new URL(url).password));

    // Every table that forces row security lets the backup role read it.
    expect(await query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relrowsecurity AND n.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'data_service_backup')`)).toEqual([]);
  });

  it("backs nothing up when there is nothing to migrate", async () => {
    expect(await migrate(url, { pgDump })).toEqual([]);
    expect(await backups()).toHaveLength(1);
  });

  it("backs up once for an update that fails, however often it is restarted, and anew once it served", async () => {
    const failing = join(dir, "migrations", "99990_update_fails.sql");
    await writeFile(failing, "SELECT 1 / 0;\n");
    const before = (await backups()).length;
    for (let restart = 0; restart < 3; restart++) await expect(migrate(url, { pgDump })).rejects.toThrow(/division by zero/);
    expect(await backups()).toHaveLength(before + 1);
    expect(await applied()).not.toContain("99990_update_fails.sql");
    // Fixed, it serves: the backup no longer stands for what the database holds next time.
    await rm(failing);
    expect(await migrate(url, { pgDump })).toEqual([]);
    expect(await query("SELECT * FROM data_service_backups")).toEqual([]);
  });

  it("refuses to start on a database a newer version migrated", async () => {
    const probe = join(dir, "migrations", "9999_update_probe.sql");
    await rm(probe);
    try {
      await expect(migrate(url, { pgDump })).rejects.toThrow("this database was migrated by a newer version of the data service (9999_update_probe.sql)");
    } finally {
      await writeFile(probe, "SELECT 1;\n");
    }
    expect(await migrate(url, { pgDump })).toEqual([]);
  });

  it("writes one on request too, to move to another host, reading every row through the backup role", async () => {
    const key = await backUpOnRequest(url, pgDump);
    expect(key).toMatch(/^backups\/data-service\/[^/]+\.dump$/);
    expect(key).not.toContain("-before-");
    expect(await backups()).toContain(key);
    expect((await readFile(join(dir, "args"), "utf8")).split("\n")).toEqual(expect.arrayContaining(["--role=legalwork_backup", "--enable-row-security"]));
  });
});
