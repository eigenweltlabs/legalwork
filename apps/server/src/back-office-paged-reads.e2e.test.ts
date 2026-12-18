import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { BackOfficeRecordPageSchema } from "@legalwork/types/back-office-query";
import { z } from "./back-office/schema.js";

test("with a few hundred records, the directory answers without them and records come a page at a time or by id", async () => {
  const root = await mkdtemp(join(tmpdir(), "bo-paged-reads-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { authorizedRoots: [root] });
  const server = await startServer(config);
  const request = (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${server.port}/back-office${path}`, {
    method, headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const { directoryId } = z.object({ directoryId: z.string() }).parse(await (await request("")).json());
    const clients = Array.from({ length: 150 }, (_, index) => ({ id: crypto.randomUUID(), objectId: "clients", values: { name: `Client ${index}` } }));
    const matters = clients.map((client, index) => ({ id: crypto.randomUUID(), objectId: "matters", values: { name: `Matter ${index}`, clients: [client.id] } }));
    expect((await request("/records/batch", "POST", { directoryId, records: [...clients, ...matters] })).status).toBe(200);

    // Opening Back Office: the model, views and permissions, no records.
    for (const path of ["", "?manifest=1&schema=1", "?manifest=1"]) {
      const directory = z.record(z.string(), z.unknown()).parse(await (await request(path)).json());
      expect([directory.records, directory.index, directory.version]).toEqual([undefined, undefined, undefined]);
    }
    // No route lists a whole type any more.
    expect((await request("/records/matters")).status).toBe(404);
    // A table or picker: one page, its linked names, the total and where the next page starts.
    const page = BackOfficeRecordPageSchema.parse(await (await request("/query", "POST", { objectId: "matters" })).json());
    expect([page.records.length, page.total, page.links.length, typeof page.nextCursor]).toEqual([50, 150, 50, "string"]);
    const searched = BackOfficeRecordPageSchema.parse(await (await request("/query", "POST", { objectId: "clients", query: "Client 149" })).json());
    expect(searched.records.map(record => record.values.name)).toEqual(["Client 149"]);
    // A chosen record: by id.
    const chosen = z.object({ rows: z.array(z.object({ record: z.object({ id: z.string() }) })) })
      .parse(await (await request("/record-page?ids=" + matters[7].id)).json());
    expect(chosen.rows.map(row => row.record.id)).toEqual([matters[7].id]);
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
