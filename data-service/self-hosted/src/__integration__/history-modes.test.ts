/** History by type (migrations/0014): the capture of signed rows as before, release on first
 * write, plain versions, access entries, and a signed history from before the migration that
 * verifies unchanged after it, also from nothing. Writes go through withBackOfficeRevisions as
 * a firm's requests do; "before the migration" is 0000's back_office_revision_capture() on
 * records and files again, in the transaction that writes. */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { defaultBackOfficeModel, BackOfficeObjectSchema, type BackOfficeModel } from "@teameigenweltlabs/data-service-core/contract";
import { db, type Tx } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { backOfficeAuditEntityKey, newBackOfficeAuditKey } from "@teameigenweltlabs/data-service-core/back-office/audit-integrity";
import { readBackOfficeRevisions, withBackOfficeRevisions } from "@teameigenweltlabs/data-service-core/back-office/revision-history";

const owner = new pg.Client({ connectionString: process.env.DATABASE_URL });
const user = "user_history";
const at = new Date(0).toISOString();
const firms: string[] = [];
beforeAll(async () => {
  vi.stubEnv("BACK_OFFICE_AUDIT_PRIVATE_KEY", newBackOfficeAuditKey().privateKey);
  await owner.connect();
});
afterAll(async () => {
  await owner.query("DELETE FROM data_dir_firms WHERE org_id = ANY ($1)", [firms]);
  await owner.end();
});
async function firm() {
  const org = `org_${randomUUID()}`;
  firms.push(org);
  await owner.query("INSERT INTO data_dir_firms (org_id, name) VALUES ($1, 'History firm')", [org]);
  return org;
}
type Stored = { id: string; objectId: string; values: Record<string, unknown>; revision: number; members: string[]; sharing: unknown; [key: string]: unknown };
const stored = (objectId: string, values: Record<string, unknown>, id: string = randomUUID(), extra: Record<string, unknown> = {}): Stored => ({
  id, objectId, values, revision: 1, schemaRevision: 1, access: "members", members: [], sharing: { entries: [], follows: false },
  ownerId: user, createdAt: at, updatedAt: at, archivedAt: null, ...extra });
const put = (tx: Tx, org: string, record: Stored) => tx.execute(sql`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq)
  VALUES (${org}, ${record.id}, ${record.objectId}, ${JSON.stringify(record)}::jsonb, ${record.revision}, 1)
  ON CONFLICT (org_id, id) DO UPDATE SET data = excluded.data, revision = excluded.revision`);
const file = (tx: Tx, org: string, record: Stored, id: string = randomUUID(), name = "a.pdf") => tx.execute(sql`INSERT INTO back_office_files
  (org_id, id, record_id, object_id, field_id, data, object_key, created_by) VALUES (${org}, ${id}, ${record.id}, ${record.objectId}, 'file',
  ${JSON.stringify({ id, name })}::jsonb, ${`back-office/${org}/${id}`}, ${user})
  ON CONFLICT (org_id, id) DO UPDATE SET data = excluded.data`);
const setModel = (tx: Tx, org: string, model: BackOfficeModel) => tx.execute(sql`INSERT INTO back_office_models (org_id, model, revision)
  VALUES (${org}, ${JSON.stringify(model)}::jsonb, ${model.revision}) ON CONFLICT (org_id) DO UPDATE SET model = excluded.model`);
/** 0000's capture on records and files again, as before migrations/0014 (`old`), or 0014's. */
async function capture(old: boolean) {
  for (const table of ["back_office_records", "back_office_files"]) {
    if (old) {
      await owner.query(`ALTER TABLE public.${table} DISABLE TRIGGER back_office_history_capture`);
      await owner.query(`CREATE TRIGGER test_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture()`);
    } else {
      await owner.query(`DROP TRIGGER test_revision_capture ON public.${table}`);
      await owner.query(`ALTER TABLE public.${table} ENABLE TRIGGER back_office_history_capture`);
    }
  }
}
/** One signed transaction of the firm, through 0000's capture when `old`. */
async function signed<T>(org: string, run: (tx: Tx) => Promise<T>, old = false) {
  if (old) await capture(true);
  try {
    return await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId: org, userId: user }, "test.write", run));
  } finally {
    if (old) await capture(false);
  }
}
const verify = (org: string) => withServiceDatabase("test", () => db.transaction(async (tx) => (await readBackOfficeRevisions(tx, org))?.entries ?? []));
const entries = async (org: string) => (await owner.query<{ type: string; key: string }>(
  "SELECT proof->>'entityType' AS type, proof->>'entityKey' AS key FROM back_office_revision_entries WHERE org_id = $1 ORDER BY sequence", [org])).rows;
const releases = async (org: string) => (await owner.query<{ id: string }>("SELECT record_id AS id FROM back_office_history_releases WHERE org_id = $1 ORDER BY 1", [org])).rows.map((row) => row.id);
const versions = async (org: string, id: string) => (await owner.query<{ version: number; name: string }>(
  "SELECT version, data->'values'->>'name' AS name FROM back_office_record_versions WHERE org_id = $1 AND record_id = $2 ORDER BY version", [org, id])).rows;

it("writes the same pending rows for every signed table and operation as 0000's capture", async () => {
  const org = await firm();
  // A firm held back at template 11 with its own `notes`: a firm-made type, signed, though its id is a plain one's.
  const own = BackOfficeObjectSchema.parse({ id: "notes", label: "Notiz", plural: "Notizen", fields: [{ id: "name", label: "Name", type: "text", required: true, protected: true }] });
  const held = { ...defaultBackOfficeModel(11), objects: [...defaultBackOfficeModel(11).objects, own] };
  const ids = { matter: randomUUID(), note: randomUUID(), file: randomUUID(), noteFile: randomUUID(), matterAhead: randomUUID(), noteAhead: randomUUID() };
  const pending = async (old: boolean) => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      if (old) for (const table of ["back_office_records", "back_office_files"]) {
        await client.query(`ALTER TABLE public.${table} DISABLE TRIGGER back_office_history_capture`);
        await client.query(`CREATE TRIGGER test_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture()`);
      }
      await client.query("SET LOCAL ROLE legalwork_tenant");
      await client.query(`SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true), set_config('app.back_office_org', $1, true),
        set_config('app.back_office_actor', $3, true)`, [org, user, JSON.stringify({ id: user })]);
      await client.query("INSERT INTO back_office_models (org_id, model, revision) VALUES ($1, $2, 3)", [org, held]);
      for (const [id, objectId, fileId, ahead] of [[ids.matter, "matters", ids.file, ids.matterAhead], [ids.note, "notes", ids.noteFile, ids.noteAhead]]) {
        // A file ahead of its record, as LegalWork sends them.
        await client.query(`INSERT INTO back_office_files (org_id, id, record_id, object_id, field_id, data, object_key, created_by, created_at)
          VALUES ($1, $2, $3, $4, 'file', '{"name":"c"}', $5, $6, '2026-01-01')`, [org, ahead, id, objectId, `back-office/${org}/${ahead}`, user]);
        const record = stored(objectId, { name: "A" }, id);
        await client.query("INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES ($1, $2, $3, $4, 1, 1)", [org, id, objectId, record]);
        await client.query("SELECT set_config('app.back_office_action', 'test.update', true)");
        await client.query("UPDATE back_office_records SET data = $3, revision = 2 WHERE org_id = $1 AND id = $2", [org, id, { ...record, values: { name: "B" }, members: ["user_x"] }]);
        await client.query("SELECT set_config('app.back_office_action', '', true)");
        await client.query(`INSERT INTO back_office_files (org_id, id, record_id, object_id, field_id, data, object_key, created_by, created_at)
          VALUES ($1, $2, $3, $4, 'file', '{"name":"a"}', $5, $6, '2026-01-01')`, [org, fileId, id, objectId, `back-office/${org}/${fileId}`, user]);
        await client.query(`UPDATE back_office_files SET data = '{"name":"b"}' WHERE org_id = $1 AND id = $2`, [org, fileId]);
        await client.query("DELETE FROM back_office_files WHERE org_id = $1 AND id = $2", [org, fileId]);
        await client.query("UPDATE back_office_records SET data = data WHERE org_id = $1 AND id = $2", [org, id]);
        await client.query("DELETE FROM back_office_records WHERE org_id = $1 AND id = $2", [org, id]);
      }
      return (await client.query(`SELECT org_id, entity_type, entity_id, previous_data::text, next_data::text, actor::text, action, model_revision
        FROM back_office_revision_pending WHERE transaction_id = txid_current() ORDER BY id`)).rows;
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  };
  const before = await pending(true), after = await pending(false);
  const each = ["file:file.insert", "record:record.insert", "record:test.update", "file:file.insert", "file:file.update", "file:file.delete", "record:record.delete"];
  expect(before.map((row) => `${row.entity_type}:${row.action}`)).toEqual(["model:model.insert", ...each, ...each]);
  expect(after).toEqual(before);
});

it("keeps a signed history from before the migration verifiable; a plain record leaves it at its next write, once, with its files", async () => {
  const org = await firm();
  const model = defaultBackOfficeModel();
  const note = stored("notes", { name: "Brief", body: "Hallo", project: randomUUID(), itemKey: "Brief.md" });
  const run = stored("reviewRuns", { name: "Lauf", project: randomUUID(), itemKey: "history/x.json" });
  const task = stored("tasks", { name: "Aufgabe" });
  const matter = stored("matters", { name: "Akte" });
  const files = { note: randomUUID(), matter: randomUUID() };
  // Before the migration: everything signed, plain types too.
  await signed(org, async (tx) => {
    await setModel(tx, org, model);
    for (const record of [note, run, task, matter]) await put(tx, org, record);
    await file(tx, org, note, files.note);
    await file(tx, org, matter, files.matter);
  }, true);
  const old = await entries(org);
  expect(await releases(org)).toEqual([]);
  expect((await verify(org)).length).toBe(old.length);

  // After it: the history from before verifies unchanged; the note's next write releases it and its file.
  await signed(org, async (tx) => { await put(tx, org, { ...note, revision: 2, values: { ...note.values, body: "Neu" } }); });
  const released = (await entries(org)).slice(old.length);
  expect(released.map((row) => row.key)).toEqual([backOfficeAuditEntityKey(org, "record", note.id), backOfficeAuditEntityKey(org, "file", files.note)]);
  expect(await releases(org)).toEqual([note.id]);
  expect(await versions(org, note.id)).toEqual([{ version: 1, name: "Brief" }]);
  // Later writes of it and its file: versions, no signed entry; a run keeps none.
  await signed(org, async (tx) => {
    await put(tx, org, { ...note, revision: 3, values: { ...note.values, name: "Brief 2" } });
    await file(tx, org, note, files.note, "b.pdf");
    await put(tx, org, { ...run, revision: 2, values: { ...run.values, name: "Lauf 2" } });
  });
  const count = (await entries(org)).length;
  expect(count).toBe(old.length + 3);
  expect(await versions(org, note.id)).toEqual([{ version: 1, name: "Brief" }, { version: 2, name: "Brief 2" }]);
  expect(await versions(org, run.id)).toEqual([]);
  // Its access stays signed: one directory entry, no record entry.
  await signed(org, async (tx) => { await put(tx, org, { ...note, revision: 4, values: { ...note.values, name: "Brief 2" }, sharing: { entries: [{ kind: "user", id: "user_x", role: "view" }], follows: false }, members: ["user_x"] }); });
  const access = (await entries(org)).slice(count);
  expect(access.map((row) => row.type)).toEqual(["directory"]);
  // A new plain record is released at its insert, without an entry; a signed one is signed as before.
  const fresh = stored("tasks", { name: "Neu" }), signedMatter = stored("matters", { name: "Neu" });
  await signed(org, async (tx) => { await put(tx, org, fresh); await put(tx, org, signedMatter); });
  expect((await entries(org)).slice(count + 1).map((row) => row.key)).toEqual([backOfficeAuditEntityKey(org, "record", signedMatter.id)]);
  expect(await releases(org)).toEqual([note.id, run.id, fresh.id].sort());

  // Every entry verifies from the root, the entries from before the migration unchanged, also on a verifier started from nothing.
  const all = await verify(org);
  expect(all.slice(0, old.length).map((entry) => entry.proof.entityKey)).toEqual(old.map((row) => row.key));
  vi.resetModules();
  const restarted = await import("@teameigenweltlabs/data-service-core/back-office/revision-history");
  expect(restarted.readBackOfficeRevisions).not.toBe(readBackOfficeRevisions);
  const { db: freshDb } = await import("@teameigenweltlabs/data-service-core/db/client");
  const { withServiceDatabase: freshService } = await import("@teameigenweltlabs/data-service-core/db/context");
  expect((await freshService("test", () => freshDb.transaction(async (tx) => (await restarted.readBackOfficeRevisions(tx, org))?.entries ?? []))).length).toBe(all.length);
  // And a write by it, which verifies the chain and every row's projection first.
  await freshService("test", () => restarted.withBackOfficeRevisions({ orgId: org, userId: user }, "test.write", async (tx) => {
    await put(tx, org, { ...matter, revision: 2, values: { name: "Akte 2" } });
  }));
  expect((await verify(org)).length).toBe(all.length + 1);
});

it("signs no file of a plain type that comes ahead of its record, and every file of a signed type whatever comes first; a record or file of another mode under a released id is refused", async () => {
  const org = await firm();
  await signed(org, (tx) => setModel(tx, org, defaultBackOfficeModel()));
  const note = stored("notes", { name: "Brief" }), matter = stored("matters", { name: "Akte" });
  const ids = { note: randomUUID(), second: randomUUID(), matter: randomUUID(), later: randomUUID() };
  const before = (await entries(org)).length;
  // Files first (prepared, committed: each its own transaction), then their records, as LegalWork sends them.
  await signed(org, (tx) => file(tx, org, note, ids.note));
  expect(await releases(org)).toEqual([note.id]);
  await signed(org, (tx) => file(tx, org, note, ids.note, "b.pdf"));
  await signed(org, (tx) => file(tx, org, note, ids.second));
  await signed(org, (tx) => file(tx, org, matter, ids.matter));
  await signed(org, async (tx) => { await put(tx, org, note); await put(tx, org, matter); });
  await signed(org, (tx) => file(tx, org, matter, ids.later));
  expect((await entries(org)).slice(before).map((row) => row.key)).toEqual([backOfficeAuditEntityKey(org, "file", ids.matter),
    backOfficeAuditEntityKey(org, "record", matter.id), backOfficeAuditEntityKey(org, "file", ids.later)]);
  expect(await releases(org)).toEqual([note.id]);
  expect(await versions(org, note.id)).toEqual([{ version: 1, name: "Brief" }]);
  await verify(org);

  // Under the id of a plain record yet to come: neither a signed record nor a signed type's file.
  const other = stored("notes", { name: "Anders" });
  await signed(org, (tx) => file(tx, org, other, randomUUID()));
  const refusal = (run: Promise<unknown>) => run.then(() => null, (error: Error) => error.cause instanceof Error ? error.cause.message : error.message);
  expect(await refusal(signed(org, (tx) => put(tx, org, { ...other, objectId: "matters" })))).toBe("A record cannot change its history mode.");
  expect(await refusal(signed(org, (tx) => file(tx, org, { ...other, objectId: "matters" }, randomUUID())))).toBe("A record cannot change its history mode.");
  await verify(org);

  // A release for a record yet to come whose file ahead is signed (as before the migration) would leave that file's signed state without a row.
  const old = stored("notes", { name: "Alt" });
  await signed(org, (tx) => file(tx, org, old, randomUUID()), true);
  await expect(signed(org, (tx) => tx.execute(sql`INSERT INTO back_office_history_releases VALUES (${org}, ${old.id})`)))
    .rejects.toThrow("Back Office database contents differ from their signed revision history.");
  await owner.query("SET session_replication_role = replica");
  await owner.query("INSERT INTO back_office_history_releases VALUES ($1, $2)", [org, old.id]);
  await owner.query("SET session_replication_role = DEFAULT");
  await expect(verify(org)).rejects.toThrow("Back Office database contents differ from their signed revision history.");
});

it("refuses a forged release, a release of a signed record, a change of history mode, and a change of a release", async () => {
  const org = await firm();
  const task = stored("tasks", { name: "Aufgabe" }), matter = stored("matters", { name: "Akte" });
  await signed(org, async (tx) => { await setModel(tx, org, defaultBackOfficeModel()); await put(tx, org, matter); }, true);
  await signed(org, async (tx) => { await put(tx, org, task); });
  const audited = async (run: (client: pg.Client) => Promise<unknown>) => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE legalwork_tenant");
      await client.query(`SELECT set_config('app.org_id', $1, true), set_config('app.back_office_org', $1, true), set_config('app.back_office_actor', '{"id":"x"}', true)`, [org]);
      return await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  };
  const message = (run: (client: pg.Client) => Promise<unknown>) => audited(run).then(() => null, (error: Error) => error.message);
  expect(await message((client) => client.query("INSERT INTO back_office_history_releases VALUES ($1, $2)", [org, matter.id])))
    .toBe("Only a record of a type without signed history leaves it");
  expect(await message((client) => client.query("UPDATE back_office_records SET object_id = 'matters', data = jsonb_set(data, '{objectId}', '\"matters\"') WHERE org_id = $1 AND id = $2", [org, task.id])))
    .toBe("A record cannot change its history mode.");
  expect(await message((client) => client.query("UPDATE back_office_records SET object_id = 'tasks' WHERE org_id = $1 AND id = $2", [org, matter.id])))
    .toBe("A record cannot change its history mode.");
  // The tenant may not update a release at all; past grants, the guard refuses it.
  expect(await message((client) => client.query("UPDATE back_office_history_releases SET record_id = $2 WHERE org_id = $1", [org, randomUUID()])))
    .toBe("permission denied for table back_office_history_releases");
  await expect(owner.query("UPDATE back_office_history_releases SET record_id = $2 WHERE org_id = $1", [org, randomUUID()]))
    .rejects.toThrow("Back Office history releases are append-only");
  expect(await message((client) => client.query("DELETE FROM back_office_history_releases WHERE org_id = $1", [org])))
    .toBe("Back Office history releases are append-only");
  // The audited transaction comes first for a plain row too.
  const unaudited = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await unaudited.connect();
  try {
    await unaudited.query("BEGIN");
    await unaudited.query("SET LOCAL ROLE legalwork_tenant");
    await unaudited.query("SELECT set_config('app.org_id', $1, true)", [org]);
    await expect(unaudited.query("INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES ($1, $2, 'tasks', $3, 1, 1)",
      [org, randomUUID(), stored("tasks", { name: "X" })])).rejects.toThrow("Back Office changes require an audited transaction");
  } finally {
    await unaudited.query("ROLLBACK");
    await unaudited.end();
  }

  // A release row forged for a record still signed (past the guard) leaves its signed state without a row: verification fails.
  const forged = stored("tasks", { name: "Alt" });
  await signed(org, async (tx) => { await put(tx, org, forged); }, true);
  await verify(org);
  await owner.query("SET session_replication_role = replica");
  await owner.query("INSERT INTO back_office_history_releases VALUES ($1, $2)", [org, forged.id]);
  await owner.query("SET session_replication_role = DEFAULT");
  await expect(verify(org)).rejects.toThrow("Back Office database contents differ from their signed revision history.");
  await expect(signed(org, async () => undefined)).rejects.toThrow("Back Office database contents differ from their signed revision history.");
  // Without it the firm verifies again; a released record without its release row fails the other way.
  await owner.query("SET session_replication_role = replica");
  await owner.query("DELETE FROM back_office_history_releases WHERE org_id = $1 AND record_id = $2", [org, forged.id]);
  await verify(org);
  await owner.query("DELETE FROM back_office_history_releases WHERE org_id = $1 AND record_id = $2", [org, task.id]);
  await owner.query("SET session_replication_role = DEFAULT");
  await expect(verify(org)).rejects.toThrow("Back Office database contents differ from their signed revision history.");
  await owner.query("SET session_replication_role = replica");
  await owner.query("INSERT INTO back_office_history_releases VALUES ($1, $2)", [org, task.id]);
  await owner.query("SET session_replication_role = DEFAULT");
  await verify(org);
});

it("keeps a built-in type's records plain when its stored model has it archived: a later write works and writes a version, no signed entry", async () => {
  const org = await firm(), model = defaultBackOfficeModel();
  const note = stored("notes", { name: "Brief" }), task = stored("tasks", { name: "Aufgabe" });
  await signed(org, async (tx) => {
    await setModel(tx, org, model);
    await put(tx, org, note);
    await put(tx, org, task);
  });
  // Archived in the stored model (a model change cannot: they are protected): still the built-in type.
  const archived = { ...model, objects: model.objects.map((object) => ["notes", "tasks"].includes(object.id) ? { ...object, archived: true } : object) };
  await signed(org, (tx) => setModel(tx, org, archived));
  expect((await owner.query<{ mode: string }>("SELECT public.back_office_history_mode($1, 'notes') AS mode", [org])).rows[0].mode).toBe("versions");
  const before = (await entries(org)).length;
  await signed(org, async (tx) => {
    await put(tx, org, { ...note, revision: 2, values: { name: "Brief 2" } });
    await put(tx, org, { ...task, revision: 2, values: { name: "Aufgabe 2" } });
  });
  expect((await entries(org)).length).toBe(before);
  expect((await versions(org, note.id)).map((row) => row.name)).toEqual(["Brief", "Brief 2"]);
  expect(await releases(org)).toEqual([note.id, task.id].sort());
  await verify(org);
});
