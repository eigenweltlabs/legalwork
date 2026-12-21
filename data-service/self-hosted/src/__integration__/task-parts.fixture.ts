// Run by data-service.test.ts ("serves a task's parts to LegalWork's own client"), with bun from
// apps/server: LegalWork's client for a task's parts (the `record*` functions of
// apps/server eigenwelt-intake.ts) against the firm's routes, as its task sync calls them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BackOfficeSnapshotSchema } from "../../../../apps/server/src/back-office/schema.js";
import {
  recordAddNote, recordDeleteAttachment, recordDownloadAttachment, recordIntakeSubmission, recordListAttachments, recordListNotes, recordUploadAttachment,
} from "../../../../apps/server/src/eigenwelt-intake.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), member: z.string(), tokens: z.record(z.string(), z.string()) }).parse(JSON.parse(input));
const client = { platformURL: settings.url, platformToken: settings.tokens[settings.member] };

async function sync(changes: unknown[] = []) {
  const response = await fetch(`${settings.url}/api/back-office`, { method: "POST", headers: { authorization: `Bearer ${client.platformToken}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol: 1, orderedListFields: true, cursor: 0, changes }) });
  assert.equal(response.status, 200, await response.clone().text());
  const snapshot = BackOfficeSnapshotSchema.parse(await response.json());
  assert.deepEqual(snapshot.conflicts, []);
  return snapshot;
}

// The member's task, as LegalWork makes one.
const { model } = await sync();
const now = new Date().toISOString(), taskId = randomUUID();
await sync([{ id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id: taskId, objectId: "tasks",
  values: { name: "Frist", status: "Open", priority: "No priority", origin: "Desktop" }, revision: 0, schemaRevision: model.revision, access: "org", members: [],
  ownerId: settings.member, createdAt: now, updatedAt: now, archivedAt: null } }]);

// A note, sent twice under its id: one.
assert.deepEqual(await recordListNotes(client, taskId), []);
const note = { id: randomUUID(), body: "Vollmacht liegt vor.", createdAt: "2026-09-16T09:00:00.000Z" };
await recordAddNote(client, taskId, note);
await recordAddNote(client, taskId, note);
const notes = await recordListNotes(client, taskId);
assert.deepEqual(notes.map(({ id, body, createdAt, source, authorUserId }) => ({ id, body, createdAt, source, authorUserId })),
  [{ ...note, source: "member", authorUserId: settings.member }]);

// A file, sent twice under its id: one; read back, then removed (twice: done).
const file = { id: randomUUID(), filename: "Entwurf.txt", contentType: "text/plain", bytes: new TextEncoder().encode("Vollmacht") };
const stored = await recordUploadAttachment(client, taskId, file);
assert.deepEqual(stored, { id: file.id, filename: "Entwurf.txt", contentType: stored?.contentType, size: 9 });
assert.match(stored?.contentType ?? "", /^text\/plain/);
assert.deepEqual(await recordUploadAttachment(client, taskId, file), stored);
assert.deepEqual(await recordListAttachments(client, taskId), [stored]);
assert.equal(new TextDecoder().decode(await recordDownloadAttachment(client, taskId, file.id)), "Vollmacht");
let counts = (await sync()).records.find(record => record.id === taskId)?.values;
assert.deepEqual([counts?.noteCount, counts?.attachmentCount], [1, 1]);
await recordDeleteAttachment(client, taskId, file.id);
await recordDeleteAttachment(client, taskId, file.id);
assert.deepEqual(await recordListAttachments(client, taskId), []);
counts = (await sync()).records.find(record => record.id === taskId)?.values;
assert.deepEqual([counts?.noteCount, counts?.attachmentCount], [1, 0]);

// No submission for a task filed in LegalWork; a task that is not there is a 404 the sync drops its parts on.
assert.equal(await recordIntakeSubmission(client, taskId), null);
await assert.rejects(recordListNotes(client, randomUUID()), { status: 404 });
await assert.rejects(recordAddNote(client, randomUUID(), note), { status: 404 });
console.log("task parts: LegalWork's client and the firm agree");
