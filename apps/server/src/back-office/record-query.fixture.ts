// Run by data-service's integration test ("answers the record query as LegalWork's table does",
// data-service.test.ts): generated directories sent to the firm's own data service by their owners,
// then every member's query, page by page (POST /api/back-office/query), against what the firm serves
// them (protocol 1, its own evaluation) filtered, searched and sorted with the table's functions.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordPageSchema, BackOfficeRecordSchema, BackOfficeSnapshotSchema, backOfficeQueryError, BackOfficeRecordQuerySchema, type BackOfficeModel,
  type BackOfficeRecord, type BackOfficeRecordQueryInput } from "./schema.js";
import { allPages, generateDirectory, randomQuery, referenceQuery, seeded } from "./record-query.test-support.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()), seeds: z.number().int() })
  .parse(JSON.parse(input));
const users = [settings.admin, settings.member, settings.third];

/** A firm route as a user calls it (the firm's request limits reset first): status and body. */
async function call(user: string, path: string, body: unknown) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
async function sync(user: string, changes: unknown[] = []) {
  const answer = await call(user, "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes });
  assert.equal(answer.status, 200, JSON.stringify(answer.body).slice(0, 2000));
  const snapshot = BackOfficeSnapshotSchema.parse(answer.body);
  assert.deepEqual(snapshot.conflicts, []);
  return snapshot;
}
const query = (user: string) => async (body: BackOfficeRecordQueryInput) => {
  const answer = await call(user, "/api/back-office/query", body);
  assert.equal(answer.status, 200, `${user} ${JSON.stringify(body)}: ${JSON.stringify(answer.body)}`);
  return BackOfficeRecordPageSchema.parse(answer.body);
};

let compared = 0;
for (let seed = 1; seed <= settings.seeds; seed++) {
  await fetch(`${settings.url}/__fixture/empty`, { method: "POST" });
  const random = seeded(1000 + seed);
  let model: BackOfficeModel = BackOfficeModelSchema.parse((await sync(settings.admin)).model);
  const { model: wanted, records } = generateDirectory(random, model, { firm: true, users });
  await sync(settings.admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision, data: wanted }]);
  model = BackOfficeModelSchema.parse((await sync(settings.admin)).model);
  // Each owner sends their own, in the order made (a link names a record sent before it).
  for (let start = 0; start < records.length;) {
    const owner = records[start].ownerId;
    let end = start;
    while (end < records.length && end - start < 100 && records[end].ownerId === owner) end++;
    await sync(owner, records.slice(start, end).map(record => ({ id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision,
      data: { ...record, revision: 0, schemaRevision: model.revision } })));
    start = end;
  }
  for (const user of users) {
    const served = await sync(user);
    const readable = served.records.map(record => BackOfficeRecordSchema.parse(record));
    const readableIds = new Set(readable.map(record => record.id));
    const stored = BackOfficeModelSchema.parse(served.model);
    for (let index = 0; index < 10; index++) {
      const input = randomQuery(random, stored, readable, true, ["matters", "probes", "clients", "projects"]);
      const object = stored.objects.find(item => item.id === input.objectId);
      assert.ok(object);
      const answer = await call(user, "/api/back-office/query", { ...input, cursor: null });
      if (answer.status === 400) {
        // A field the member may not see (no finance rights): refused, as on their computer.
        assert.ok(backOfficeQueryError(object, BackOfficeRecordQuerySchema.parse(input), false), JSON.stringify(answer.body));
        continue;
      }
      const expected = referenceQuery(object, readable, input);
      const pages = await allPages(input, async body => {
        const page = await query(user)(body);
        // Link titles name only what the member reads; the rest is restricted.
        for (const link of page.links) assert.ok(readableIds.has(link.id), `${user} sees a link title of ${link.id}`);
        for (const id of page.restricted) assert.ok(!readableIds.has(id), `${user} reads restricted ${id}`);
        for (const record of page.records) assert.deepEqual(record, readable.find(item => item.id === record.id), "a page's record is the served one");
        return page;
      });
      assert.deepEqual({ seed, user, input, ids: pages.ids, total: pages.total, groups: pages.groups },
        { seed, user, input, ids: expected.ids, total: expected.ids.length, groups: expected.groups });
      compared++;
    }
  }
  // A cursor is the member's own: another's is refused, as is one of another query.
  const first = await query(settings.member)({ objectId: "probes", limit: 1 });
  assert.ok(first.nextCursor);
  assert.equal((await call(settings.third, "/api/back-office/query", { objectId: "probes", limit: 1, cursor: first.nextCursor })).status, 400);
  assert.equal((await call(settings.member, "/api/back-office/query", { objectId: "probes", sortDirection: "desc", cursor: first.nextCursor })).status, 400);
  assert.equal((await call(settings.member, "/api/back-office/query", { objectId: "projectLinks" })).status, 403);
  assert.equal((await call(settings.member, "/api/back-office/query", { objectId: "probes", sortField: "secret" })).status, 400);
}
assert.ok(compared >= settings.seeds * 20, `compared ${compared} queries`);
console.log(`record query: ${compared} queries compared at the firm`);
