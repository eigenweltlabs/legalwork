// Run by data-service.test.ts ("erases what a computer made privately …"), with bun from apps/server:
// the member's computer (LegalWork's record store, record sync, task, calendar and item steps,
// unchanged) makes, in a project that shares none of them, a long note (its text a file), a
// Tabular Review with an earlier run, a task with a note and an attachment, and a calendar entry
// from an iCal too long for a field (a file). Each name holds `marker`T, each text `marker`B,
// each file name `marker`F where the computer chooses it from the item. The test erases them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BackOfficeSnapshotSchema } from "../../../../apps/server/src/back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../../../../apps/server/src/back-office/store.js";
import { cancelScheduledBackOfficeSync, syncBackOffice } from "../../../../apps/server/src/back-office/sync.js";
import { backOfficeAccess } from "../../../../apps/server/src/back-office/access.js";
import { backOfficeTestConfig } from "../../../../apps/server/src/back-office/config.test-support.js";
import { syncCalendarRecords } from "../../../../apps/server/src/calendar/records.js";
import { calendarStore } from "../../../../apps/server/src/calendar/store.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../../../../apps/server/src/eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../../../../apps/server/src/org-policy.js";
import { syncProjectItemRecords } from "../../../../apps/server/src/project-item-records.js";
import { ensureProjectId, updateProjectFolders } from "../../../../apps/server/src/project-store.js";
import { PROJECT_SYNC_SCHEMA } from "../../../../apps/server/src/project-sync-store.js";
import { ReviewStore } from "../../../../apps/server/src/reviews/storage.js";
import { syncTaskRecords } from "../../../../apps/server/src/task-records.js";
import { taskStore } from "../../../../apps/server/src/task-store.js";
import type { ServerConfig } from "../../../../apps/server/src/types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), member: z.string(), tokens: z.record(z.string(), z.string()), marker: z.string() }).parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const root = await mkdtemp(join(tmpdir(), "legalwork-erase-"));
const WS = "akte";
const scope = { documents: false, notes: false, tasks: false, recordings: false, metadata: true, reviews: false, calendar: false };
const { member, marker } = settings;
let config: ServerConfig | undefined;

async function firm(method: string, path: string, body?: unknown): Promise<unknown> {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[member]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
/** A record round with the task, calendar and item steps after it, as the app runs them. */
async function sync(desk: ServerConfig) {
  for (let round = 0; round < 2; round++) {
    await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
    cancelScheduledBackOfficeSync(desk);
    await syncBackOffice(desk);
    await syncTaskRecords(desk, { complete: true });
    await syncCalendarRecords(desk, { complete: true });
    await syncProjectItemRecords(desk, { complete: true, now: () => Date.now() + 60_000 });
    cancelScheduledBackOfficeSync(desk);
  }
}

try {
  // The member's project at the firm, sharing none of its content, and its record.
  const project = randomUUID();
  await firm("POST", "/api/projects", { id: project, name: "Akte", scope, access: "members", members: [] });
  const { model } = BackOfficeSnapshotSchema.parse(await firm("POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const now = new Date().toISOString();
  const made = BackOfficeSnapshotSchema.parse(await firm("POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [{
    id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id: project, objectId: "projects", values: { name: "Akte" }, revision: 0,
      schemaRevision: model.revision, access: "members", members: [], sharing: { entries: [], follows: false }, ownerId: member, createdAt: now, updatedAt: now, archivedAt: null } }] }));
  assert.deepEqual(made.conflicts, []);

  // The member's computer with the project as a layout 2 project.
  const desk = backOfficeTestConfig(join(root, "Max"), { token: "integration-only", hostToken: "integration-only-host" });
  config = desk;
  await mkdir(join(root, "Max"), { recursive: true });
  await writeEigenweltConnection(desk, {
    account: { userId: member, orgId: settings.orgId, orgName: "Integration firm", userName: "Max", userEmail: null, orgRole: "org:member" },
    platformURL: settings.url, platformToken: settings.tokens[member], accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
  await scheduleOrgPolicySync(desk, { force: true });
  await backOfficeAccess(desk, true);
  const records = await backOfficeStore(desk);
  records.setSync(settings.orgId, true);
  const path = join(root, "Max", "Akte");
  await mkdir(path);
  await ensureProjectId(path, project);
  await updateProjectFolders(path, () => []);
  desk.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
  for (const statement of PROJECT_SYNC_SCHEMA) records.db.exec(statement);
  records.db.run("INSERT INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'member', ?, 1, 'active', 0, 0)",
    [WS, project, settings.orgId, JSON.stringify({ scope })]);
  await sync(desk);

  // A note longer than a field: its text goes as a file named as the note.
  await mkdir(join(path, "Notes"), { recursive: true });
  await writeFile(join(path, "Notes", `${marker}T-ee006b40.md`), `${marker}B `.repeat(2_000));
  // A Tabular Review, completed once: its earlier run.
  const reviews = new ReviewStore(path), review = randomUUID(), run = randomUUID();
  await reviews.create({ id: review, name: `${marker}T`, sessionId: "ses_max", revision: 0, createdAt: 1, updatedAt: 1,
    settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } }, documents: [], cells: [], status: "draft", runId: null, error: null,
    columns: [{ key: "parties", label: "Parties", question: `${marker}B`, kind: "text", options: [], hint: "" }] });
  // A task with a note and an attachment, as the Tasks screen makes them.
  const tasks = await taskStore(desk);
  tasks.setWorkspace(WS, project);
  const actor = { userId: member, name: "Max", email: null };
  const { id: task } = tasks.createTask({ title: `${marker}T`, projectId: WS }, actor);
  tasks.patchTask(task, { note: `${marker}B` }, actor);
  await tasks.addAttachment(task, { filename: `${marker}F.txt`, contentType: "text/plain", bytes: new TextEncoder().encode(`${marker}B`) });
  // An entry from an iCal longer than a field: the iCal goes as the record's file.
  const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:${randomUUID()}@test\r\nDTSTAMP:20260901T000000Z\r\nDTSTART:20261222T090000Z\r\n`
    + `SUMMARY:${marker}T\r\nDESCRIPTION:${`${marker}B `.repeat(2_000)}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  const [entry] = (await calendarStore(desk)).import(WS, ics, `${marker}F.ics`);
  await sync(desk);
  await reviews.update(review, current => { current.status = "complete"; current.runId = run; });
  await reviews.archive(await reviews.read(review));
  await sync(desk);
  await sync(desk);
  assert.equal(tasks.pendingParts().length, 0, "the task's parts went up");

  // At the firm: each its owner's alone, files where the text is long.
  const { records: firmRecords } = BackOfficeSnapshotSchema.parse(await firm("POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const mine = firmRecords.filter(record => record.values.project === project && record.objectId !== "projects");
  assert.deepEqual(mine.map(record => record.objectId).sort(), ["calendarEntries", "notes", "reviewRuns", "reviews", "tasks"]);
  for (const record of mine) {
    assert.deepEqual(record.sharing, { entries: [], follows: false }, record.objectId);
    assert.equal(record.ownerId, member);
  }
  const values = (objectId: string) => mine.find(record => record.objectId === objectId)?.values;
  for (const [objectId, field] of [["notes", "bodyFile"], ["reviews", "reviewFile"], ["reviewRuns", "runFile"], ["calendarEntries", "icalFile"]])
    assert.ok(Array.isArray(values(objectId)?.[field]), `${objectId} ${field}`);
  assert.equal(values("calendarEntries")?.name, `${marker}T`);
  assert.equal(mine.find(record => record.objectId === "calendarEntries")?.id, entry.id);
  assert.deepEqual([values("tasks")?.noteCount, values("tasks")?.attachmentCount], [1, 1]);
  console.log("erase: the computer made a private note, review with run, task with its parts and an entry with its iCal at the firm");
} finally {
  if (config) {
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    await closeBackOfficeStoreForTests(config);
  }
  await rm(root, { recursive: true, force: true });
}
