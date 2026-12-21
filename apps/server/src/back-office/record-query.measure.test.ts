// Measures the record query on a large synthetic directory (docs/back-office.md, "Record query").
// Skipped unless LEGALWORK_RECORD_QUERY_MEASURE=1; RECORD_QUERY_SCALE scales the counts (1: about 500,000 records).
// The directory is written to a temporary file and removed afterwards.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { rebuildRecordIndex } from "./record-index.js";
import { queryBackOfficeRecords } from "./record-query.js";
import { seeded } from "./record-query.test-support.js";
import { BackOfficeStore } from "./store.js";
import { defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecordQueryInput, type BackOfficeSharing } from "./schema.js";

const ada: BackOfficeActor = { userId: "ada", model: true, edit: true, finance: true };
const scale = Number(process.env.RECORD_QUERY_SCALE ?? 1);

test.skipIf(process.env.LEGALWORK_RECORD_QUERY_MEASURE !== "1")("record query on a large directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-record-query-"));
  const store = new BackOfficeStore(await openSqlite(join(root, "runtime.sqlite")), memoryBackOfficeAuditStorage());
  try {
    const model = defaultBackOfficeModel();
    store.receive("firm", { protocol: 1, model, records: [], views: [], cursor: 1, accepted: [], conflicts: [] }, ada);
    // This throwaway directory is written straight into its tables, without the signed history.
    for (const row of store.db.all("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='bo_records'")) store.db.exec(`DROP TRIGGER "${String(row.name)}"`);
    const random = seeded(7), at = "2024-01-01T00:00:00.000Z";
    const ids: Record<string, string[]> = {};
    const sharing = (): [BackOfficeSharing, string] => {
      const roll = random();
      if (roll < 0.7) return [{ entries: [{ kind: "firm", role: "edit" }], follows: false }, "tim"];
      if (roll < 0.8) return [{ entries: [{ kind: "user", id: "ada", role: "view" }], follows: false }, "tim"];
      if (roll < 0.9) return [{ entries: [], follows: true }, "tim"];
      return [{ entries: [], follows: false }, "tim"];
    };
    const statuses = ["Intake", "Active", "On hold", "Closed"];
    const write = (objectId: string, count: number, values: (index: number) => Record<string, unknown>) => {
      ids[objectId] = [];
      store.db.exec("BEGIN");
      for (let index = 0; index < Math.round(count * scale); index++) {
        const id = crypto.randomUUID(), [shared, owner] = sharing();
        ids[objectId].push(id);
        store.db.run("INSERT INTO bo_records VALUES(?,?,?,?)", ["firm", id, objectId, JSON.stringify({ id, objectId, values: values(index), sourceId: null, revision: 1, schemaRevision: 1,
          ownerId: owner, createdAt: at, updatedAt: at, archivedAt: random() < 0.1 ? at : null, sharing: shared, access: shared.entries.length ? "org" : "members", members: [] })]);
      }
      store.db.exec("COMMIT");
    };
    const pick = (objectId: string) => ids[objectId][Math.floor(random() * ids[objectId].length)];
    const started = performance.now();
    write("people", 30_000, index => ({ name: `Person ${index}`, active: true }));
    write("clients", 50_000, index => ({ name: `Mandant ${Math.floor(random() * 1e6)} ${index}` }));
    write("matters", 100_000, index => ({ name: `Akte ${Math.floor(random() * 1e6)}`, fileNumber: `2024/${index}`, status: statuses[index % 4], clients: [pick("clients")] }));
    write("projects", 20_000, index => ({ name: `Projekt ${index}`, matters: [pick("matters")] }));
    write("timeEntries", 300_000, index => ({ name: `Eintrag ${index}`, matter: pick("matters"), recordedMinutes: 30 }));
    store.db.exec("BEGIN");
    rebuildRecordIndex(store.db);
    store.db.exec("COMMIT");
    const built = performance.now() - started;
    const count = Number(store.db.get("SELECT count(*) AS count FROM bo_records")?.count);
    Bun.gc(true);
    const before = process.memoryUsage();
    let peak = before.rss;
    const measure = (label: string, input: BackOfficeRecordQueryInput) => {
      const runs: number[] = [];
      let page = queryBackOfficeRecords(store, "firm", ada, input);
      for (let run = 0; run < 3; run++) {
        const from = performance.now();
        page = queryBackOfficeRecords(store, "firm", ada, input);
        runs.push(performance.now() - from);
        peak = Math.max(peak, process.memoryUsage().rss);
      }
      console.log(`${label}: ${Math.min(...runs).toFixed(0)}–${Math.max(...runs).toFixed(0)} ms, ${page.records.length} of ${page.total}`);
      return page;
    };
    console.log(`${count} records written and indexed in ${(built / 1000).toFixed(1)} s`);
    const first = measure("first page, by name", { objectId: "matters" });
    expect(first.records).toHaveLength(50);
    // A deep page: 200 at a time to the 250th page (50,000 rows in).
    let cursor = first.nextCursor;
    for (let index = 0; index < 249 && cursor; index++) cursor = queryBackOfficeRecords(store, "firm", ada, { objectId: "matters", limit: 200, cursor }).nextCursor;
    measure("page 251 of 200, by cursor", { objectId: "matters", limit: 200, cursor });
    measure("text search", { objectId: "matters", query: "akte 77" });
    measure("relation filter (clients is one client)", { objectId: "matters", filterCriteria: { mode: "all", conditions: [{ fieldId: "clients", operator: "is", values: [ids.clients[7]] }] } });
    measure("filter SQL does not say (file number contains)", { objectId: "matters", filterCriteria: { mode: "all", conditions: [{ fieldId: "fileNumber", operator: "contains", values: ["/77"] }] } });
    measure("board: group counts by status", { objectId: "matters", groupField: "status" });
    measure("time entries of one matter", { objectId: "timeEntries", filterCriteria: { mode: "all", conditions: [{ fieldId: "matter", operator: "is", values: [ids.matters[3]] }] } });
    measure("time entries, first page by name", { objectId: "timeEntries" });
    Bun.gc(true);
    const after = process.memoryUsage();
    console.log(`memory: rss ${(before.rss / 2 ** 20).toFixed(0)} MiB before, peak ${(peak / 2 ** 20).toFixed(0)} MiB, ${(after.rss / 2 ** 20).toFixed(0)} MiB after; heap ${(before.heapUsed / 2 ** 20).toFixed(0)} → ${(after.heapUsed / 2 ** 20).toFixed(0)} MiB`);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 1_800_000);
