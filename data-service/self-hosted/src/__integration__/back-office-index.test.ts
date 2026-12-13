/** The Back Office record index (migrations/0006): after every kind of record
 * and model write it equals the index rebuilt from the JSON alone, under the
 * firm's row security. Each case writes as a firm's request does, in one
 * transaction it then rolls back (the signed history is the routes' part). */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { backOfficeRecordContainer, defaultBackOfficeModel, type BackOfficeModel } from "@teameigenweltlabs/data-service-core/contract";

const firm = `org_${randomUUID()}`, other = `org_${randomUUID()}`;
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
beforeAll(async () => {
  await admin.connect();
  await admin.query("INSERT INTO data_dir_firms (org_id, name) VALUES ($1, 'Index firm'), ($2, 'Other firm')", [firm, other]);
});
afterAll(async () => {
  await admin.query("DELETE FROM data_dir_firms WHERE org_id = ANY ($1)", [[firm, other]]);
  await admin.end();
});

/** One request of `org` as the tenant role, inside a Back Office transaction that is rolled back. */
async function asFirm(org: string, run: (client: pg.Client) => Promise<void>) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE legalwork_tenant");
    await client.query(`SELECT set_config('app.org_id', $1, true), set_config('app.user_id', 'user_a', true),
      set_config('app.back_office_org', $1, true), set_config('app.back_office_actor', '{"id":"user_a"}', true)`, [org]);
    await run(client);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}
const rows = async (client: pg.Client) => ({
  index: (await client.query("SELECT record_id, object_id, owner_id, container, created_at, updated_at, archived_at, matter, name_value FROM back_office_record_index WHERE org_id = $1 ORDER BY 1", [firm])).rows,
  relations: (await client.query("SELECT record_id, field_id, target_id FROM back_office_record_relations WHERE org_id = $1 ORDER BY 1, 2, 3", [firm])).rows,
  access: (await client.query("SELECT record_id, kind, principal_id, role FROM back_office_record_access WHERE org_id = $1 ORDER BY 1, 2, 3", [firm])).rows,
});
/** What the writes left equals the index rebuilt from the JSON. */
async function fresh(client: pg.Client) {
  const kept = await rows(client);
  await client.query("SELECT back_office_index_records($1, NULL)", [firm]);
  expect(await rows(client)).toEqual(kept);
  return kept;
}
const links = async (client: pg.Client, id: string) =>
  (await fresh(client)).relations.filter((row) => row.record_id === id).map((row) => `${row.field_id}:${row.target_id}`).sort();
const access = async (client: pg.Client, id: string) =>
  (await fresh(client)).access.filter((row) => row.record_id === id).map((row) => `${row.kind}:${row.principal_id}:${row.role}`);

const at = new Date(0).toISOString();
type Stored = { id: string; objectId: string; values: Record<string, unknown>; revision: number; schemaRevision: number; ownerId: string;
  access: string; members: string[]; createdAt: string; updatedAt: string; archivedAt: string | null };
const record = (objectId: string, values: Record<string, unknown>): Stored =>
  ({ id: randomUUID(), objectId, values, revision: 1, schemaRevision: 1, ownerId: "user_a", access: "org", members: [], createdAt: at, updatedAt: at, archivedAt: null });
const write = async (client: pg.Client, data: Stored) => {
  await client.query(`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES ($1, $2, $3, $4, $5, 1)
    ON CONFLICT (org_id, id) DO UPDATE SET data = excluded.data, revision = excluded.revision`, [firm, data.id, data.objectId, data, data.revision]);
  return data;
};
const setModel = async (client: pg.Client, model: BackOfficeModel) => {
  await client.query(`INSERT INTO back_office_models (org_id, model) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET model = excluded.model`, [firm, model]);
};
const withoutClients = (model: BackOfficeModel): BackOfficeModel => ({ ...model, objects: model.objects.map((object) => object.id !== "matters" ? object
  : { ...object, fields: object.fields.map((field) => field.id === "clients" ? { ...field, type: "text", multiple: false } : field) }) });

it("follows record writes: links one to many and cleared, sharing, owner, archive, removal", async () => {
  await asFirm(firm, async (client) => {
    await setModel(client, defaultBackOfficeModel());
    const a = await write(client, record("clients", { name: "Client A" })), b = await write(client, record("clients", { name: "Client B" }));
    const lawyer = await write(client, record("people", { name: "Lawyer" }));
    let matter = await write(client, record("matters", { name: "Matter", clients: [a.id], leadLawyer: lawyer.id }));
    expect(await links(client, matter.id)).toEqual([`clients:${a.id}`, `leadLawyer:${lawyer.id}`].sort());
    expect(await access(client, matter.id)).toEqual([`firm:${firm}:edit`]);
    expect((await fresh(client)).index.find((row) => row.record_id === matter.id)).toEqual({
      record_id: matter.id, object_id: "matters", owner_id: "user_a", container: "core", created_at: new Date(0), updated_at: new Date(0), archived_at: null, matter: null, name_value: "Matter" });

    matter = await write(client, { ...matter, revision: 2, values: { ...matter.values, clients: [a.id, b.id] } });
    expect(await links(client, matter.id)).toEqual([`clients:${a.id}`, `clients:${b.id}`, `leadLawyer:${lawyer.id}`].sort());
    matter = await write(client, { ...matter, revision: 3, values: { name: "Matter", clients: [], leadLawyer: null } });
    expect(await links(client, matter.id)).toEqual([]);

    matter = await write(client, { ...matter, revision: 4, ownerId: "user_b", access: "members", members: ["user_a", "user_c"] });
    expect(await access(client, matter.id)).toEqual(["user:user_a:edit", "user:user_c:edit"]);
    expect((await fresh(client)).index.find((row) => row.record_id === matter.id)?.owner_id).toBe("user_b");

    matter = await write(client, { ...matter, revision: 5, archivedAt: new Date(1000).toISOString() });
    expect((await fresh(client)).index.find((row) => row.record_id === matter.id)?.archived_at).toEqual(new Date(1000));
    matter = await write(client, { ...matter, revision: 6, archivedAt: null });
    expect((await fresh(client)).index.find((row) => row.record_id === matter.id)?.archived_at).toBeNull();

    // A record's matter as the matter rule reads it (a string, not its own id), and its name as stored.
    const entry = await write(client, record("timeEntries", { name: ["Call"], matter: matter.id }));
    expect((await fresh(client)).index.find((row) => row.record_id === entry.id)).toMatchObject({ matter: matter.id, name_value: ["Call"] });
    for (const other of [entry.id, 7, null]) {
      await write(client, { ...entry, revision: 2, values: { matter: other } });
      expect((await fresh(client)).index.find((row) => row.record_id === entry.id)).toMatchObject({ matter: null, name_value: null });
    }

    await client.query("DELETE FROM back_office_records WHERE org_id = $1 AND id = $2", [firm, matter.id]);
    const left = await fresh(client);
    expect([left.index, left.relations, left.access].flat().some((row) => row.record_id === matter.id)).toBe(false);
  });
});

it("re-reads which fields are links when the model changes, and indexes records of any shape", async () => {
  await asFirm(firm, async (client) => {
    const model = defaultBackOfficeModel();
    await setModel(client, model);
    const a = await write(client, record("clients", { name: "Client A" }));
    const matter = await write(client, record("matters", { name: "Matter", clients: [a.id] }));
    expect(await links(client, matter.id)).toEqual([`clients:${a.id}`]);
    await setModel(client, withoutClients(model));
    expect(await links(client, matter.id)).toEqual([]);
    await setModel(client, model);
    expect(await links(client, matter.id)).toEqual([`clients:${a.id}`]);

    // Billing state shares the table with its own shape: no dates, owner or values.
    const id = randomUUID();
    await client.query("INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES ($1, $2, 'timesheetPolicy', '{\"createdAt\":\"soon\",\"updatedAt\":\"2026-13-01T00:00:00Z\"}', 1, 1)", [firm, id]);
    expect((await fresh(client)).index.find((row) => row.record_id === id)).toEqual({
      record_id: id, object_id: "timesheetPolicy", owner_id: null, container: "core", created_at: null, updated_at: null, archived_at: null, matter: null, name_value: null });
    expect(await access(client, id)).toEqual([`firm:${firm}:edit`]);
  });
});

it("indexes a firm's records from before the index once, and keeps it to the firm", async () => {
  await asFirm(firm, async (client) => {
    await setModel(client, defaultBackOfficeModel());
    const a = await write(client, record("clients", { name: "Client A" }));
    await write(client, record("matters", { name: "Matter", clients: [a.id] }));
    const expected = await fresh(client);
    // As before the index: no rows, no version.
    for (const table of ["back_office_record_relations", "back_office_record_access", "back_office_record_index", "back_office_index_state"])
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [firm]);
    await client.query("SELECT back_office_index_ensure($1)", [firm]);
    expect(await rows(client)).toEqual(expected);
    expect((await client.query("SELECT version FROM back_office_index_state WHERE org_id = $1", [firm])).rows).toEqual([{ version: 3 }]);
    // Once: a second call leaves what is there.
    await client.query("DELETE FROM back_office_record_access WHERE org_id = $1", [firm]);
    await client.query("SELECT back_office_index_ensure($1)", [firm]);
    expect((await rows(client)).access).toEqual([]);

    // Another firm's request sees none of it and writes none of it.
    await client.query("SELECT set_config('app.org_id', $1, true)", [other]);
    for (const table of ["back_office_record_index", "back_office_record_relations", "back_office_index_state"])
      expect((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 0 }]);
    await expect(client.query("INSERT INTO back_office_index_state (org_id, version) VALUES ($1, 2)", [firm])).rejects.toThrow(/row-level security/);
  });
});

it("finds a matter's projects: template 9 project records link to their matters", async () => {
  await asFirm(firm, async (client) => {
    const model = defaultBackOfficeModel(9);
    expect(model.templateVersion).toBe(9);
    await setModel(client, model);
    const matter = await write(client, record("matters", { name: "Matter" })), other = await write(client, record("matters", { name: "Other" }));
    const project = await write(client, { ...record("projects", { name: "Akte", matters: [matter.id, other.id], projectType: "Legal Matter" }), access: "members", members: ["user_b"] });
    expect(await links(client, project.id)).toEqual([`matters:${matter.id}`, `matters:${other.id}`].sort());
    expect(await access(client, project.id)).toEqual(["user:user_b:edit"]);
    const found = await client.query(`SELECT r.record_id FROM back_office_record_relations r JOIN back_office_record_index i ON i.org_id = r.org_id AND i.record_id = r.record_id
      WHERE r.org_id = $1 AND r.target_id = $2 AND r.field_id = 'matters' AND i.object_id = 'projects'`, [firm, matter.id]);
    expect(found.rows.map((row) => row.record_id)).toEqual([project.id]);
    // Its container is its own project's, as the contract's function says; the matter's the core.
    const index = (await fresh(client)).index;
    expect(index.find((row) => row.record_id === project.id)?.container).toBe(`project:${project.id}`);
    for (const stored of [project, matter]) expect(index.find((row) => row.record_id === stored.id)?.container).toBe(backOfficeRecordContainer({ ...stored, values: {} }));
  });
});

it("places a task in its project's container, without one in the core, and keeps the container a move left (migrations/0011)", async () => {
  await asFirm(firm, async (client) => {
    await setModel(client, defaultBackOfficeModel(11));
    const a = randomUUID(), b = randomUUID();
    const container = async (id: string) => (await fresh(client)).index.find((row) => row.record_id === id)?.container;
    const moves = async (id: string) => (await client.query("SELECT from_container, seq::int FROM back_office_container_moves WHERE org_id = $1 AND record_id = $2 ORDER BY seq", [firm, id])).rows;
    const loose = await write(client, record("tasks", { name: "Ohne Projekt" }));
    const entry = await write(client, record("calendarEntries", { name: "Termin", project: a.toUpperCase() }));
    expect([await container(loose.id), await container(entry.id)]).toEqual(["core", `project:${a}`]);
    expect(backOfficeRecordContainer({ ...entry, values: { project: a.toUpperCase() } })).toBe(`project:${a}`);
    expect(await moves(loose.id)).toEqual([]);

    // Into a project, to another, and out again: each write keeps the container it left, at its seq.
    let task = loose;
    for (const [seq, project] of [[2, a], [3, b], [4, null]] as const) {
      task = { ...task, revision: seq, values: { ...task.values, project } };
      await client.query("UPDATE back_office_records SET data = $3, revision = $4::int, seq = $4::bigint WHERE org_id = $1 AND id = $2", [firm, task.id, task, seq]);
      expect(await container(task.id)).toBe(backOfficeRecordContainer({ ...task, values: project ? { project } : {} }));
    }
    expect(await moves(task.id)).toEqual([{ from_container: "core", seq: 2 }, { from_container: `project:${a}`, seq: 3 }, { from_container: `project:${b}`, seq: 4 }]);
    // A write that keeps the container, and a rebuilt index, keep nothing more.
    await client.query("UPDATE back_office_records SET data = data || '{\"revision\":5}', seq = 5 WHERE org_id = $1 AND id = $2", [firm, task.id]);
    await client.query("SELECT back_office_index_records($1, NULL)", [firm]);
    expect(await moves(task.id)).toHaveLength(3);
  });
});
