// Run by data-service.test.ts ("brings an entry, a 1 MB iCal as its file, …"), with bun from
// apps/server: two computers (LegalWork's calendar store, record sync and calendar step,
// unchanged) against the firm. An entry one member makes in a project reaches the other; a 1 MB
// iCal import travels as the record's file; the project's "share calendar" switch off takes the
// entry from the other, on brings it back; a change made on both comes back as a conflict.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BackOfficeSnapshotSchema } from "../../../../apps/server/src/back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../../../../apps/server/src/back-office/store.js";
import { cancelScheduledBackOfficeSync, syncBackOffice } from "../../../../apps/server/src/back-office/sync.js";
import { backOfficeAccess } from "../../../../apps/server/src/back-office/access.js";
import { backOfficeTestConfig } from "../../../../apps/server/src/back-office/config.test-support.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../../../../apps/server/src/eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../../../../apps/server/src/org-policy.js";
import { PROJECT_SYNC_SCHEMA } from "../../../../apps/server/src/project-sync-store.js";
import { syncTaskRecords } from "../../../../apps/server/src/task-records.js";
import { ensureProjectId } from "../../../../apps/server/src/project-store.js";
import { syncCalendarRecords } from "../../../../apps/server/src/calendar/records.js";
import { calendarStore } from "../../../../apps/server/src/calendar/store.js";
import type { ServerConfig } from "../../../../apps/server/src/types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()) }).parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const root = await mkdtemp(join(tmpdir(), "legalwork-calendar-sharing-"));
const configs: ServerConfig[] = [];
const WS = "akte";
const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true, calendar: true };

/** The firm's routes as a user calls them; its request limits reset first. */
async function firm(user: string, method: string, path: string, body?: unknown): Promise<unknown> {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** A member's computer, signed in to the firm with record sync on, with the firm's project as `akte`. */
async function computer(user: string, project: string) {
  const config = backOfficeTestConfig(join(root, user), { token: "integration-only", hostToken: "integration-only-host" });
  await mkdir(join(root, user), { recursive: true });
  configs.push(config);
  await writeEigenweltConnection(config, {
    account: { userId: user, orgId: settings.orgId, orgName: "Integration firm", userName: null, userEmail: null, orgRole: "org:member" },
    platformURL: settings.url, platformToken: settings.tokens[user], accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
  await scheduleOrgPolicySync(config, { force: true });
  await backOfficeAccess(config, true);
  (await backOfficeStore(config)).setSync(settings.orgId, true);
  // The project on this computer, as its project sync links it.
  const path = join(root, user, "Akte");
  await mkdir(path);
  await ensureProjectId(path, project);
  config.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
  const { db } = (await calendarStore(config)).records;
  for (const statement of PROJECT_SYNC_SCHEMA) db.exec(statement);
  db.run("INSERT INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'member', ?, 1, 'active', 0, 0)",
    [WS, project, settings.orgId, JSON.stringify({ scope })]);
  return config;
}

/** A record round and the task and calendar steps after it, as the app runs them. */
async function sync(config: ServerConfig) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  cancelScheduledBackOfficeSync(config);
  await syncBackOffice(config);
  await syncTaskRecords(config, { complete: true });
  await syncCalendarRecords(config, { complete: true });
  return calendarStore(config);
}

try {
  const { member, third } = settings;
  // The member's project at the firm, shared with the firm and its calendar, and its record.
  const project = randomUUID();
  await firm(member, "POST", "/api/projects", { id: project, name: "Akte", scope, access: "org" });
  const { model } = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const now = new Date().toISOString();
  const listing = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [{
    id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id: project, objectId: "projects", values: { name: "Akte" }, revision: 0,
      schemaRevision: model.revision, access: "members", members: [], sharing: { entries: [], follows: false }, ownerId: member, createdAt: now, updatedAt: now, archivedAt: null } }] }));
  assert.deepEqual(listing.conflicts, []);
  const [max, tim] = [await computer(member, project), await computer(third, project)];
  for (const config of [max, tim]) await sync(config);

  // The member makes an entry, as the Calendar does: it reaches the third's computer.
  const mine = await sync(max);
  const entry = mine.create(WS, { title: "Frist Klageerwiderung", start: "2026-12-20" });
  await sync(max);
  assert.equal((await sync(tim)).get(WS, entry.id).title, "Frist Klageerwiderung");

  // A 1 MB iCal import goes as the record's file and arrives whole.
  const description = "Sachverhalt ".repeat(85_000);
  const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:big@test\r\nDTSTAMP:20260901T000000Z\r\nDTSTART:20261222T090000Z\r\nSUMMARY:Großer Termin\r\nDESCRIPTION:${description}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  const [big] = mine.import(WS, ics, "import.ics");
  assert.ok(big.ical.length > 1_000_000);
  await sync(max);
  await sync(max);
  await sync(tim);
  const { records } = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const stored = records.find(record => record.id === big.id)?.values;
  assert.equal(stored?.ical, null);
  assert.equal(Array.isArray(stored?.icalFile) && stored.icalFile.length, 1);
  const arrived = (await sync(tim)).get(WS, big.id);
  assert.equal(arrived.ical, big.ical);
  assert.equal(arrived.title, "Großer Termin");

  // The owner switches "share calendar" off: the entries leave the third's computer. On: they come back.
  await firm(member, "PATCH", `/api/projects/${project}`, { scope: { ...scope, calendar: false } });
  assert.deepEqual((await sync(tim)).list(WS), []);
  await firm(member, "PATCH", `/api/projects/${project}`, { scope });
  await sync(tim);
  assert.deepEqual((await sync(tim)).list(WS).map(item => item.id).sort(), [entry.id, big.id].sort());

  // Changed on both computers: the second to send gets the firm's version and keeps its own beside it to choose.
  const theirs = await sync(tim);
  theirs.patch(WS, entry.id, { revision: theirs.get(WS, entry.id).revision, title: "Tims Titel" });
  const ours = await calendarStore(max);
  ours.patch(WS, entry.id, { revision: ours.get(WS, entry.id).revision, title: "Max' Titel" });
  await sync(tim);
  const after = await sync(max);
  assert.equal(after.get(WS, entry.id).title, "Max' Titel");
  assert.deepEqual(after.conflicts(WS).map(item => item.title), ["Tims Titel"]);
  after.resolve(WS, entry.id, after.get(WS, entry.id).revision, "mine");
  await sync(max);
  assert.equal((await sync(tim)).get(WS, entry.id).title, "Max' Titel");
  console.log("calendar sharing: an entry and a 1 MB iCal reach the project's readers, leave with the switch, come back, and a concurrent change is a conflict to choose");
} finally {
  for (const config of configs) {
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    await closeBackOfficeStoreForTests(config);
  }
  await rm(root, { recursive: true, force: true });
}
