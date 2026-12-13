import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { SavedReview } from "@legalwork/types/reviews";

import { backOfficeAccess } from "./back-office/access.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { BackOfficeFilesSchema, BackOfficeModelSchema, BackOfficeRecordSchema, projectItemRecordId, withBackOfficeSharing, type BackOfficeSharing } from "./back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./back-office/store.js";
import { cancelScheduledBackOfficeSync } from "./back-office/sync.js";
import { scheduleOrgPolicySync } from "./org-policy.js";
import { ITEM_NAME_TAKEN, ITEM_NOT_SHARED, itemSyncReport, syncProjectItemRecords } from "./project-item-records.js";
import { ensureProjectId, updateProjectFolders } from "./project-store.js";
import { PROJECT_SYNC_SCHEMA, projectSyncStore } from "./project-sync-store.js";
import { ReviewStore } from "./reviews/storage.js";
import { startServer } from "./server.js";
import { fakeFirm, FIRM_ORG, FIRM_URL, type Computer } from "./task-records.test-support.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const ANNA = "user_anna", BEN = "user_ben", CARL = "user_carl";
const WS = "akte";
const NOTE = "Termin-ee006b29.md";
type Scope = { notes: boolean; reviews: boolean };
type Desk = Computer & { path: string };

/**
 * A firm with Anna's project `Akte`, its notes and reviews shared unless said
 * otherwise, and computers that have it as a layout 2 project. `sync` is a
 * record round, a pass, a round to send, and a pass to settle.
 */
async function itemsFirm(sharing?: BackOfficeSharing) {
  const made = await fakeFirm();
  cleanups.push(made.close);
  const project = randomUUID();
  // Named as the computers' folder: a name of its own would rename the project there, and the project round that follows
  // would write its `project_links` row in the middle of a pass.
  made.firm.write(project, "projects", { name: "Akte" }, { ownerId: ANNA, ...(sharing ? withBackOfficeSharing({ access: "org", members: [] }, sharing) : {}) });
  made.firm.shareProject(project, { notes: true, reviews: true });
  let clock = Date.now() + 60_000;
  const running = new Set<string>();
  /** A link's settings as the project sync writes them: anything that rewrites the row keeps the switches. */
  const settings = (scope: Scope) => JSON.stringify({ access: "members", memberIds: [], scope: { calendar: true, documents: false, tasks: true, recordings: false, metadata: true, ...scope } });
  const link = (db: Database, scope: Scope) => {
    for (const statement of PROJECT_SYNC_SCHEMA) db.exec(statement);
    db.run("INSERT OR REPLACE INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'member', ?, 1, 'active', 0, 0)",
      [WS, project, FIRM_ORG, settings(scope)]);
  };
  const computer = async (userId: string, name = userId, options: { signedIn?: boolean } = {}): Promise<Desk> => {
    const desk = await made.computer(userId, name, { ...options, before: (db) => link(db, { notes: true, reviews: true }) });
    const path = join(desk.root, "Akte");
    await mkdir(path);
    await ensureProjectId(path, project);
    await updateProjectFolders(path, () => []);
    desk.config.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
    return { ...desk, path };
  };
  // The project's switches each computer knows. The project sync running in the background writes the row
  // from what the firm says, and this fake firm has no project sync: before a pass the row is as set here.
  const known = new Map<string, Scope>();
  const linked = async (desk: Desk) => (await backOfficeStore(desk.config)).db.run("UPDATE project_links SET settings_json = ? WHERE project_id = ?",
    [settings(known.get(desk.root) ?? { notes: true, reviews: true }), project]);
  const pass = async (desk: Desk, complete = true) => {
    await linked(desk);
    await syncProjectItemRecords(desk.config, { complete, now: () => clock, runningHere: (_path, id) => running.has(id) });
    cancelScheduledBackOfficeSync(desk.config);
  };
  const round = async (desk: Desk) => {
    await made.sync(desk);
    cancelScheduledBackOfficeSync(desk.config);
  };
  const sync = async (...desks: Desk[]) => {
    for (const desk of desks) {
      await round(desk);
      await pass(desk);
      await round(desk);
      await pass(desk);
    }
  };
  /** The project's switches on one computer (its `project_links` row) and, with `firm`, at the firm. */
  const switches = async (desks: Desk[], scope: Scope, firm = true) => {
    for (const desk of desks) known.set(desk.root, scope);
    if (firm) made.firm.shareProject(project, scope);
  };
  const tick = (ms: number) => { clock += ms; };
  return { ...made, project, computer, pass, round, sync, switches, tick, running, now: () => clock };
}

const notePath = (desk: Desk, name = NOTE) => join(desk.path, "Notes", name);
async function writeNote(desk: Desk, text: string, name = NOTE) {
  await mkdir(join(desk.path, "Notes"), { recursive: true });
  await writeFile(notePath(desk, name), text);
}
const readNote = (desk: Desk, name = NOTE) => readFile(notePath(desk, name), "utf8").catch(() => null);
const copyOf = async (desk: Desk, name = NOTE) => (await notesOf(desk)).find((other) => other !== name) ?? "";
const notesOf = async (desk: Desk) => (await readdir(join(desk.path, "Notes"))).filter((name) => !name.startsWith(".")).sort();
const noteId = (project: string, name = NOTE) => projectItemRecordId(project, "note", name);
async function trashed(desk: Desk, name: string): Promise<string | null> {
  const trash = join(desk.path, ".legalwork", "sync-trash");
  for (const round of await readdir(trash).catch(() => [])) {
    const text = await readFile(join(trash, round, name), "utf8").catch(() => null);
    if (text !== null) return text;
  }
  return null;
}

const REVIEW = "5c0ffee0-1111-4222-8333-944445555777";
const review = (values: Partial<SavedReview> = {}): SavedReview => ({
  id: REVIEW, name: "Prüfung", sessionId: "ses_anna", revision: 0, createdAt: 1, updatedAt: 1,
  settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } }, columns: [], documents: [], cells: [], status: "draft", runId: null, error: null, ...values,
});
const PARTIES = { key: "parties", label: "Parties", question: "Who are the parties?", kind: "text" as const, options: [], hint: "" };

describe("project items: notes", () => {
  test("different words edited on two computers merge; the same words edited differently keep a copy and say so on Home", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await writeNote(anna, "# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n");
    await sync(anna, ben);
    expect(firm.records.get(noteId(project))?.values).toMatchObject({ name: "Termin", body: "# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n", project, itemKey: NOTE });
    expect(await readNote(ben)).toBe("# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n");

    await writeNote(anna, "# Termin\n\nDer Mandant kommt am Dienstag um zehn Uhr.\n");
    await writeNote(ben, "# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n\nVollmacht mitbringen.\n");
    await sync(anna, ben, ben, anna);
    const merged = "# Termin\n\nDer Mandant kommt am Dienstag um zehn Uhr.\n\nVollmacht mitbringen.\n";
    expect(await readNote(anna)).toBe(merged);
    expect(await readNote(ben)).toBe(merged);
    expect(firm.records.get(noteId(project))?.values.body).toBe(merged);
    expect(await notesOf(ben)).toEqual([NOTE]);

    await writeNote(anna, merged.replace("Dienstag", "Mittwoch"));
    await writeNote(ben, merged.replace("Dienstag", "Donnerstag"));
    await sync(anna, ben, anna);
    expect(await readNote(ben)).toBe(merged.replace("Dienstag", "Mittwoch"));
    const copy = await copyOf(ben);
    expect(copy).toMatch(/^Termin-ee006b29 \(user_ben, \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\)\.md$/);
    expect(await readNote(ben, copy)).toBe(merged.replace("Dienstag", "Donnerstag"));
    expect((await projectSyncStore(ben.config)).conflicts(project).map((row) => [row.path, row.copyPath])).toEqual([[NOTE, copy]]);
    // The copy is a note like any other: it reaches Anna.
    expect(await readNote(anna, copy)).toBe(merged.replace("Dienstag", "Donnerstag"));
  });

  test("a viewer's edit is kept beside the note and not sent", async () => {
    const { firm, project, computer, sync } = await itemsFirm({ entries: [{ kind: "user", id: BEN, role: "view" }], follows: false });
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await writeNote(anna, "Akte angelegt.\n");
    await sync(anna, ben);
    expect(await readNote(ben)).toBe("Akte angelegt.\n");
    await writeNote(ben, "Akte angelegt. Ben war hier.\n");
    await sync(ben, ben);
    expect(await readNote(ben)).toBe("Akte angelegt.\n");
    const copy = await copyOf(ben);
    expect(await readNote(ben, copy)).toBe("Akte angelegt. Ben war hier.\n");
    expect((await projectSyncStore(ben.config)).conflicts(project).map((row) => row.copyPath)).toEqual([copy]);
    expect(firm.records.get(noteId(project))?.values.body).toBe("Akte angelegt.\n");
    expect([...firm.records.values()].filter((record) => record.objectId === "notes")).toHaveLength(1);
    expect(itemSyncReport(ben.config, WS).skipped).toContainEqual({ path: copy, reason: "failed", detail: "This project is shared with you to view only." });
  });

  test("notes switched off: the owner's alone, also on her second computer; a colleague's file stays, no longer shared; switched on again, it merges", async () => {
    const { firm, project, computer, pass, round, sync, switches } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), laptop = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await writeNote(anna, "Eins.\nZwei.\n");
    await sync(anna, ben, laptop);
    expect(await readNote(ben)).toBe("Eins.\nZwei.\n");

    await switches([anna, laptop], { notes: false, reviews: true });
    const PRIVATE = "Idee-ee006b31.md", long = "Nur für mich. ".repeat(1_500);
    await writeNote(anna, long, PRIVATE);
    await sync(anna, laptop);
    // Gone from Ben's directory, before a whole read says why: the file is not touched.
    await round(ben);
    expect((await backOfficeStore(ben.config)).raw(FIRM_ORG, noteId(project))).toBeNull();
    await pass(ben, false);
    expect(await readNote(ben)).toBe("Eins.\nZwei.\n");
    expect(await trashed(ben, NOTE)).toBeNull();
    await sync(ben);
    const secret = firm.records.get(noteId(project, PRIVATE));
    expect(secret?.sharing).toEqual({ entries: [], follows: false });
    expect(await readNote(laptop, PRIVATE)).toBe(long);
    // Never on Ben's computer, as a record or a file; the firm refuses him its file.
    expect(await readNote(ben, PRIVATE)).toBeNull();
    expect((await backOfficeStore(ben.config)).raw(FIRM_ORG, noteId(project, PRIVATE))).toBeNull();
    const [file] = BackOfficeFilesSchema.parse(secret?.values.bodyFile);
    const refused = await fetch(`${FIRM_URL}/api/back-office/files`, { method: "POST", headers: { authorization: `Bearer token-${BEN}` }, body: JSON.stringify({ action: "download", id: file.id, recordId: file.recordId }) });
    expect(refused.status).toBe(404);
    // Ben's copy of the shared note stays, marked, and is no longer compared.
    expect(await readNote(ben)).toBe("Eins.\nZwei.\n");
    expect(itemSyncReport(ben.config, WS).skipped).toContainEqual({ path: NOTE, reason: "failed", detail: ITEM_NOT_SHARED });
    await writeNote(ben, "Eins.\nZwei.\nDrei von Ben.\n");
    await writeNote(anna, "Eins von Anna.\nZwei.\n");
    await sync(ben, anna, ben);
    expect(firm.records.get(noteId(project))?.values.body).toBe("Eins von Anna.\nZwei.\n");
    expect(await readNote(ben)).toBe("Eins.\nZwei.\nDrei von Ben.\n");

    await switches([anna, laptop], { notes: true, reviews: true });
    await sync(ben, anna);
    expect(await readNote(ben)).toBe("Eins von Anna.\nZwei.\nDrei von Ben.\n");
    expect(await readNote(anna)).toBe("Eins von Anna.\nZwei.\nDrei von Ben.\n");
    expect(await readNote(ben, PRIVATE)).toBe(long);
    expect(itemSyncReport(ben.config, WS).skipped).toEqual([]);
  });

  test("archived on one computer, the file goes to the sync trash on the others; one edited there meanwhile comes back", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await writeNote(anna, "Weg damit.\n", "Alt-aaaaaaaa.md");
    await writeNote(anna, "Bleibt.\n", "Neu-bbbbbbbb.md");
    await sync(anna, ben);
    await rm(notePath(anna, "Alt-aaaaaaaa.md"));
    await rm(notePath(anna, "Neu-bbbbbbbb.md"));
    await writeNote(ben, "Bleibt. Ben hat es geändert.\n", "Neu-bbbbbbbb.md");
    await sync(anna, ben, ben, anna);
    expect(firm.records.get(noteId(project, "Alt-aaaaaaaa.md"))?.archivedAt).not.toBeNull();
    expect(await readNote(ben, "Alt-aaaaaaaa.md")).toBeNull();
    expect(await trashed(ben, "Alt-aaaaaaaa.md")).toBe("Weg damit.\n");
    // The edit beats the archive: the note is back, on both computers.
    expect(firm.records.get(noteId(project, "Neu-bbbbbbbb.md"))).toMatchObject({ archivedAt: null, values: { body: "Bleibt. Ben hat es geändert.\n" } });
    expect(await readNote(ben, "Neu-bbbbbbbb.md")).toBe("Bleibt. Ben hat es geändert.\n");
    expect(await readNote(anna, "Neu-bbbbbbbb.md")).toBe("Bleibt. Ben hat es geändert.\n");
  });

  test("a long note is a file and arrives whole; shrunk, it is text again; an unchanged file is not fetched again; above 10 MiB it does not sync", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    const long = "Sachverhalt: ".repeat(2_000);
    await writeNote(anna, long);
    await sync(anna, ben);
    const record = firm.records.get(noteId(project));
    expect(record?.values.body ?? null).toBeNull();
    expect(BackOfficeFilesSchema.parse(record?.values.bodyFile)).toMatchObject([{ fieldId: "bodyFile", name: NOTE, contentType: "text/markdown", size: Buffer.byteLength(long) }]);
    expect(await readNote(ben)).toBe(long);
    const reads = firm.fileReads.length;
    await sync(ben, anna, ben);
    expect(firm.fileReads.length).toBe(reads);

    await writeNote(anna, "Kurz.\n");
    await sync(anna, ben);
    expect(firm.records.get(noteId(project))?.values).toMatchObject({ body: "Kurz.\n" });
    expect(firm.records.get(noteId(project))?.values.bodyFile ?? null).toBeNull();
    expect(await readNote(ben)).toBe("Kurz.\n");

    await writeNote(anna, "x".repeat(10 * 1024 * 1024 + 1), "Riesig-cccccccc.md");
    await sync(anna);
    expect(firm.records.has(noteId(project, "Riesig-cccccccc.md"))).toBe(false);
    expect(itemSyncReport(anna.config, WS).skipped).toContainEqual({ path: "Riesig-cccccccc.md", reason: "too_large" });
  });

  test("a note is one record whatever its name's normalization or case on a disk, and never a second file beside it", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    const decomposed = "Gäste-aaaaaaaa.md", composed = "Gäste-aaaaaaaa.md";
    await writeNote(anna, "Gästeliste.\n", decomposed);
    await writeNote(anna, "Brief.\n", "Brief-bbbbbbbb.md");
    await writeNote(ben, "Brief.\n", "BRIEF-bbbbbbbb.md");
    await sync(anna, ben);
    expect(firm.records.get(noteId(project, composed))?.values.itemKey).toBe(composed);
    expect([...firm.records.values()].filter((record) => record.objectId === "notes")).toHaveLength(2);
    expect(await notesOf(ben)).toEqual(["BRIEF-bbbbbbbb.md", composed].sort());
    await writeNote(ben, "Gästeliste mit Ben.\n", composed);
    await writeNote(ben, "Brief von Ben.\n", "BRIEF-bbbbbbbb.md");
    await sync(ben, anna);
    expect((await notesOf(anna)).map((name) => name.normalize("NFC").toLowerCase())).toEqual(["brief-bbbbbbbb.md", composed.toLowerCase()]);
    expect(await readNote(anna, decomposed)).toBe("Gästeliste mit Ben.\n");
    expect(await readNote(anna, "Brief-bbbbbbbb.md")).toBe("Brief von Ben.\n");
  });

  test("a change refused because the record moved on is merged three ways, also after a suspend or a dropped queue: no edit is lost", async () => {
    const { firm, project, computer, pass, round, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben"), carl = await computer(CARL, "Carl");
    const text = (...lines: string[]) => `${lines.join("\n\n")}\n`;
    await writeNote(anna, text("Eins.", "Zwei.", "Drei.", "Vier.", "Fünf."));
    await sync(anna, ben, carl);

    // Ben's change is refused: Carl's went first. The firm's body stays, Ben's edit stays on his disk and goes with the next pass.
    await writeNote(ben, text("Eins.", "Zwei.", "Drei von Ben.", "Vier.", "Fünf."));
    await pass(ben);
    await writeNote(carl, text("Eins.", "Zwei.", "Drei.", "Vier von Carl.", "Fünf."));
    await sync(carl);
    await round(ben);
    expect(firm.records.get(noteId(project))?.values.body).toBe(text("Eins.", "Zwei.", "Drei.", "Vier von Carl.", "Fünf."));
    expect(await readNote(ben)).toBe(text("Eins.", "Zwei.", "Drei von Ben.", "Vier.", "Fünf."));
    await sync(ben);
    expect(firm.records.get(noteId(project))?.values.body).toBe(text("Eins.", "Zwei.", "Drei von Ben.", "Vier von Carl.", "Fünf."));
    await sync(anna, carl);

    // Anna's change waits in the queue when sync stops being available: the queue is cut, the firm's copy goes.
    await writeNote(anna, text("Eins von Anna.", "Zwei.", "Drei von Ben.", "Vier von Carl.", "Fünf."));
    await pass(anna);
    firm.allowSync(false);
    await scheduleOrgPolicySync(anna.config, { force: true });
    await round(anna);
    expect((await backOfficeStore(anna.config)).raw(FIRM_ORG, noteId(project))).toBeNull();
    await writeNote(anna, text("Eins von Anna.", "Zwei von Anna.", "Drei von Ben.", "Vier von Carl.", "Fünf."));
    await pass(anna);
    firm.allowSync(true);

    // Carl's queue is dropped before it went.
    await writeNote(carl, text("Eins.", "Zwei.", "Drei von Ben.", "Vier von Carl.", "Fünf von Carl."));
    await pass(carl);
    const { actor } = await backOfficeAccess(carl.config, true), carls = await backOfficeStore(carl.config);
    carls.acknowledgeUploads(FIRM_ORG, actor, carls.db.all("SELECT id FROM bo_outbox WHERE scope = ?", [FIRM_ORG]).map((row) => String(row.id)));
    await sync(carl);

    await scheduleOrgPolicySync(anna.config, { force: true });
    await sync(anna, anna, ben, carl);
    const all = text("Eins von Anna.", "Zwei von Anna.", "Drei von Ben.", "Vier von Carl.", "Fünf von Carl.");
    expect(firm.records.get(noteId(project))?.values.body).toBe(all);
    for (const desk of [anna, ben, carl]) {
      expect(await readNote(desk)).toBe(all);
      expect(await notesOf(desk)).toEqual([NOTE]);
    }
  });

  test("a new note under the name of someone else's private note is refused there and kept here, saying so", async () => {
    const { firm, project, computer, sync, switches } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await switches([anna], { notes: false, reviews: true });
    await writeNote(anna, "Annas Idee.\n", "Idee-ee006b31.md");
    await sync(anna);
    await writeNote(ben, "Bens Idee.\n", "Idee-ee006b31.md");
    await sync(ben, ben);
    expect(firm.records.get(noteId(project, "Idee-ee006b31.md"))?.values.body).toBe("Annas Idee.\n");
    expect(await readNote(ben, "Idee-ee006b31.md")).toBe("Bens Idee.\n");
    expect(itemSyncReport(ben.config, WS).skipped).toContainEqual({ path: "Idee-ee006b31.md", reason: "failed", detail: ITEM_NAME_TAKEN });
    expect((await backOfficeStore(ben.config)).pending(FIRM_ORG, 0)).toEqual([]);
    // Renamed, it is shared.
    await rm(notePath(ben, "Idee-ee006b31.md"));
    await writeNote(ben, "Bens Idee.\n", "Bens Idee-ee006b32.md");
    await sync(ben);
    expect(firm.records.get(noteId(project, "Bens Idee-ee006b32.md"))?.values.body).toBe("Bens Idee.\n");
  });

  test("without a firm, notes and reviews are mirrored as this computer's own records with the same ids, and nothing is queued", async () => {
    const { project, computer, pass } = await itemsFirm();
    const solo = await computer(ANNA, "Anna", { signedIn: false });
    const records = await backOfficeStore(solo.config);
    records.saveRecord("local", { userId: "local", model: true, edit: true, finance: true, admin: true }, { id: project, objectId: "projects", create: true, revision: 0, values: { name: "Akte" } });
    await writeNote(solo, "Nur hier.\n");
    await new ReviewStore(solo.path).create(review());
    await pass(solo);
    expect(records.raw("local", noteId(project))?.values).toMatchObject({ body: "Nur hier.\n", project, itemKey: NOTE });
    expect(records.raw("local", projectItemRecordId(project, "review", `${REVIEW}.json`))?.values).toMatchObject({ name: "Prüfung", status: "Draft", columnCount: 0 });
    expect(records.pending("local", 0)).toEqual([]);
    expect(itemSyncReport(solo.config, WS).pending).toBe(0);
  });
});

describe("project items: Tabular Reviews", () => {
  test("a review merges by parts; a running one is written at most every 2 minutes and when it ends; an earlier run is made once", async () => {
    const { firm, project, computer, pass, round, sync, tick, running } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    const annas = new ReviewStore(anna.path), bens = new ReviewStore(ben.path);
    await annas.create(review());
    await sync(anna, ben);
    const id = projectItemRecordId(project, "review", `${REVIEW}.json`);
    const stored = firm.records.get(id);
    expect(stored?.values).toMatchObject({ name: "Prüfung", status: "Draft", documentCount: 0, columnCount: 0, project, itemKey: `${REVIEW}.json` });
    const [file] = BackOfficeFilesSchema.parse(stored?.values.reviewFile);
    expect(file).toMatchObject({ name: "review.json.gz", contentType: "application/octet-stream" });
    expect(JSON.parse(gunzipSync(firm.files.get(file.id) ?? new Uint8Array()).toString("utf8"))).toMatchObject({ id: REVIEW, sessionId: null });
    expect(await bens.read(REVIEW)).toMatchObject({ name: "Prüfung", sessionId: null });

    await annas.update(REVIEW, (current) => { current.name = "Prüfung Anna"; });
    await bens.update(REVIEW, (current) => { current.columns = [PARTIES]; });
    await sync(anna, ben, ben, anna);
    for (const store of [annas, bens]) expect(await store.read(REVIEW)).toMatchObject({ name: "Prüfung Anna", columns: [PARTIES] });
    expect(firm.records.get(id)?.values).toMatchObject({ name: "Prüfung Anna", columnCount: 1 });

    // Running here: the first sign goes, the next within 2 minutes waits, then one goes, and the end at once.
    running.add(REVIEW);
    await annas.update(REVIEW, (current) => { current.status = "running"; });
    await pass(anna);
    await round(anna);
    expect(firm.records.get(id)?.values.status).toBe("Running");
    const started = firm.records.get(id)?.revision ?? 0;
    for (const step of [30_000, 60_000]) {
      tick(step);
      await pass(anna);
      await round(anna);
    }
    expect(firm.records.get(id)?.revision).toBe(started);
    tick(35_000);
    await pass(anna);
    await round(anna);
    expect(firm.records.get(id)?.revision).toBe(started + 1);
    running.delete(REVIEW);
    await annas.update(REVIEW, (current) => { current.status = "complete"; current.runId = "6d0ffee0-1111-4222-8333-944445555777"; });
    tick(1_000);
    await sync(anna);
    expect(firm.records.get(id)?.values.status).toBe("Complete");

    // The run kept as an earlier run: a record of its own, made once.
    await annas.archive(await annas.read(REVIEW));
    await sync(anna, ben);
    const runKey = `history/${REVIEW}-6d0ffee0-1111-4222-8333-944445555777.json`;
    const run = firm.records.get(projectItemRecordId(project, "run", runKey));
    expect(run?.values).toMatchObject({ name: "Prüfung Anna", review: id, project, itemKey: runKey });
    const historyFile = join(anna.path, ".opencode", "legalwork", "reviews", runKey);
    await writeFile(historyFile, JSON.stringify({ ...JSON.parse(await readFile(historyFile, "utf8")), name: "Umbenannt" }));
    await sync(anna);
    expect(firm.records.get(run?.id ?? "")?.revision).toBe(run?.revision);
    expect(JSON.parse(await readFile(join(ben.path, ".opencode", "legalwork", "reviews", runKey), "utf8"))).toMatchObject({ name: "Prüfung Anna" });
  });
});

describe("project items in Back Office", () => {
  test("notes and reviews are not created, archived, restored or their own fields changed there; fields the firm added are", async () => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-project-items-e2e-"));
    const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
    process.env.LEGALWORK_DATA_DIR = join(root, "data");
    process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
    const config: ServerConfig = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
    const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
    cleanups.push(async () => {
      await server.stop();
      await closeBackOfficeStoreForTests(config);
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await rm(root, { recursive: true, force: true });
    });
    const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`,
      { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const refusal = async (response: Response) => ({ status: response.status, ...z.object({ code: z.string(), message: z.string() }).parse(await response.json()) });
    const created = z.object({ activeId: z.string() }).parse(await (await request("/workspaces/projects", { name: "Kündigung", templateId: "legal_matter" })).json());
    const workspace = config.workspaces.find((item) => item.id === created.activeId);
    if (!workspace) throw new Error("The project is registered.");
    const project = (await ensureProjectId(workspace.path)).projectId ?? "";
    await updateProjectFolders(workspace.path, (folders) => folders);
    await mkdir(join(workspace.path, "Notes"), { recursive: true });
    await writeFile(join(workspace.path, "Notes", NOTE), "Termin.\n");
    await writeFile(join(workspace.path, "Notes", "Alt-aaaaaaaa.md"), "Alt.\n");
    await syncProjectItemRecords(config, { now: () => Date.now() + 60_000 });
    await rm(join(workspace.path, "Notes", "Alt-aaaaaaaa.md"));
    await syncProjectItemRecords(config, { now: () => Date.now() + 60_000 });
    const store = await backOfficeStore(config);
    const note = store.raw("local", noteId(project));
    const archived = store.raw("local", noteId(project, "Alt-aaaaaaaa.md"));
    if (!note || !archived?.archivedAt) throw new Error("The notes are records.");

    const NOTES = { status: 400, code: "back_office_project_item", message: "Notes are written in their project." };
    for (const body of [
      { id: note.id, objectId: "notes", revision: note.revision, values: { body: "Anders." } },
      { id: note.id, objectId: "notes", revision: note.revision, values: { project: null } },
      { id: randomUUID(), create: true, objectId: "notes", revision: 0, values: { name: "Neu" } },
      { objectId: "notes", revision: 0, values: { name: "Neu" } },
      { id: note.id, objectId: "notes", revision: note.revision, values: {}, archived: true },
      { id: archived.id, objectId: "notes", revision: archived.revision, values: {}, archived: false },
    ]) expect(await refusal(await request("/back-office/records", body)), JSON.stringify(body)).toEqual(NOTES);
    const { directoryId, model } = z.object({ directoryId: z.string(), model: BackOfficeModelSchema }).parse(await (await request("/back-office")).json());
    expect(await refusal(await request("/back-office/records/batch", { directoryId, records: [{ id: randomUUID(), objectId: "notes", values: { name: "Neu" } }] })))
      .toEqual({ ...NOTES, message: `Row 1: ${NOTES.message}` });
    expect(await refusal(await request("/back-office/import/preview", { objectId: "reviews", csv: "name\nA", mapping: { name: "name" } })))
      .toEqual({ status: 400, code: "back_office_project_item", message: "Tabular Reviews are made in their project." });

    // A field the firm adds to notes is edited here, with the note's own values sent unchanged.
    const extended = { ...model, objects: model.objects.map((object) => object.id === "notes" ? { ...object, fields: [...object.fields, { id: "fileReference", label: "File reference", type: "text" }] } : object) };
    expect((await request("/back-office/model", { revision: model.revision, model: extended }, "PUT")).status).toBe(200);
    const saved = await request("/back-office/records", { id: note.id, objectId: "notes", revision: note.revision, values: { fileReference: "AZ 12/26", body: "Termin.\n" } });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(BackOfficeRecordSchema.parse(z.object({ record: z.unknown() }).parse(await saved.json()).record).values).toMatchObject({ fileReference: "AZ 12/26", body: "Termin.\n" });
  });
});
