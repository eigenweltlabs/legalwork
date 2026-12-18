// Run by data-service.test.ts ("answers `and` and totals as LegalWork's table does"), with bun from
// apps/server: generated directories sent to the firm by their owners, then each member's queries with
// `and` (fields, and the record's own dates) and `sumFields`, page by page, against what the firm serves
// them filtered and totalled with the table's functions (apps/server record-query.test-support.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordPageSchema, BackOfficeRecordSchema, BackOfficeSnapshotSchema, backOfficeQueryError, BackOfficeRecordQuerySchema, type BackOfficeModel,
  type BackOfficeRecordQueryInput } from "../../../../apps/server/src/back-office/schema.js";
import { allPages, generateDirectory, randomQuery, referenceQuery, seeded } from "../../../../apps/server/src/back-office/record-query.test-support.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()), seeds: z.number().int() })
  .parse(JSON.parse(input));
const users = [settings.admin, settings.member, settings.third];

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

let compared = 0, dated = 0, any = 0, summed = 0;
for (let seed = 1; seed <= settings.seeds; seed++) {
  await fetch(`${settings.url}/__fixture/empty`, { method: "POST" });
  const random = seeded(2000 + seed);
  let model: BackOfficeModel = BackOfficeModelSchema.parse((await sync(settings.admin)).model);
  const { model: wanted, records } = generateDirectory(random, model, { firm: true, users });
  await sync(settings.admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision, data: wanted }]);
  model = BackOfficeModelSchema.parse((await sync(settings.admin)).model);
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
    const stored = BackOfficeModelSchema.parse(served.model);
    const stamps = readable.flatMap(record => [record.createdAt, record.updatedAt]);
    for (let index = 0; index < 10; index++) {
      const base = randomQuery(random, stored, readable, true, ["matters", "probes", "clients", "projects"]);
      const object = stored.objects.find(item => item.id === base.objectId);
      assert.ok(object);
      // `and`: conditions a query of this type would filter by, and the record's own dates.
      const extra = randomQuery(random, stored, readable, true, [object.id]);
      const fieldsAnd = random() < 0.7 ? (extra.filterCriteria?.conditions ?? []).slice(0, 2) : [];
      const datesAnd = random() < 0.6 && stamps.length ? Array.from({ length: 1 + Math.floor(random() * 2) }, () => ({
        fieldId: random() < 0.5 ? "createdAt" : "updatedAt", operator: (["gt", "gte", "lt", "lte"] as const)[Math.floor(random() * 4)],
        values: [stamps[Math.floor(random() * stamps.length)]] })) : [];
      const currency = object.fields.filter(field => field.type === "currency" && field.visibility !== "private").map(field => field.id);
      const inputQuery: BackOfficeRecordQueryInput = {
        ...base,
        ...(base.filterCriteria && random() < 0.5 ? { filterCriteria: { ...base.filterCriteria, mode: "any" } } : {}),
        and: [...fieldsAnd, ...datesAnd],
        sumFields: currency.filter(() => random() < 0.6),
      };
      const answer = await call(user, "/api/back-office/query", { ...inputQuery, cursor: null });
      if (answer.status === 400) {
        assert.ok(backOfficeQueryError(object, BackOfficeRecordQuerySchema.parse(inputQuery), false), JSON.stringify(answer.body));
        continue;
      }
      const expected = referenceQuery(object, readable, inputQuery);
      const pages = await allPages(inputQuery, async body => {
        const page = await call(user, "/api/back-office/query", body);
        assert.equal(page.status, 200, `${user} ${JSON.stringify(body)}: ${JSON.stringify(page.body)}`);
        return BackOfficeRecordPageSchema.parse(page.body);
      });
      const sums = inputQuery.sumFields?.length ? expected.sums : undefined;
      assert.deepEqual({ seed, user, input: inputQuery, ids: pages.ids, total: pages.total, groups: pages.groups, sums: pages.sums },
        { seed, user, input: inputQuery, ids: expected.ids, total: expected.ids.length, groups: expected.groups, sums });
      compared++;
      if (datesAnd.length) dated++;
      if (inputQuery.filterCriteria?.mode === "any" && inputQuery.and?.length) any++;
      if (inputQuery.sumFields?.length) summed++;
    }
  }
  // A record's own dates compare only by gt/gte/lt/lte with a date; another field the reader lacks is refused.
  assert.equal((await call(settings.member, "/api/back-office/query", { objectId: "matters", and: [{ fieldId: "createdAt", operator: "contains", values: ["2024"] }] })).status, 400);
  assert.equal((await call(settings.member, "/api/back-office/query", { objectId: "matters", and: [{ fieldId: "updatedAt", operator: "gt", values: ["soon"] }] })).status, 400);
  assert.equal((await call(settings.member, "/api/back-office/query", { objectId: "matters", sumFields: ["name"] })).status, 400);
}
assert.ok(compared >= settings.seeds * 20 && dated > 0 && any > 0 && summed > 0, `compared ${compared} queries (${dated} by date, ${any} "any" with and, ${summed} with totals)`);
console.log(`record query and/sumFields: ${compared} queries compared at the firm (${dated} by date, ${any} "any" with and, ${summed} with totals)`);
