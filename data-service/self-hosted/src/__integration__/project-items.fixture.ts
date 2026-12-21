// Run by data-service.test.ts ("syncs notes and Tabular Reviews between computers …" and "moves the rows
// while a computer with the same files waits …"), with bun from apps/server: computers with LegalWork's record store, record sync
// and project item reconciler (apps/server/src/project-item-records.ts, unchanged) against the firm.
// Part "live": the member's two computers, a colleague who edits the project and one who views it.
// Part "rows": a firm that still has rows of the old item sync, and a computer with the same files.
// Part "connections": folder connections (apps/server/src/project-connection-records.ts) between the same four computers.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { BackOfficeFilesSchema, BackOfficeSnapshotSchema, projectItemRecordId, type BackOfficeRecord } from "../../../../apps/server/src/back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../../../../apps/server/src/back-office/store.js";
import { cancelScheduledBackOfficeSync, syncBackOffice } from "../../../../apps/server/src/back-office/sync.js";
import { backOfficeAccess } from "../../../../apps/server/src/back-office/access.js";
import { backOfficeTestConfig } from "../../../../apps/server/src/back-office/config.test-support.js";
import { loadAttachedFile } from "../../../../apps/server/src/back-office/file-sync.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../../../../apps/server/src/eigenwelt-connection-store.js";
import { ApiError } from "../../../../apps/server/src/errors.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../../../../apps/server/src/org-policy.js";
import { ITEM_NAME_TAKEN, ITEM_NOT_SHARED, itemSyncReport, syncProjectItemRecords } from "../../../../apps/server/src/project-item-records.js";
import { REVIEW_SYNC_PREFIX } from "../../../../apps/server/src/project-review-sync.js";
import { noteConnectionChanges } from "../../../../apps/server/src/project-connection-records.js";
import { addConnection, makeMain, removeConnection, setConnectionShared, type CloudReference } from "../../../../apps/server/src/project-connections.js";
import { ensureProjectId, readProjectDetails, updateProjectFolders } from "../../../../apps/server/src/project-store.js";
import { PROJECT_SYNC_SCHEMA, projectSyncStore } from "../../../../apps/server/src/project-sync-store.js";
import { ReviewStore } from "../../../../apps/server/src/reviews/storage.js";
import { syncTaskRecords } from "../../../../apps/server/src/task-records.js";
import type { ServerConfig } from "../../../../apps/server/src/types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({
  url: z.string().url(), orgId: z.string(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()),
  part: z.enum(["live", "rows", "connections"]),
  /** Part "rows": the project and the bodies of its rows in project_items. */
  project: z.string().optional(), rows: z.object({ note: z.string(), long: z.string(), review: z.string(), reviewId: z.string(), tombstone: z.string() }).optional(),
}).parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const root = await mkdtemp(join(tmpdir(), "legalwork-project-items-"));
const configs: ServerConfig[] = [];
const WS = "akte";
const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true, reviews: true };
type Switches = { notes: boolean; reviews: boolean };
type Desk = { config: ServerConfig; user: string; path: string };
const NOTE = "Termin-ee006b29.md";
const STALE_CREATE = "The record changed on another device. Review both changes.";
const STILL_MOVING = "The firm is still moving its tasks, calendar, notes, Tabular Reviews and folder connections into Back Office. LegalWork tries again shortly.";

/** The firm's routes as a user calls them; its request limits reset first. */
async function call(user: string, method: string, path: string, body?: unknown) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  return fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function firm(user: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await call(user, method, path, body);
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
/** What the firm serves a user of a record (protocol 1, read whole), or undefined. */
const served = async (user: string, id: string): Promise<BackOfficeRecord | undefined> =>
  BackOfficeSnapshotSchema.parse(await firm(user, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] })).records.find(record => record.id === id);
/** A record file's download as a user asks the firm for it: its status and answer. */
async function download(user: string, value: unknown) {
  const [file] = BackOfficeFilesSchema.parse(value);
  const response = await call(user, "POST", "/api/back-office/files", { action: "download", id: file.id, recordId: file.recordId, fieldId: file.fieldId });
  return { status: response.status, ...z.object({ code: z.string().optional(), message: z.string().optional() }).parse(await response.json()) };
}

/** A member's computer, signed in to the firm with record sync on, with the firm's project as a layout 2 project. */
async function computer(user: string, label: string, project: string): Promise<Desk> {
  const config = backOfficeTestConfig(join(root, label), { token: "integration-only", hostToken: "integration-only-host" });
  await mkdir(join(root, label), { recursive: true });
  configs.push(config);
  await writeEigenweltConnection(config, {
    account: { userId: user, orgId: settings.orgId, orgName: "Integration firm", userName: label, userEmail: null, orgRole: "org:member" },
    platformURL: settings.url, platformToken: settings.tokens[user], accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
  await scheduleOrgPolicySync(config, { force: true });
  await backOfficeAccess(config, true);
  const records = await backOfficeStore(config);
  records.setSync(settings.orgId, true);
  const path = join(root, label, "Akte");
  await mkdir(path);
  await ensureProjectId(path, project);
  await updateProjectFolders(path, () => []);
  config.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
  // The project's link, as its project sync keeps it (with the switches the firm says).
  for (const statement of PROJECT_SYNC_SCHEMA) records.db.exec(statement);
  records.db.run("INSERT INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'member', ?, 1, 'active', 0, 0)",
    [WS, project, settings.orgId, JSON.stringify({ scope })]);
  return { config, user, path };
}
/** The project's switches as the project sync brings them to each computer. */
async function linked(desks: Desk[], switches: Switches) {
  for (const desk of desks) (await backOfficeStore(desk.config)).db.run("UPDATE project_links SET settings_json = ?", [JSON.stringify({ scope: { ...scope, ...switches } })]);
}

/** A record round, as the app runs it (with the task step after it). */
async function round(desk: Desk) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  cancelScheduledBackOfficeSync(desk.config);
  await syncBackOffice(desk.config);
  await syncTaskRecords(desk.config, { complete: true });
  cancelScheduledBackOfficeSync(desk.config);
}
/** The item pass after a round (its clock a minute ahead, so a file just written counts as written). */
async function pass(desk: Desk, complete = true) {
  await syncProjectItemRecords(desk.config, { complete, now: () => Date.now() + 60_000 });
  cancelScheduledBackOfficeSync(desk.config);
}
/** Per computer: a round, a pass, a round to send, a pass to settle. */
async function sync(...desks: Desk[]) {
  for (const desk of desks) {
    await round(desk);
    await pass(desk);
    await round(desk);
    await pass(desk);
  }
}
const syncError = async (desk: Desk) => {
  const { actor } = await backOfficeAccess(desk.config, true);
  return (await backOfficeStore(desk.config)).syncState(settings.orgId, actor).error;
};
const outboxErrors = async (desk: Desk) => (await backOfficeStore(desk.config)).db.all("SELECT error FROM bo_outbox WHERE scope = ?", [settings.orgId]).map(row => row.error);

const notePath = (desk: Desk, name = NOTE) => join(desk.path, "Notes", name);
async function writeNote(desk: Desk, text: string, name = NOTE) {
  await mkdir(join(desk.path, "Notes"), { recursive: true });
  await writeFile(notePath(desk, name), text);
}
const readNote = (desk: Desk, name = NOTE) => readFile(notePath(desk, name), "utf8").catch(() => null);
const notesOf = async (desk: Desk) => (await readdir(join(desk.path, "Notes"))).filter(name => !name.startsWith(".")).sort();
const textsOf = async (desk: Desk) => Promise.all((await notesOf(desk)).map(name => readFile(notePath(desk, name), "utf8")));
async function trashed(desk: Desk, name: string): Promise<string | null> {
  const trash = join(desk.path, ".legalwork", "sync-trash");
  for (const each of await readdir(trash).catch(() => [])) {
    const text = await readFile(join(trash, each, name), "utf8").catch(() => null);
    if (text !== null) return text;
  }
  return null;
}
const reviewFile = (desk: Desk, key: string) => join(desk.path, ".opencode", "legalwork", "reviews", key);

type SavedReview = Parameters<ReviewStore["create"]>[0];
const REVIEW = "5c0ffee0-1111-4222-8333-944445555777", RUN = "6d0ffee0-1111-4222-8333-944445555777";
const review = (values: Partial<SavedReview> = {}): SavedReview => ({
  id: REVIEW, name: "Prüfung", sessionId: "ses_max", revision: 0, createdAt: 1, updatedAt: 1,
  settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } }, columns: [], documents: [], cells: [], status: "draft", runId: null, error: null, ...values,
});
const PARTIES = { key: "parties", label: "Parties", question: "Who are the parties?", kind: "text" as const, options: [], hint: "" };

async function live() {
  const { admin, member, third } = settings;
  // The member's project at the firm and its record: the admin edits it, the third views it.
  const project = randomUUID();
  assert.equal((await call(member, "POST", "/api/projects", { id: project, name: "Akte", scope, access: "members",
    members: [{ userId: admin, role: "editor" }, { userId: third, role: "viewer" }] })).status, 201);
  const { model } = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const now = new Date().toISOString();
  const made = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [{
    id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id: project, objectId: "projects", values: { name: "Akte" }, revision: 0,
      schemaRevision: model.revision, access: "members", members: [], sharing: { entries: [], follows: false }, ownerId: member, createdAt: now, updatedAt: now, archivedAt: null } }] }));
  assert.deepEqual(made.conflicts, []);
  const max = await computer(member, "Max", project), laptop = await computer(member, "Max-Laptop", project);
  const ada = await computer(admin, "Ada", project), tim = await computer(third, "Tim", project);
  const desks = [max, laptop, ada, tim];
  const noteId = (name = NOTE) => projectItemRecordId(project, "note", name);
  const switched = async (switches: Switches) => {
    await firm(member, "PATCH", `/api/projects/${project}`, { scope: { ...scope, ...switches } });
    await linked(desks, switches);
  };

  // 1. A note written on one computer reaches the others as the same file.
  const first = "# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n";
  await writeNote(max, first);
  await sync(max, ada, laptop, tim);
  assert.equal((await served(admin, noteId()))?.values.body, first);
  for (const desk of [ada, laptop, tim]) assert.equal(await readNote(desk), first);
  // Different words on both: merged everywhere.
  await writeNote(max, first.replace("Montag", "Dienstag"));
  await writeNote(ada, `${first}\nVollmacht mitbringen.\n`);
  await sync(max, ada, ada, max);
  const merged = "# Termin\n\nDer Mandant kommt am Dienstag um zehn Uhr.\n\nVollmacht mitbringen.\n";
  for (const desk of [max, ada]) {
    assert.equal(await readNote(desk), merged);
    assert.deepEqual(await notesOf(desk), [NOTE]);
  }
  assert.equal((await served(member, noteId()))?.values.body, merged);
  // The same words differently: a copy on one computer with its own text, the colleague's text under the name; no text lost.
  await writeNote(max, merged.replace("Dienstag", "Mittwoch"));
  await writeNote(ada, merged.replace("Dienstag", "Donnerstag"));
  await sync(max, ada, max);
  assert.equal(await readNote(ada), merged.replace("Dienstag", "Mittwoch"));
  const copy = (await notesOf(ada)).find(name => name !== NOTE) ?? "";
  assert.match(copy, /^Termin-ee006b29 \(Ada, \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\)\.md$/);
  assert.equal(await readNote(ada, copy), merged.replace("Dienstag", "Donnerstag"));
  assert.deepEqual((await projectSyncStore(ada.config)).conflicts(project).map(row => [row.path, row.copyPath]), [[NOTE, copy]]);
  assert.equal(await readNote(max, copy), merged.replace("Dienstag", "Donnerstag"));
  const agreed = merged.replace("Dienstag", "Mittwoch");
  console.log("project items 1: a note reaches the colleague, different words merge, the same words keep a copy");

  // 2. The viewer's edit is kept beside the note and never reaches the firm.
  await sync(tim);
  assert.equal(await readNote(tim), agreed);
  await writeNote(tim, `${agreed}Tim war hier.\n`);
  await sync(tim, tim);
  assert.equal(await readNote(tim), agreed);
  const timsCopy = (await notesOf(tim)).find(name => name !== NOTE && name !== copy) ?? "";
  assert.equal(await readNote(tim, timsCopy), `${agreed}Tim war hier.\n`);
  assert.ok(itemSyncReport(tim.config, WS).skipped.some(item => item.path === timsCopy && item.detail === "This project is shared with you to view only."));
  assert.equal((await served(member, noteId()))?.values.body, agreed);
  assert.equal(await served(member, noteId(timsCopy)), undefined);
  assert.deepEqual(await outboxErrors(tim), []);
  console.log("project items 2: a viewer's edit stays beside the note");

  // 3. Notes off: each note is its owner's alone.
  await switched({ notes: false, reviews: true });
  const PRIVATE = "Idee-ee006b31.md", IDEA = "Plan-ee006b32.md", secret = "Nur für mich. ".repeat(1_500);
  await writeNote(max, secret, PRIVATE);
  await writeNote(max, "Max' Plan.\n", IDEA);
  await sync(max, laptop, ada);
  assert.equal(await readNote(laptop, PRIVATE), secret);
  assert.equal(await readNote(laptop, IDEA), "Max' Plan.\n");
  const kept = await served(member, noteId(PRIVATE));
  assert.deepEqual(kept?.sharing, { entries: [], follows: false });
  // The colleague keeps her file, marked as no longer shared, and never gets the private ones.
  assert.equal(await readNote(ada), agreed);
  assert.equal(await trashed(ada, NOTE), null);
  assert.ok(itemSyncReport(ada.config, WS).skipped.some(item => item.path === NOTE && item.detail === ITEM_NOT_SHARED));
  assert.equal(await readNote(ada, PRIVATE), null);
  for (const id of [noteId(), noteId(PRIVATE)]) assert.equal(await served(admin, id), undefined);
  assert.equal((await backOfficeStore(ada.config)).raw(settings.orgId, noteId(PRIVATE)), null);
  // The firm refuses her the file, and her computer acts on that refusal.
  assert.deepEqual(await download(admin, kept?.values.bodyFile), { status: 404, code: "not_found", message: "The attachment is unavailable." });
  const [privateFile] = BackOfficeFilesSchema.parse(kept?.values.bodyFile);
  const refused = await loadAttachedFile(ada.config, settings.orgId, privateFile).then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof ApiError, String(refused));
  assert.deepEqual({ status: refused.status, message: refused.message }, { status: 404, message: "The attachment is unavailable." });
  // A note she makes under the name of his private one: the firm refuses it as any stale create; she keeps it, told why.
  await writeNote(ada, "Adas Plan.\n", IDEA);
  await pass(ada);
  await round(ada);
  assert.deepEqual(await outboxErrors(ada), [STALE_CREATE]);
  await pass(ada);
  assert.equal(await readNote(ada, IDEA), "Adas Plan.\n");
  assert.ok(itemSyncReport(ada.config, WS).skipped.some(item => item.path === IDEA && item.detail === ITEM_NAME_TAKEN));
  assert.deepEqual(await outboxErrors(ada), []);
  assert.equal((await served(member, noteId(IDEA)))?.values.body, "Max' Plan.\n");
  // Edits meanwhile: hers stays on her computer, his goes to the firm.
  await writeNote(ada, `${agreed}Ada ergänzt.\n`);
  await writeNote(max, agreed.replace("# Termin", "# Termin (Max)"));
  await sync(ada, max, ada);
  assert.equal((await served(member, noteId()))?.values.body, agreed.replace("# Termin", "# Termin (Max)"));
  assert.equal(await readNote(ada), `${agreed}Ada ergänzt.\n`);
  // On again: it syncs and merges again; the private ones arrive; no text is lost.
  await switched({ notes: true, reviews: true });
  await sync(ada, max, ada);
  const both = `${agreed.replace("# Termin", "# Termin (Max)")}Ada ergänzt.\n`;
  for (const desk of [ada, max]) assert.equal(await readNote(desk), both);
  assert.equal(await readNote(ada, PRIVATE), secret);
  for (const text of ["Max' Plan.\n", "Adas Plan.\n"]) assert.ok((await textsOf(ada)).includes(text), text);
  assert.ok(!itemSyncReport(ada.config, WS).skipped.some(item => item.detail === ITEM_NOT_SHARED || item.detail === ITEM_NAME_TAKEN));
  console.log("project items 3: notes off are their owner's alone, on all their computers; on again they merge");

  // 4. A note longer than 16,000 characters travels as a file and arrives whole; shortened, it is text again.
  const LONG = "Sachverhalt-ee006b33.md", long = "Sachverhalt: ".repeat(2_000);
  await writeNote(max, long, LONG);
  await sync(max, ada);
  const stored = await served(member, noteId(LONG));
  assert.equal(stored?.values.body ?? null, null);
  assert.equal(BackOfficeFilesSchema.parse(stored?.values.bodyFile)[0].size, Buffer.byteLength(long));
  assert.equal(await readNote(ada, LONG), long);
  await writeNote(max, "Kurz.\n", LONG);
  await sync(max, ada);
  const shortened = await served(member, noteId(LONG));
  assert.deepEqual([shortened?.values.body, shortened?.values.bodyFile ?? null], ["Kurz.\n", null]);
  assert.equal(await readNote(ada, LONG), "Kurz.\n");
  console.log("project items 4: a long note travels as a file and arrives whole, shortened it is text");

  // 5. A Tabular Review: arrives, merges by parts; an earlier run arrives once; reviews off make them the owner's alone.
  const maxs = new ReviewStore(max.path), adas = new ReviewStore(ada.path);
  await maxs.create(review());
  await sync(max, ada, laptop);
  const reviewId = projectItemRecordId(project, "review", `${REVIEW}.json`);
  assert.equal((await adas.read(REVIEW)).name, "Prüfung");
  await maxs.update(REVIEW, current => { current.name = "Prüfung Max"; });
  await adas.update(REVIEW, current => { current.columns = [PARTIES]; });
  await sync(max, ada, ada, max);
  for (const store of [maxs, adas]) {
    const read = await store.read(REVIEW);
    assert.deepEqual([read.name, read.columns.map(column => column.key)], ["Prüfung Max", ["parties"]]);
  }
  assert.equal((await served(admin, reviewId))?.values.columnCount, 1);
  await maxs.update(REVIEW, current => { current.status = "complete"; current.runId = RUN; });
  await maxs.archive(await maxs.read(REVIEW));
  await sync(max, ada, laptop);
  const runKey = `history/${REVIEW}-${RUN}.json`, runId = projectItemRecordId(project, "run", runKey);
  const run = await served(admin, runId);
  assert.equal(run?.values.review, reviewId);
  assert.equal(JSON.parse(await readFile(reviewFile(ada, runKey), "utf8")).name, "Prüfung Max");
  await sync(ada, max, ada);
  assert.equal((await served(admin, runId))?.revision, run?.revision);
  const runs = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }))
    .records.filter(record => record.objectId === "reviewRuns" && record.values.project === project);
  assert.equal(runs.length, 1);
  await switched({ notes: true, reviews: false });
  await sync(max, laptop, ada);
  const owned = await served(member, reviewId);
  assert.deepEqual([owned?.sharing, (await served(member, runId))?.sharing], [{ entries: [], follows: false }, { entries: [], follows: false }]);
  for (const id of [reviewId, runId]) assert.equal(await served(admin, id), undefined);
  assert.deepEqual(await download(admin, owned?.values.reviewFile), { status: 404, code: "not_found", message: "The attachment is unavailable." });
  assert.equal(JSON.parse(gunzipSync(await loadAttachedFile(laptop.config, settings.orgId, BackOfficeFilesSchema.parse(owned?.values.reviewFile)[0])).toString("utf8")).name, "Prüfung Max");
  assert.equal((await new ReviewStore(laptop.path).read(REVIEW)).name, "Prüfung Max");
  assert.ok(itemSyncReport(ada.config, WS).skipped.some(item => item.path === `${REVIEW_SYNC_PREFIX}/${REVIEW}.json` && item.detail === ITEM_NOT_SHARED));
  assert.equal((await adas.read(REVIEW)).name, "Prüfung Max");
  await switched({ notes: true, reviews: true });
  console.log("project items 5: a Tabular Review merges by parts, its earlier run arrives once, reviews off are their owner's alone");

  // 6. A note deleted on one computer goes to the sync trash on the other; one edited there meanwhile comes back.
  const OLD = "Alt-aaaaaaaa.md", KEPT = "Neu-bbbbbbbb.md";
  await writeNote(max, "Weg damit.\n", OLD);
  await writeNote(max, "Bleibt.\n", KEPT);
  await sync(max, ada);
  assert.equal(await readNote(ada, OLD), "Weg damit.\n");
  await rm(notePath(max, OLD));
  await rm(notePath(max, KEPT));
  await writeNote(ada, "Bleibt. Ada hat es geändert.\n", KEPT);
  await sync(max, ada, ada, max);
  const gone = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }))
    .records.find(record => record.id === noteId(OLD));
  assert.notEqual(gone?.archivedAt ?? null, null);
  assert.equal(await readNote(ada, OLD), null);
  assert.equal(await trashed(ada, OLD), "Weg damit.\n");
  const back = await served(member, noteId(KEPT));
  assert.deepEqual([back?.archivedAt, back?.values.body], [null, "Bleibt. Ada hat es geändert.\n"]);
  for (const desk of [max, ada]) assert.equal(await readNote(desk, KEPT), "Bleibt. Ada hat es geändert.\n");
  console.log("project items 6: a deleted note goes to the sync trash, one edited meanwhile comes back");

  // 8. A refusal the computer could not foresee: the colleague is made a viewer while her edit waits to go.
  const firmText = "Bleibt. Ada hat es geändert.\n";
  await writeNote(ada, `${firmText}Noch einmal Ada.\n`, KEPT);
  await pass(ada);
  await firm(member, "PATCH", `/api/projects/${project}`, { members: [{ userId: admin, role: "viewer" }, { userId: third, role: "viewer" }] });
  await round(ada);
  assert.deepEqual(await outboxErrors(ada), ["This project is shared with you to view only."]);
  await pass(ada);
  await sync(ada);
  assert.deepEqual(await outboxErrors(ada), []);
  assert.equal((await served(member, noteId(KEPT)))?.values.body, firmText);
  assert.equal(await readNote(ada, KEPT), firmText);
  assert.ok((await textsOf(ada)).includes(`${firmText}Noch einmal Ada.\n`), "her edit is kept beside");
  console.log("project items 8: an edit the firm refuses as view only is kept beside the note");
}

async function rows() {
  const { member } = settings;
  const project = settings.project ?? "", items = settings.rows;
  assert.ok(project && items);
  const max = await computer(member, "Max", project);
  // The same files as the firm's rows, and no base.
  await writeNote(max, items.note, "Brief-1a2b3c4d.md");
  await writeNote(max, items.long, "Lang-1a2b3c4d.md");
  await mkdir(join(max.path, ".opencode", "legalwork", "reviews"), { recursive: true });
  await writeFile(reviewFile(max, `${items.reviewId}.json`), items.review);
  // The firm moves its rows a batch a request: meanwhile it answers 409, and the computer says so and tries again.
  const answers: (string | null)[] = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    await round(max);
    answers.push(await syncError(max));
    if (answers.at(-1) === null) break;
  }
  assert.ok(answers.length > 1, "the firm answered at once");
  assert.deepEqual(answers.slice(0, -1).filter(answer => answer !== STILL_MOVING), []);
  assert.equal(answers.at(-1), null);
  const ids = { note: projectItemRecordId(project, "note", "Brief-1a2b3c4d.md"), long: projectItemRecordId(project, "note", "Lang-1a2b3c4d.md"),
    review: projectItemRecordId(project, "review", `${items.reviewId}.json`), tombstone: projectItemRecordId(project, "note", items.tombstone) };
  const moved = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, await served(member, id)] as const)));
  assert.equal(moved.note?.values.body, items.note);
  assert.equal(moved.long?.values.body ?? null, null);
  assert.notEqual(moved.tombstone?.archivedAt ?? null, null);
  assert.equal(moved.review?.revision, 1);
  // The computer's passes: one copy of each, no conflict copy, nothing written where the text is the same.
  await pass(max);
  await round(max);
  await pass(max);
  await round(max);
  await pass(max);
  assert.deepEqual(await notesOf(max), ["Brief-1a2b3c4d.md", "Lang-1a2b3c4d.md"]);
  assert.equal(await readNote(max, "Brief-1a2b3c4d.md"), items.note);
  assert.equal(await readNote(max, "Lang-1a2b3c4d.md"), items.long);
  assert.deepEqual((await readdir(join(max.path, ".opencode", "legalwork", "reviews"))).filter(name => name.endsWith(".json")), [`${items.reviewId}.json`]);
  assert.deepEqual((await projectSyncStore(max.config)).conflicts(project), []);
  const after = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, (await served(member, id))?.revision] as const)));
  assert.deepEqual([after.note, after.long, after.review, after.tombstone], [1, 1, 1, 1]);
  assert.equal(itemSyncReport(max.config, WS).pending, 0);
  // Another computer that still has the note the firm deleted, unchanged since the old sync's base: the file goes to the sync
  // trash and the record stays archived.
  const laptop = await computer(member, "Max-Laptop", project), old = "Alter Text.\n";
  await writeNote(laptop, old, items.tombstone);
  const base = (await projectSyncStore(laptop.config)).fileBase(project), key = items.tombstone.toLowerCase();
  base.put(key, { path: items.tombstone, sha256: createHash("sha256").update(old).digest("hex"), size: Buffer.byteLength(old), mtimeMs: (await stat(notePath(laptop, items.tombstone))).mtimeMs });
  base.putText?.(key, old);
  await sync(laptop, laptop);
  assert.notEqual((await served(member, ids.tombstone))?.archivedAt ?? null, null);
  assert.equal(await readNote(laptop, items.tombstone), null);
  assert.equal(await trashed(laptop, items.tombstone), old);
  // One more that has it and no base: without a base its file is a new edit, and an edit beats the archive.
  const tablet = await computer(member, "Max-Tablet", project);
  await writeNote(tablet, items.note, "Brief-1a2b3c4d.md");
  await writeNote(tablet, old, items.tombstone);
  await sync(tablet, tablet);
  const tombstone = await served(member, ids.tombstone);
  assert.deepEqual([tombstone?.archivedAt, tombstone?.values.body], [null, old]);
  assert.deepEqual(await notesOf(tablet), ["Alt-1a2b3c4d.md", "Brief-1a2b3c4d.md", "Lang-1a2b3c4d.md"]);
  assert.equal((await served(member, ids.note))?.revision, 1);
  console.log("project items 7: rows move while the computer waits on the 409; the same files stay one copy each, unwritten");
}

type ProjectRemoteFolder = Awaited<ReturnType<CloudReference>>;
/** A folder of the firm's own SharePoint connection as a computer resolves it: portable, so shared with the project by default. */
const remoteFolder = (name: string): ProjectRemoteFolder =>
  ({ id: randomUUID(), connectionId: "team:sharepoint", connectionName: "SharePoint", connectionFingerprint: "a".repeat(64), folder: { path: `Akten/${name}`, name } });
const workspaceOf = (desk: Desk) => desk.config.workspaces.find(entry => entry.id === WS) ?? desk.config.workspaces[0];
const foldersOf = async (desk: Desk) => (await readProjectDetails(desk.path)).folders ?? [];
const namesOf = async (desk: Desk) => (await foldersOf(desk)).map(folder => folder.name);
const connect = (desk: Desk, remote: ProjectRemoteFolder) => addConnection(desk.config, workspaceOf(desk), { kind: "cloud", connectionId: "team:sharepoint", path: remote.folder.path }, async () => remote);

async function connections() {
  const { admin, member, third } = settings;
  // As in part "live": the member's project, the admin edits it, the third views it.
  const project = randomUUID();
  assert.equal((await call(member, "POST", "/api/projects", { id: project, name: "Akte", scope, access: "members", layout: 2,
    members: [{ userId: admin, role: "editor" }, { userId: third, role: "viewer" }] })).status, 201);
  const { model } = BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
  const now = new Date().toISOString();
  assert.deepEqual(BackOfficeSnapshotSchema.parse(await firm(member, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [{
    id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data: { id: project, objectId: "projects", values: { name: "Akte" }, revision: 0,
      schemaRevision: model.revision, access: "members", members: [], sharing: { entries: [], follows: false }, ownerId: member, createdAt: now, updatedAt: now, archivedAt: null } }] })).conflicts, []);
  const max = await computer(member, "Max", project), laptop = await computer(member, "Max-Laptop", project);
  const ada = await computer(admin, "Ada", project), tim = await computer(third, "Tim", project);
  // Max's computers have the project as its owner.
  for (const desk of [max, laptop]) (await backOfficeStore(desk.config)).db.run("UPDATE project_links SET role = 'owner', origin = 'local'");
  const recordId = (remote: { id: string }) => projectItemRecordId(project, "folder", remote.id);
  const allRecords = async (user: string) => BackOfficeSnapshotSchema.parse(await firm(user, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }))
    .records.filter(record => record.objectId === "folderConnections" && record.values.project === project);

  // 1. Shared: a colleague's computer gets it at its place; where each computer has a folder stays there.
  const papers = join(root, "Max", "Unterlagen"), adas = join(root, "Ada", "Eigene");
  await mkdir(papers);
  await mkdir(adas);
  await updateProjectFolders(ada.path, () => [{ id: randomUUID(), kind: "local", name: "Eigene", path: adas, shared: false }]);
  const acme = remoteFolder("Acme"), beta = remoteFolder("Beta");
  await addConnection(max.config, workspaceOf(max), { kind: "local", path: papers });
  await connect(max, acme);
  await connect(max, beta);
  await sync(max, ada, tim, laptop);
  assert.deepEqual((await served(admin, recordId(acme)))?.values, { name: "Acme", project, kind: "Cloud storage", position: 1,
    remote: JSON.stringify(acme), shared: true, connectionId: acme.id });
  assert.equal((await served(admin, recordId(beta)))?.values.position, 2);
  for (const desk of [ada, tim, laptop]) assert.deepEqual((await foldersOf(desk)).filter(folder => folder.kind === "cloud"),
    [{ id: acme.id, kind: "cloud", name: "Acme", remote: acme, shared: true }, { id: beta.id, kind: "cloud", name: "Beta", remote: beta, shared: true }]);
  assert.deepEqual(await namesOf(ada), ["Eigene", "Acme", "Beta"]);
  // Ada has Acme in a folder of hers; Max makes Beta the main one: Ada keeps her own folder first and her path.
  const adasAcme = join(root, "Ada", "Acme");
  await updateProjectFolders(ada.path, folders => folders.map(folder => folder.id === acme.id ? { ...folder, path: adasAcme } : folder));
  await makeMain(max.config, workspaceOf(max), beta.id);
  await sync(max, ada, max);
  assert.deepEqual(await namesOf(max), ["Beta", "Unterlagen", "Acme"]);
  assert.deepEqual(await namesOf(ada), ["Eigene", "Beta", "Acme"]);
  assert.equal((await foldersOf(ada)).find(folder => folder.id === acme.id)?.path, adasAcme);
  assert.equal((await foldersOf(max)).find(folder => folder.id === acme.id)?.path, undefined);
  const firmSide = JSON.stringify(await allRecords(member));
  for (const path of [papers, adas, adasAcme, root]) assert.ok(!firmSide.includes(path), path);
  assert.equal((await allRecords(member)).length, 2);
  console.log("connections 1: a shared one reaches the colleague at its place; paths and this computer's own folders stay on the computer");

  // 2. Not shared: the owner's other computer gets it, the colleague does not; the firm's record is his alone.
  const privat = remoteFolder("Privat");
  await connect(max, privat);
  await setConnectionShared(max.config, workspaceOf(max), privat.id, false);
  await sync(max, laptop, ada);
  const own = await served(member, recordId(privat));
  assert.deepEqual([own?.values.shared, own?.sharing, own?.ownerId], [false, { entries: [], follows: false }, member]);
  assert.equal(await served(admin, recordId(privat)), undefined);
  assert.equal(await served(third, recordId(privat)), undefined);
  assert.deepEqual((await foldersOf(laptop)).find(folder => folder.id === privat.id), { id: privat.id, kind: "cloud", name: "Privat", remote: privat, shared: false });
  assert.ok(!(await foldersOf(ada)).some(folder => folder.id === privat.id));
  console.log("connections 2: one not shared reaches the owner's other computer only");

  // 3. Stops sharing: it leaves the colleague's computer after her next complete round and pass; the owner keeps it.
  await setConnectionShared(max.config, workspaceOf(max), acme.id, false);
  await sync(max);
  assert.equal(await served(admin, recordId(acme)), undefined);
  await round(ada);
  await pass(ada);
  assert.deepEqual(await namesOf(ada), ["Eigene", "Beta"]);
  await sync(laptop);
  for (const desk of [max, laptop]) assert.deepEqual((await foldersOf(desk)).find(folder => folder.id === acme.id)?.shared, false);
  console.log("connections 3: stopped sharing, it leaves the colleague after one complete round and pass, and stays the owner's");

  // 4. Removed: its record is archived, and it leaves every computer.
  await removeConnection(max.config, workspaceOf(max), beta.id);
  await sync(max, laptop, ada, tim);
  const removed = (await allRecords(member)).find(record => record.id === recordId(beta));
  assert.notEqual(removed?.archivedAt ?? null, null);
  for (const desk of [max, laptop, ada, tim]) assert.ok(!(await foldersOf(desk)).some(folder => folder.id === beta.id), desk.path);
  console.log("connections 4: a removed one is archived and leaves every computer");

  // 5. A Legal storage folder the writer may not open: refused with the firm's text; it stays on her computer, not shared; nothing goes again.
  const closed = (await firm(member, "POST", "/api/dms/folders", { name: "Nur Max", parentId: null }));
  const folderId = z.object({ folder: z.object({ id: z.string() }) }).parse(closed).folder.id;
  const hidden = { id: randomUUID(), kind: "legal-storage" as const, name: "Nur Max", folderId, shared: true };
  await updateProjectFolders(ada.path, folders => [...folders, hidden]);
  await noteConnectionChanges(ada.config, project, [hidden.id]);
  await pass(ada);
  await round(ada);
  assert.deepEqual(await outboxErrors(ada), ["Choose a Legal storage folder you can open."]);
  await pass(ada);
  assert.deepEqual((await foldersOf(ada)).find(folder => folder.id === hidden.id), { ...hidden, shared: false });
  assert.deepEqual(await outboxErrors(ada), []);
  await sync(ada);
  assert.deepEqual(await outboxErrors(ada), []);
  assert.equal(await served(member, recordId(hidden)), undefined);
  assert.equal((await backOfficeStore(ada.config)).raw(settings.orgId, recordId(hidden)), null);
  assert.deepEqual((await foldersOf(ada)).find(folder => folder.id === hidden.id), { ...hidden, shared: false });
  console.log("connections 5: a Legal storage folder the writer may not open is refused and stays hers, not shared, sent once");

  // 6. The viewer changes a shared one (as only an edit of project.json can): refused, his computer ends with the firm's.
  const gamma = remoteFolder("Gamma");
  await connect(max, gamma);
  await sync(max, tim);
  const before = await served(member, recordId(gamma));
  await updateProjectFolders(tim.path, folders => folders.map(folder => folder.id === gamma.id ? { ...folder, name: "Gamma (Tim)" } : folder));
  await noteConnectionChanges(tim.config, project, [gamma.id]);
  await sync(tim, tim);
  assert.deepEqual(await outboxErrors(tim), []);
  assert.equal((await served(member, recordId(gamma)))?.revision, before?.revision);
  assert.deepEqual((await foldersOf(tim)).find(folder => folder.id === gamma.id), { id: gamma.id, kind: "cloud", name: "Gamma", remote: gamma, shared: true });
  // The firm refuses it when the colleague became a viewer while her change waited: as the old route's 403, she keeps hers as her own.
  await sync(ada);
  await updateProjectFolders(ada.path, folders => folders.map(folder => folder.id === gamma.id ? { ...folder, name: "Gamma (Ada)" } : folder));
  await noteConnectionChanges(ada.config, project, [gamma.id]);
  await pass(ada);
  await firm(member, "PATCH", `/api/projects/${project}`, { members: [{ userId: admin, role: "viewer" }, { userId: third, role: "viewer" }] });
  await round(ada);
  assert.deepEqual(await outboxErrors(ada), ["This project is shared with you to view only."]);
  await pass(ada);
  await sync(ada);
  assert.deepEqual(await outboxErrors(ada), []);
  assert.equal((await served(member, recordId(gamma)))?.revision, before?.revision);
  assert.deepEqual((await foldersOf(ada)).find(folder => folder.id === gamma.id), { id: gamma.id, kind: "cloud", name: "Gamma (Ada)", remote: gamma, shared: false });
  assert.deepEqual((await readProjectDetails(ada.path)).removedSharedFolders, [gamma.id]);
  console.log("connections 6: a viewer's change is refused: his computer has the firm's connection; one the firm refuses stays the colleague's own");

  // 7. A computer with an old-style connection change not sent yet: it goes up as a record, once.
  const old = await computer(member, "Max-Alt", project);
  const oldDb = (await backOfficeStore(old.config)).db;
  oldDb.run("UPDATE project_links SET role = 'owner', origin = 'local'");
  await updateProjectFolders(old.path, () => [{ id: privat.id, kind: "cloud", name: "Privat (alt)", remote: privat, shared: false }]);
  oldDb.run("INSERT INTO project_outbox (project_id, op_json, created_at) VALUES (?, ?, 0)", [project, JSON.stringify({ kind: "connection", id: privat.id })]);
  const unsent = (await served(member, recordId(privat)))?.revision ?? 0;
  await sync(old);
  assert.equal(oldDb.get("SELECT COUNT(*) AS count FROM project_outbox")?.count, 0);
  const sent = await served(member, recordId(privat));
  assert.deepEqual([sent?.values.name, sent?.revision], ["Privat (alt)", unsent + 1]);
  await sync(old, laptop);
  assert.equal((await served(member, recordId(privat)))?.revision, unsent + 1);
  assert.equal((await foldersOf(laptop)).find(folder => folder.id === privat.id)?.name, "Privat (alt)");
  console.log("connections 7: an old connection change goes up as a record, once");

  // 8. An old desktop's view: the old folder route answers the shared connections, in its shape.
  const shared = (await allRecords(member)).filter(record => !record.archivedAt && record.values.shared === true);
  assert.deepEqual(shared.map(record => record.values.connectionId), [gamma.id]);
  for (const user of [member, admin, third])
    assert.deepEqual(await firm(user, "GET", `/api/projects/${project}/folders`), { folders: [{ id: gamma.id, position: 3, kind: "cloud", name: "Gamma", folderId: null,
      remote: gamma, addedByUserId: member, updatedAt: shared[0].updatedAt }] });
  console.log("connections 8: the old folder route answers the shared connections in the old shape");
}

try {
  if (settings.part === "live") await live();
  else if (settings.part === "connections") await connections();
  else await rows();
} finally {
  for (const config of configs) {
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    await closeBackOfficeStoreForTests(config);
  }
  await rm(root, { recursive: true, force: true });
}
