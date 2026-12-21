// Run by data-service.test.ts ("brings a task with its parts to a project's readers"), with bun from
// apps/server: two computers (LegalWork's task store, record sync and task step, unchanged) against
// the firm. A task one member makes in a project, with a note and a file, reaches the other; the
// project's "share tasks" switch off takes it from them, on brings it back with its parts.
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
import { recordDownloadAttachment } from "../../../../apps/server/src/eigenwelt-intake.js";
import { syncTaskRecords } from "../../../../apps/server/src/task-records.js";
import { taskStore } from "../../../../apps/server/src/task-store.js";
import type { ServerConfig } from "../../../../apps/server/src/types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()) }).parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const root = await mkdtemp(join(tmpdir(), "legalwork-task-sharing-"));
const configs: ServerConfig[] = [];

/** The firm's routes as a user calls them; its request limits reset first. */
async function firm(user: string, method: string, path: string, body?: unknown): Promise<unknown> {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** A member's computer, signed in to the firm with record sync on. */
async function computer(user: string) {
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
  return config;
}

/** A record round and the task step after it, as the app runs them. */
async function sync(config: ServerConfig) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  cancelScheduledBackOfficeSync(config);
  await syncBackOffice(config);
  await syncTaskRecords(config, { complete: true });
  return taskStore(config);
}

try {
  const { member, third } = settings;
  const [max, tim] = [await computer(member), await computer(third)];
  // The member's project at the firm, shared with the firm and its tasks, and its record.
  const project = randomUUID(), scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true };
  await firm(member, "POST", "/api/projects", { id: project, name: "Akte", scope, access: "org" });
  const { model } = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const now = new Date().toISOString();
  const listing = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [{
    id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id: project, objectId: "projects", values: { name: "Akte" }, revision: 0,
      schemaRevision: model.revision, access: "members", members: [], sharing: { entries: [], follows: false }, ownerId: member, createdAt: now, updatedAt: now, archivedAt: null } }] }));
  assert.deepEqual(listing.conflicts, []);
  for (const config of [max, tim]) await sync(config);

  // The member makes a task in the project, with a note and a file, as the Tasks screen does.
  const mine = await sync(max);
  mine.setWorkspace("akte", project);
  const actor = { userId: member, name: "Max", email: null };
  const { id } = mine.createTask({ title: "Frist prüfen", projectId: "akte" }, actor);
  mine.patchTask(id, { note: "Vollmacht liegt vor." }, actor);
  await mine.addAttachment(id, { filename: "Entwurf.txt", contentType: "text/plain", bytes: new TextEncoder().encode("Vollmacht") });
  await sync(max);
  await sync(max);
  assert.equal(mine.pendingParts().length, 0, "the parts went up");

  /** The task on the third's computer after a round, with its notes and files, or null. */
  const arrived = async () => {
    const theirs = await sync(tim);
    const task = theirs.getTask(id);
    return task && { title: task.title, notes: theirs.listNotes(id).map(note => note.body), files: task.attachments.map(file => file.filename),
      // A file's bytes come when it is opened, from the firm.
      bytes: new TextDecoder().decode(await recordDownloadAttachment({ platformURL: settings.url, platformToken: settings.tokens[third] }, id, task.attachments[0]?.id ?? "")) };
  };
  const whole = { title: "Frist prüfen", notes: ["Vollmacht liegt vor."], files: ["Entwurf.txt"], bytes: "Vollmacht" };
  assert.deepEqual(await arrived(), whole);

  // The owner switches "share tasks" off: it leaves the third's computer. On: it comes back with its parts.
  await firm(member, "PATCH", `/api/projects/${project}`, { scope: { ...scope, tasks: false } });
  assert.equal(await arrived(), null);
  await firm(member, "PATCH", `/api/projects/${project}`, { scope });
  assert.deepEqual(await arrived(), whole);
  console.log("task sharing: a project's task reaches its readers, leaves with the switch and comes back with its parts");
} finally {
  for (const config of configs) {
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    await closeBackOfficeStoreForTests(config);
  }
  await rm(root, { recursive: true, force: true });
}
