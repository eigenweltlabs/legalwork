import { expect, test } from "bun:test";
import { z } from "zod";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "../src/server.js";
import { backOfficeTestConfig } from "../src/back-office/config.test-support.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../src/back-office/store.js";
import { allPages } from "../src/back-office/record-query.test-support.js";

test("query pages are every record of a type, a change and an archive show at once, and records by id answer the archive of one type", async () => {
  const root = await mkdtemp(join(tmpdir(), "back-office-record-pages-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { authorizedRoots: [root], startedAt: 0 });
  const server = await startServer(config);
  const base = `http://127.0.0.1:${server.port}/back-office`;
  const request = (path: string, body?: unknown) => fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const store = await backOfficeStore(config);
    const model = store.model("local");
    const count = Number(process.env.LEGALWORK_BENCH_RECORDS ?? 201);
    const ids = Array.from({ length: count }, () => crypto.randomUUID());
    const stamp = new Date().toISOString();
    store.transaction(() => {
      for (const [i, id] of ids.entries()) {
        const record = {
          id, objectId: "clients", values: { name: "Client " + i }, revision: 1,
          schemaRevision: model.revision, ownerId: "local",
          createdAt: stamp, updatedAt: stamp, archivedAt: null,
        };
        store.db.run("INSERT INTO bo_records VALUES(?,?,?,?)", ["local", id, "clients", JSON.stringify(record)]);
      }
    }, { action: "fixture.seed" });
    // The directory without its records: a type's records come page by page (POST /query), at most 100 each.
    const query = async (input: unknown) => {
      const response = await request("/query", input);
      expect(response.status).toBe(200);
      return z.object({ records: z.array(z.object({ id: z.string(), values: z.record(z.string(), z.unknown()) })), nextCursor: z.string().nullable(), total: z.number() }).parse(await response.json());
    };
    const sizes: number[] = [];
    const all = await allPages({ objectId: "clients", limit: 100 }, async input => { const page = await query(input); sizes.push(page.records.length); return page; });
    expect(all.ids.sort()).toEqual([...ids].sort());
    expect(sizes.length).toBe(Math.ceil(count / 100));
    const patch = async (id: string, values: Record<string, string>, archived = false) => {
      expect((await request("/records", { id, objectId: "clients", revision: 1, values, archived })).status).toBe(200);
    };
    await patch(ids[0], { name: "Renamed" });
    await patch(ids[1], {}, true);
    const changed = await allPages({ objectId: "clients", limit: 100 }, query);
    expect(changed.ids.length).toBe(count - 1);
    expect(changed.ids).not.toContain(ids[1]);
    expect((await allPages({ objectId: "clients", limit: 100, archived: true }, query)).ids).toEqual([ids[1]]);
    expect((await query({ objectId: "clients", limit: 100, query: "Renamed" })).records.map(record => [record.id, record.values.name])).toEqual([[ids[0], "Renamed"]]);
    // Records by id (linked names, an app's record): at most 100, and with archivedObject only that type's archived ones.
    const byId = async (path: string) => z.object({ rows: z.array(z.object({ record: z.object({ id: z.string() }) })) }).parse(await (await request(path)).json()).rows.map(row => row.record.id);
    expect(await byId("/record-page?ids=" + ids.slice(0, 3).join(","))).toEqual([ids[0], ids[2]]);
    expect(await byId("/record-page?archivedObject=clients&ids=" + ids.slice(0, 100).join(","))).toEqual([ids[1]]);
    expect((await request("/record-page?ids=" + ids.slice(0, 101).join(","))).status).toBe(400);
  } finally {
    await server.stop();
    await closeBackOfficeStoreForTests(config);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
