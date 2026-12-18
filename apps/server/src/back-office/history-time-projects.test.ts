import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  BackOfficeAuditEntrySchema, BackOfficeStoredRecordSchema, defaultBackOfficeModel, readableBackOfficeHistory,
  type BackOfficeActor,
} from "./schema.js";

// A time entry's old version is read under the project it had then (contract: readableBackOfficeHistory).
const model = defaultBackOfficeModel(10);
const actor: BackOfficeActor = { userId: "lawyer", model: false, edit: true, finance: true };
const hash = (n: number) => n.toString(16).padStart(64, "0");
const stream = randomUUID();
let sequence = 0;
const entry = (entityType: "record" | "timesheet" | "model", entityId: string, before: unknown, after: unknown) => {
  sequence += 1;
  const eventId = randomUUID();
  return BackOfficeAuditEntrySchema.parse({
    payload: { version: 2, streamId: stream, sequence, eventId, recordedAt: new Date(sequence * 1000).toISOString(), scope: "firm",
      actor: { id: "lawyer", name: null, kind: "user", identitySource: "platform", deviceId: null, agentId: null }, action: "update", entityType, entityId, modelRevision: model.revision,
      payloadNonce: hash(1), beforeNonce: before === null ? null : hash(2), afterNonce: after === null ? null : hash(3), before, after },
    proof: { version: 2, streamId: stream, eventId, scopeKey: hash(4), sequence, previousHash: hash(5), payloadHash: hash(6), entityType,
      entityKey: hash(7), beforeHash: hash(8), afterHash: hash(9), hash: hash(10), publicKey: "AA==", signature: "AA==" },
  });
};
const id = randomUUID(), [a, b] = [randomUUID(), randomUUID()];
const version = (revision: number, hidden?: string) => ({
  ...BackOfficeStoredRecordSchema.parse({ id, objectId: "timeEntries", values: { billingNarrative: `Synthetic work ${revision}` }, revision, schemaRevision: model.revision,
    ownerId: "lawyer", createdAt: new Date(0).toISOString(), updatedAt: new Date(revision * 1000).toISOString(), archivedAt: null }),
  ...hidden ? { timesheet: { entry: { projectId: hidden } } } : {},
});
const state = (revision: number, project: string) => ({ id, kind: "entry", revision, project_id: project });
const shown = (entries: ReturnType<typeof entry>[], projectIds: string[]) => readableBackOfficeHistory({
  entries, model, records: [version(3)], views: [], actor, target: { type: "record", id }, projectIds: new Set(projectIds),
}).map(item => JSON.stringify(item)).join("\n");

test("a time entry's old version is shown only to who reads the project it had then", () => {
  const entries = [
    entry("model", "model", null, model),
    entry("record", id, null, version(1, a)),
    // Moved to project B, the hidden key gone: the time state says where it is from revision 2 on.
    entry("record", id, version(1, a), version(2)),
    entry("timesheet", id, null, state(2, b)),
    entry("record", id, version(2), version(3)),
  ];
  expect(shown(entries, [a, b])).toContain("Synthetic work 1");
  expect(shown(entries, [b])).not.toContain("Synthetic work 1");
  expect(shown(entries, [b])).toContain("Synthetic work 3");
  expect(shown(entries, [a])).not.toContain("Synthetic work 2");
  // States that disagree at a revision: that version is shown to nobody.
  const disputed = [...entries, entry("timesheet", id, state(2, b), state(2, a))];
  expect(shown(disputed, [a, b])).not.toContain("Synthetic work 2");
});
