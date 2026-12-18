// Run by data-service's integration test when LEGALWORK_RECORD_QUERY_MEASURE=1 ("measures the record query"):
// about 100,000 records sent to the firm's data service by their owner, then the record query timed over HTTP
// for a member who reads most of them. The test's Postgres is disposable; nothing is kept.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordPageSchema, type BackOfficeRecordQueryInput, type BackOfficeSharing } from "./schema.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()), scale: z.number() }).parse(JSON.parse(input));

async function call(user: string, path: string, body: unknown) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}
const memory = async () => z.object({ rss: z.number(), heapUsed: z.number() }).parse(await (await fetch(`${settings.url}/__fixture/memory`, { method: "POST" })).json());

await fetch(`${settings.url}/__fixture/empty`, { method: "POST" });
const model = BackOfficeModelSchema.parse((await call(settings.member, "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] })).model);
const at = new Date().toISOString(), statuses = ["Intake", "Active", "On hold", "Closed"];
const ids: Record<string, string[]> = { clients: [], matters: [], people: [] };
let sent = 0;
const started = performance.now();
const send = async (objectId: string, count: number, values: (index: number) => Record<string, unknown>) => {
  for (let start = 0; start < Math.round(count * settings.scale); start += 100) {
    const changes = Array.from({ length: Math.min(100, Math.round(count * settings.scale) - start) }, (_, offset) => {
      const id = randomUUID(), roll = Math.random();
      ids[objectId].push(id);
      const sharing: BackOfficeSharing = roll < 0.7 ? { entries: [{ kind: "firm", role: "edit" }], follows: false }
        : roll < 0.8 ? { entries: [{ kind: "user", id: settings.third, role: "view" }], follows: false } : { entries: [], follows: false };
      return { id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id, objectId, values: values(start + offset), revision: 0, schemaRevision: model.revision,
        ownerId: settings.member, createdAt: at, updatedAt: at, archivedAt: null, sharing, access: sharing.entries.length === 1 && sharing.entries[0].kind === "firm" ? "org" : "members",
        members: sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : []) } };
    });
    const answer = z.object({ conflicts: z.array(z.unknown()) }).parse(await call(settings.member, "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, page: { access: null }, changes }));
    if (answer.conflicts.length) throw new Error(JSON.stringify(answer.conflicts[0]));
    sent += changes.length;
  }
};
const pick = (objectId: string) => ids[objectId][Math.floor(Math.random() * ids[objectId].length)];
await send("people", 20_000, index => ({ name: `Person ${index}` }));
await send("clients", 20_000, index => ({ name: `Mandant ${Math.floor(Math.random() * 1e6)} ${index}` }));
await send("matters", 60_000, index => ({ name: `Akte ${Math.floor(Math.random() * 1e6)}`, fileNumber: `2024/${index}`, status: statuses[index % 4], clients: [pick("clients")] }));
console.log(`${sent} records sent in ${((performance.now() - started) / 1000).toFixed(0)} s`);

const before = await memory();
let peak = before.rss;
const measure = async (label: string, body: BackOfficeRecordQueryInput) => {
  const runs: number[] = [];
  let page = BackOfficeRecordPageSchema.parse(await call(settings.third, "/api/back-office/query", body));
  for (let run = 0; run < 3; run++) {
    const from = performance.now();
    page = BackOfficeRecordPageSchema.parse(await call(settings.third, "/api/back-office/query", body));
    runs.push(performance.now() - from);
    peak = Math.max(peak, (await memory()).rss);
  }
  console.log(`${label}: ${Math.min(...runs).toFixed(0)}–${Math.max(...runs).toFixed(0)} ms, ${page.records.length} of ${page.total}`);
  return page;
};
const first = await measure("first page, by name", { objectId: "matters" });
let cursor = first.nextCursor;
for (let index = 0; index < 149 && cursor; index++)
  cursor = BackOfficeRecordPageSchema.parse(await call(settings.third, "/api/back-office/query", { objectId: "matters", limit: 200, cursor })).nextCursor;
await measure("page 151 of 200, by cursor", { objectId: "matters", limit: 200, cursor });
await measure("text search", { objectId: "matters", query: "akte 77" });
await measure("relation filter (clients is one client)", { objectId: "matters", filterCriteria: { mode: "all", conditions: [{ fieldId: "clients", operator: "is", values: [ids.clients[7]] }] } });
await measure("filter SQL does not say (file number contains)", { objectId: "matters", filterCriteria: { mode: "all", conditions: [{ fieldId: "fileNumber", operator: "contains", values: ["/77"] }] } });
await measure("board: group counts by status", { objectId: "matters", groupField: "status" });
const after = await memory();
console.log(`data service memory: rss ${(before.rss / 2 ** 20).toFixed(0)} MiB before, peak ${(peak / 2 ** 20).toFixed(0)} MiB, ${(after.rss / 2 ** 20).toFixed(0)} MiB after`);
