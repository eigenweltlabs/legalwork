import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { projectLinkFields } from "./project-schema.js";
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { SavedReview } from "@legalwork/types/reviews";

import { backOfficeAccess } from "./back-office/access.js";
import { eraseRecord } from "./back-office/erase.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { BACK_OFFICE_ERASED, backOfficeErasedRecord, BackOfficeFilesSchema, BackOfficeModelSchema, BackOfficeObjectSchema, BackOfficeRecordSchema, defaultBackOfficeModel, projectItemRecordId, withBackOfficeSharing, type BackOfficeRecord, type BackOfficeSharing } from "./back-office/schema.js";
import { writeOwnTypeDirectory } from "./back-office/own-type-move.test-support.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./back-office/store.js";
import { cancelScheduledBackOfficeSync, signOutBackOffice } from "./back-office/sync.js";
import { scheduleOrgPolicySync } from "./org-policy.js";
import { projectSyncStatus } from "./project-sync.js";
import type { WorkspaceInfo } from "./types.js";
import * as items from "./project-item-records.js";
import { moveExclusive } from "./project-item-erase.js";
import { ITEM_NAME_TAKEN, ITEM_NOT_SHARED, itemSyncReport, syncProjectItemRecords, unsentItemChanges } from "./project-item-records.js";
import { ensureProjectId, updateProjectFolders, whileProjectStorageMoves } from "./project-store.js";
import { settleSyncWork } from "./sync-work.js";
import { taskStore } from "./task-store.js";
import { PROJECT_SYNC_SCHEMA, projectSyncStore } from "./project-sync-store.js";
import { ReviewStore } from "./reviews/storage.js";
import { startServer } from "./server.js";
import { nativePluginTools } from "./opencode-plugins/native-plugin-test-support.js";
import ProjectPlugin from "./opencode-plugins/legalwork-project-tools.js";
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
  const computer = async (userId: string, name = userId, options: { signedIn?: boolean; before?: (db: Database) => void } = {}): Promise<Desk> => {
    const desk = await made.computer(userId, name, { ...options, before: (db) => { link(db, { notes: true, reviews: true }); options.before?.(db); } });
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

  test("the firm's answer to a waiting edit comes in the middle of a pass: the edit is kept as a copy, not overwritten", async () => {
    const { firm, project, computer, pass, round, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await writeNote(anna, "# Telefonat\nMontag\n");
    await sync(anna, ben);
    await new ReviewStore(anna.path).create(review());
    await sync(anna);
    await round(ben);
    // Ben is offline: his edit waits in the queue.
    firm.online = false;
    await writeNote(ben, "# Telefonat\nDonnerstag\n");
    await pass(ben);
    firm.online = true;
    await writeNote(anna, "# Telefonat\nMittwoch\n");
    await sync(anna);
    // His next pass has looked at the queue and is at the reviews when his record round brings the refusal.
    const answer = firm.answer.bind(firm);
    let reads = 0;
    firm.answer = async (url, init, userId) => {
      if (!url.pathname.startsWith("/files/")) return answer(url, init, userId);
      reads += 1;
      if (reads === 1) return new Response(null, { status: 500 });
      if (reads === 2) await round(ben);
      return answer(url, init, userId);
    };
    await pass(ben);
    firm.answer = answer;
    expect(reads).toBe(2);
    await sync(ben, anna);
    for (const desk of [ben, anna]) {
      expect(await readNote(desk)).toBe("# Telefonat\nMittwoch\n");
      expect(await readNote(desk, await copyOf(desk))).toBe("# Telefonat\nDonnerstag\n");
    }
    expect((await projectSyncStore(ben.config)).conflicts(project)).toHaveLength(1);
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
    expect((await projectSyncStatus(ben.config, workspaceOf(ben))).skipped).toContainEqual({ path: NOTE, reason: "not_shared" });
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
  }, 15_000);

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
  }, 15_000);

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
    expect((await projectSyncStatus(ben.config, workspaceOf(ben))).skipped).toContainEqual({ path: "Idee-ee006b31.md", reason: "name_taken" });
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

  test("this computer's own type under the id notes at 11 gets a new ID first: the pass mirrors the notes as LegalWork's and leaves the user's records alone", async () => {
    const { project, computer, pass } = await itemsFirm();
    const own: BackOfficeRecord[] = [];
    const solo = await computer(ANNA, "Anna", { signedIn: false, before: (db) => { own.push(writeOwnTypeDirectory(db, 11, "notes", { project })); } });
    const records = await backOfficeStore(solo.config), [mine] = own, [move] = records.objectMoves("local");
    records.saveRecord("local", { userId: "local", model: true, edit: true, finance: true, admin: true }, { id: project, objectId: "projects", create: true, revision: 0, values: { name: "Akte" } });
    await writeNote(solo, "Nur hier.\n");
    await pass(solo);
    expect(records.raw("local", noteId(project))).toMatchObject({ objectId: "notes", values: { body: "Nur hier.\n", project } });
    expect(records.raw("local", mine.id)).toMatchObject({ objectId: move?.toId, values: mine.values });
    expect(records.db.all("SELECT id FROM bo_records WHERE scope = 'local' AND object_id = ?", [move?.toId ?? ""])).toEqual([{ id: mine.id }]);
  });
});

/** What the old item sync of a release before agreed on with the firm for a note: the base a computer kept under the project's id. */
async function oldBase(desk: Desk, project: string, name: string, text: string) {
  const info = await stat(notePath(desk, name)).catch(() => null);
  const base = (await projectSyncStore(desk.config)).fileBase(project);
  base.put(name.toLowerCase(), { path: name, sha256: createHash("sha256").update(text).digest("hex"), size: Buffer.byteLength(text), mtimeMs: info?.mtimeMs ?? 0 });
  base.putText?.(name.toLowerCase(), text);
}
/** A note the firm moved from its old table into a record (data-service backfill): owned by the project's owner; null: a deleted one, archived. */
function backfilled(firm: { write: (id: string, objectId: string, values: Record<string, string | null>, overrides: { ownerId: string; archivedAt?: string }) => unknown }, project: string, name: string, body: string | null) {
  firm.write(noteId(project, name), "notes", { name: name.replace(/-[0-9a-f]{8}\.md$/, ""), body, project, itemKey: name },
    { ownerId: ANNA, ...(body === null ? { archivedAt: new Date().toISOString() } : {}) });
}

describe("project items: the move from the old item sync (design E4)", () => {
  test("never sent: a note without a base becomes a record owned here", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const ben = await computer(BEN, "Ben");
    await writeNote(ben, "Neu von Ben.\n");
    await sync(ben);
    expect(firm.records.get(noteId(project))).toMatchObject({ ownerId: BEN, values: { body: "Neu von Ben.\n" } });
  });

  test("synced and clean: nothing is written, notes and reviews alike, and the firm's records are what was agreed", async () => {
    const { firm, project, computer, sync, pass } = await itemsFirm();
    const anna = await computer(ANNA, "Anna");
    await writeNote(anna, "Wie vereinbart.\n");
    await new ReviewStore(anna.path).create(review());
    await sync(anna);
    // As a release before left it: its bases under the project's id, nothing of the move yet.
    const store = await projectSyncStore(anna.config), records = await backOfficeStore(anna.config);
    for (const table of ["project_file_base", "project_file_base_text", "project_review_base"])
      records.db.run(`UPDATE ${table} SET project_id = ? WHERE project_id = ?`, [project, `items:${FIRM_ORG}:${project}`]);
    records.db.run("DELETE FROM project_item_records");
    records.db.run("DELETE FROM project_item_migration");
    const revisions = [...firm.records.values()].map((record) => [record.id, record.revision]);
    await pass(anna);
    await sync(anna);
    expect([...firm.records.values()].map((record) => [record.id, record.revision])).toEqual(revisions);
    expect(store.fileBase(`items:${FIRM_ORG}:${project}`).entries().size).toBe(1);
    expect(store.reviewBase(`items:${FIRM_ORG}:${project}`).entries().size).toBe(1);
    expect(await readNote(anna)).toBe("Wie vereinbart.\n");
    expect(itemSyncReport(anna.config, WS)).toEqual({ pending: 0, skipped: [], renamed: [], waiting: [] });
  });

  test("dirty: a note changed here since the old sync goes up on the firm's record", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const ben = await computer(BEN, "Ben");
    backfilled(firm, project, NOTE, "Alt.\n");
    await writeNote(ben, "Alt.\n");
    await oldBase(ben, project, NOTE, "Alt.\n");
    await writeNote(ben, "Alt. Von Ben ergänzt.\n");
    await sync(ben);
    expect(firm.records.get(noteId(project))).toMatchObject({ ownerId: ANNA, revision: 2, values: { body: "Alt. Von Ben ergänzt.\n" } });
  });

  test("changed on both sides while an old desktop still synced: merged against the old base, a clash keeps a copy", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const ben = await computer(BEN, "Ben");
    const base = "Eins.\n\nZwei.\n\nDrei.\n";
    backfilled(firm, project, NOTE, "Eins von Anna.\n\nZwei.\n\nDrei.\n");
    backfilled(firm, project, "Streit-aaaaaaaa.md", "Annas Fassung.\n");
    await writeNote(ben, base);
    await oldBase(ben, project, NOTE, base);
    await writeNote(ben, "Wie vereinbart.\n", "Streit-aaaaaaaa.md");
    await oldBase(ben, project, "Streit-aaaaaaaa.md", "Wie vereinbart.\n");
    await writeNote(ben, "Eins.\n\nZwei.\n\nDrei von Ben.\n");
    await writeNote(ben, "Bens Fassung.\n", "Streit-aaaaaaaa.md");
    await sync(ben, ben);
    expect(await readNote(ben)).toBe("Eins von Anna.\n\nZwei.\n\nDrei von Ben.\n");
    expect(firm.records.get(noteId(project))?.values.body).toBe("Eins von Anna.\n\nZwei.\n\nDrei von Ben.\n");
    expect(await readNote(ben, "Streit-aaaaaaaa.md")).toBe("Annas Fassung.\n");
    const copy = (await notesOf(ben)).find((name) => name.startsWith("Streit-aaaaaaaa ("));
    expect(await readNote(ben, copy)).toBe("Bens Fassung.\n");
    expect((await projectSyncStore(ben.config)).conflicts(project).map((row) => row.path)).toEqual(["Streit-aaaaaaaa.md"]);
  });

  test("a conflict kept from before: its copy is a note like any other, and Home still asks", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const ben = await computer(BEN, "Ben");
    const copy = "Termin-ee006b29 (Ben, 2026-11-02 10.15).md";
    backfilled(firm, project, NOTE, "Annas Termin.\n");
    await writeNote(ben, "Annas Termin.\n");
    await oldBase(ben, project, NOTE, "Annas Termin.\n");
    await writeNote(ben, "Bens Termin.\n", copy);
    (await projectSyncStore(ben.config)).addConflict(project, NOTE, copy);
    await sync(ben);
    expect(firm.records.get(noteId(project, copy))?.values.body).toBe("Bens Termin.\n");
    expect((await projectSyncStore(ben.config)).conflicts(project).map((row) => row.copyPath)).toEqual([copy]);
  });

  test("deleted at the firm before the move: unchanged here it goes to the sync trash and stays gone; changed here it comes back", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const ben = await computer(BEN, "Ben");
    for (const name of ["Weg-aaaaaaaa.md", "Bleibt-bbbbbbbb.md"]) {
      backfilled(firm, project, name, null);
      await writeNote(ben, "Synchron.\n", name);
      await oldBase(ben, project, name, "Synchron.\n");
    }
    await writeNote(ben, "Synchron. Von Ben geändert.\n", "Bleibt-bbbbbbbb.md");
    await sync(ben, ben);
    expect(await readNote(ben, "Weg-aaaaaaaa.md")).toBeNull();
    expect(await trashed(ben, "Weg-aaaaaaaa.md")).toBe("Synchron.\n");
    expect(firm.records.get(noteId(project, "Weg-aaaaaaaa.md"))?.archivedAt).not.toBeNull();
    expect(firm.records.get(noteId(project, "Bleibt-bbbbbbbb.md"))).toMatchObject({ archivedAt: null, values: { body: "Synchron. Von Ben geändert.\n" } });
    expect(await readNote(ben, "Bleibt-bbbbbbbb.md")).toBe("Synchron. Von Ben geändert.\n");
  });

  test("a run cut short after the seed is done again: nothing is seeded twice or written again", async () => {
    const { firm, project, computer, sync, pass } = await itemsFirm();
    const ben = await computer(BEN, "Ben");
    backfilled(firm, project, NOTE, "Alt.\n");
    await writeNote(ben, "Alt.\n");
    await oldBase(ben, project, NOTE, "Alt.\n");
    await sync(ben);
    // Its guard never written: the seed runs once more over what is there.
    const records = await backOfficeStore(ben.config);
    records.db.run("DELETE FROM project_item_migration");
    const rows = records.db.all("SELECT * FROM project_item_records");
    await pass(ben);
    await sync(ben);
    expect(records.db.all("SELECT * FROM project_item_records")).toEqual(rows);
    expect(firm.records.get(noteId(project))?.revision).toBe(1);
    expect(await notesOf(ben)).toEqual([NOTE]);
  });

  test("a firm whose server has no notes as records yet: they stay in this computer's own records, nothing goes up", async () => {
    const { firm, project, computer, pass, round } = await itemsFirm();
    firm.model = defaultBackOfficeModel(11);
    const ben = await computer(BEN, "Ben");
    await round(ben);
    expect((await backOfficeStore(ben.config)).model(FIRM_ORG).templateVersion).toBe(11);
    const records = await backOfficeStore(ben.config);
    records.saveRecord("local", { userId: "local", model: true, edit: true, finance: true, admin: true }, { id: project, objectId: "projects", create: true, revision: 0, values: { name: "Akte" } });
    await writeNote(ben, "Bleibt hier.\n");
    await pass(ben);
    expect(records.raw("local", noteId(project))?.values.body).toBe("Bleibt hier.\n");
    expect(records.pending(FIRM_ORG, 0)).toEqual([]);
    expect(firm.records.has(noteId(project))).toBe(false);
    expect(await projectSyncStatus(ben.config, workspaceOf(ben))).toMatchObject({ notesPaused: "server_update", notesBlockedBy: null });
  });

  test("a firm with a type of its own under the id notes keeps notes here, and the project says which type", async () => {
    const { firm, project, computer, pass, round } = await itemsFirm();
    const eleven = defaultBackOfficeModel(11);
    firm.model = { ...eleven, objects: [...eleven.objects, BackOfficeObjectSchema.parse({ id: "notes", label: "Memo", plural: "Memos",
      fields: [{ id: "name", label: "Name", type: "text", required: true, protected: true }] })] };
    const ben = await computer(BEN, "Ben");
    await round(ben);
    const records = await backOfficeStore(ben.config);
    records.saveRecord("local", LOCAL, { id: project, objectId: "projects", create: true, revision: 0, values: { name: "Akte" } });
    await writeNote(ben, "Bleibt hier.\n");
    await pass(ben);
    expect(records.raw("local", noteId(project))?.values.body).toBe("Bleibt hier.\n");
    expect(records.pending(FIRM_ORG, 0)).toEqual([]);
    expect(await projectSyncStatus(ben.config, workspaceOf(ben))).toMatchObject({ notesPaused: "blocked", notesBlockedBy: "Memos" });
  });
});

const LOCAL = { userId: "local", model: true, edit: true, finance: true, admin: true };
/** The computer's project, as the app names it. */
function workspaceOf(desk: { config: { workspaces: WorkspaceInfo[] } }): WorkspaceInfo {
  const workspace = desk.config.workspaces.find((entry) => entry.id === WS);
  if (!workspace) throw new Error("no project");
  return workspace;
}
/** A text field the firm (and, for the copy here, this computer) added to notes. */
function withReference<T extends { objects: { id: string; fields: unknown[] }[] }>(model: T): T {
  return { ...model, objects: model.objects.map((object) => object.id === "notes" ? { ...object, fields: [...object.fields, { id: "fileReference", label: "File reference", type: "text" }] } : object) };
}

describe("project items while the firm's directory is not available (design E5)", () => {
  test("suspended, notes are this computer's records and stay usable; back, edits made meanwhile on both sides merge and the copies here go", async () => {
    const { firm, project, computer, round, pass, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    const text = (...lines: string[]) => `${lines.join("\n\n")}\n`;
    await writeNote(anna, text("Eins.", "Zwei.", "Drei."));
    await sync(anna, ben);

    firm.allowSync(false);
    await scheduleOrgPolicySync(anna.config, { force: true });
    await round(anna);
    const records = await backOfficeStore(anna.config);
    expect(records.raw(FIRM_ORG, noteId(project))).toBeNull();
    // The project's own record here, as the project record sync makes it while the firm's directory is away.
    records.saveRecord("local", LOCAL, { id: project, objectId: "projects", create: true, revision: 0, values: { name: "Akte" } });
    await writeNote(anna, text("Eins von Anna.", "Zwei.", "Drei."));
    await writeNote(anna, "Unterwegs notiert.\n", "Neu-aaaaaaaa.md");
    await pass(anna);
    expect(records.raw("local", noteId(project))?.values.body).toBe(text("Eins von Anna.", "Zwei.", "Drei."));
    expect(records.raw("local", noteId(project, "Neu-aaaaaaaa.md"))?.values.body).toBe("Unterwegs notiert.\n");
    // A field this computer has too, set on its copy meanwhile.
    records.saveModel("local", LOCAL, withReference(records.model("local")), records.model("local").revision);
    const mirror = records.raw("local", noteId(project));
    records.saveRecord("local", LOCAL, { id: noteId(project), objectId: "notes", revision: mirror?.revision ?? 0, values: { fileReference: "AZ 7/26" } });
    firm.allowSync(true);
    await writeNote(ben, text("Eins.", "Zwei.", "Drei von Ben."));
    await sync(ben);

    firm.model = withReference(firm.model);
    await scheduleOrgPolicySync(anna.config, { force: true });
    await sync(anna, anna, ben);
    const both = text("Eins von Anna.", "Zwei.", "Drei von Ben.");
    expect(firm.records.get(noteId(project))?.values).toMatchObject({ body: both, fileReference: "AZ 7/26" });
    for (const desk of [anna, ben]) expect(await readNote(desk)).toBe(both);
    // The note made meanwhile names the project, whose record made here meanwhile waits for its own review in
    // Back Office (a first sync of a record that is also the firm's): it waits too, on disk and in the queue.
    expect(await readNote(anna, "Neu-aaaaaaaa.md")).toBe("Unterwegs notiert.\n");
    expect(records.pending(FIRM_ORG, 0).map(({ change }) => BackOfficeRecordSchema.parse(change.data).id)).toContain(noteId(project, "Neu-aaaaaaaa.md"));
    expect(itemSyncReport(anna.config, WS).pending).toBe(1);
    expect(records.db.all("SELECT id FROM bo_records WHERE scope = 'local' AND object_id = 'notes'")).toEqual([]);
    expect(records.db.all("SELECT record_id FROM project_item_records WHERE scope = 'local'")).toEqual([]);
    expect((await projectSyncStore(anna.config)).fileBase(`items:local:${project}`).entries().size).toBe(0);

    // Unavailable once more: copies are made again from the files, and nothing is put into the sync trash.
    firm.allowSync(false);
    await scheduleOrgPolicySync(anna.config, { force: true });
    await round(anna);
    await pass(anna);
    expect(records.raw("local", noteId(project))?.values.body).toBe(both);
    expect(await trashed(anna, NOTE)).toBeNull();
  });

  test("a new note whose change was dropped before it went is made again, not taken for someone else's", async () => {
    const { firm, project, computer, pass, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna");
    await sync(anna);
    await writeNote(anna, "Gleich weg.\n", "Neu-aaaaaaaa.md");
    await pass(anna);
    const { actor } = await backOfficeAccess(anna.config, true), records = await backOfficeStore(anna.config);
    records.acknowledgeUploads(FIRM_ORG, actor, records.db.all("SELECT id FROM bo_outbox WHERE scope = ?", [FIRM_ORG]).map((row) => String(row.id)));
    await sync(anna, anna);
    expect(firm.records.get(noteId(project, "Neu-aaaaaaaa.md"))?.values.body).toBe("Gleich weg.\n");
    expect(itemSyncReport(anna.config, WS).skipped).toEqual([]);
  });

  test("a change waits in the queue while the firm is still moving its old tables, and goes once it is done", async () => {
    const { firm, project, computer, pass, round, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna");
    await writeNote(anna, "Vorher.\n");
    await sync(anna);
    await writeNote(anna, "Nachher.\n");
    firm.moving = true;
    await pass(anna);
    await round(anna);
    await pass(anna);
    await round(anna);
    expect(firm.records.get(noteId(project))?.values.body).toBe("Vorher.\n");
    expect(await readNote(anna)).toBe("Nachher.\n");
    expect(itemSyncReport(anna.config, WS).pending).toBe(1);
    firm.moving = false;
    await sync(anna);
    expect(firm.records.get(noteId(project))?.values.body).toBe("Nachher.\n");
    expect(itemSyncReport(anna.config, WS).pending).toBe(0);
  });

  test("before a sign-out a note changed here goes into the queue and up with it; what cannot go is counted", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna");
    await writeNote(anna, "Vorher.\n");
    await sync(anna);
    const workspace = anna.config.workspaces[0];
    await writeNote(anna, "Kurz vor dem Abmelden.\n");
    expect(await unsentItemChanges(anna.config, workspace, FIRM_ORG)).toBe(1);
    await syncProjectItemRecords(anna.config, { beforeSignOut: true, now: () => Date.now() + 60_000 });
    firm.online = false;
    expect(await signOutBackOffice(anna.config, { force: false, apply: false })).toBe(1);
    expect(await unsentItemChanges(anna.config, workspace, FIRM_ORG)).toBe(1);
    firm.online = true;
    expect(await signOutBackOffice(anna.config, { force: false, apply: false })).toBe(0);
    expect(firm.records.get(noteId(project))?.values.body).toBe("Kurz vor dem Abmelden.\n");
    expect(await unsentItemChanges(anna.config, workspace, FIRM_ORG)).toBe(0);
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
  }, 15_000);
});

describe("project items: Tabular Reviews kept apart", () => {
  test("reviews switched off: a review is its owner's alone, never on a colleague's computer as a record or a file", async () => {
    const { firm, project, computer, sync, switches } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), laptop = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await switches([anna, laptop], { notes: true, reviews: false });
    await new ReviewStore(anna.path).create(review());
    await sync(anna, ben, laptop, ben);
    const id = projectItemRecordId(project, "review", `${REVIEW}.json`);
    expect(firm.records.get(id)?.sharing).toEqual({ entries: [], follows: false });
    expect(await new ReviewStore(laptop.path).read(REVIEW)).toMatchObject({ name: "Prüfung" });
    expect((await backOfficeStore(ben.config)).raw(FIRM_ORG, id)).toBeNull();
    expect(await readdir(join(ben.path, ".opencode", "legalwork", "reviews")).catch(() => [])).toEqual([]);
    const [file] = BackOfficeFilesSchema.parse(firm.records.get(id)?.values.reviewFile);
    const refused = await fetch(`${FIRM_URL}/api/back-office/files`, { method: "POST", headers: { authorization: `Bearer token-${BEN}` }, body: JSON.stringify({ action: "download", id: file.id, recordId: file.recordId }) });
    expect(refused.status).toBe(404);
  });

  test("a review deleted on disk is archived, and leaves the others' computers into their sync trash", async () => {
    const { firm, project, computer, sync } = await itemsFirm();
    const anna = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await new ReviewStore(anna.path).create(review());
    await sync(anna, ben);
    const file = join(".opencode", "legalwork", "reviews", `${REVIEW}.json`);
    expect(await readFile(join(ben.path, file), "utf8")).toContain("Prüfung");
    await rm(join(anna.path, file));
    await sync(anna, ben);
    expect(firm.records.get(projectItemRecordId(project, "review", `${REVIEW}.json`))?.archivedAt).not.toBeNull();
    expect(await readFile(join(ben.path, file), "utf8").catch(() => null)).toBeNull();
    const trash = join(ben.path, ".legalwork", "sync-trash");
    expect((await readdir(trash, { recursive: true })).some((name) => String(name).endsWith(`${REVIEW}.json`))).toBe(true);
  });
});

describe("project items in Back Office", () => {
  test("notes and reviews are not created, archived, restored or their own fields changed there; fields the firm added are", async () => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-project-items-e2e-"));
    const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE,
      LEGALWORK_SERVER_URL: process.env.LEGALWORK_SERVER_URL, LEGALWORK_SERVER_TOKEN: process.env.LEGALWORK_SERVER_TOKEN };
    process.env.LEGALWORK_DATA_DIR = join(root, "data");
    process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
    const config: ServerConfig = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
    const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
    process.env.LEGALWORK_SERVER_URL = url;
    process.env.LEGALWORK_SERVER_TOKEN = "owner";
    cleanups.push(async () => {
      await server.stop();
      await closeBackOfficeStoreForTests(config);
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await rm(root, { recursive: true, force: true });
    });
    const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`,
      { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const refusal = async (response: Response) => ({ status: response.status, ...z.object({ code: z.string(), message: z.string() }).parse(await response.json()) });
    const created = z.object({ activeId: z.string() }).parse(await (await request("/workspaces/projects", { name: "Kündigung", projectFields: projectLinkFields() })).json());
    const workspace = config.workspaces.find((item) => item.id === created.activeId);
    if (!workspace) throw new Error("The project is registered.");
    const project = (await ensureProjectId(workspace.path)).projectId ?? "";
    await updateProjectFolders(workspace.path, (folders) => folders);
    await mkdir(join(workspace.path, "Notes"), { recursive: true });
    await writeFile(join(workspace.path, "Notes", NOTE), "Termin.\n");
    await writeFile(join(workspace.path, "Notes", "Alt-aaaaaaaa.md"), "Alt.\n");
    await new ReviewStore(workspace.path).create(review());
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
    // Their sharing follows the project's switches.
    expect(await refusal(await request(`/back-office/records/${note.id}/sharing`, { revision: note.revision, sharing: { entries: [], follows: false } }, "PUT")))
      .toEqual({ status: 400, code: "back_office_project_item", message: "Notes and Tabular Reviews are shared with the project's people in the project's Share dialog." });

    // Open note and Open review: where each is on this computer.
    const item = async (id: string) => z.object({ workspaceId: z.string().nullable(), kind: z.string(), path: z.string() }).parse(await (await request(`/back-office/project-items/${id}`)).json());
    expect(await item(note.id)).toEqual({ workspaceId: workspace.id, kind: "note", path: join(workspace.path, "Notes", NOTE) });
    expect(await item(projectItemRecordId(project, "review", `${REVIEW}.json`))).toEqual({ workspaceId: workspace.id, kind: "review", path: REVIEW });
    expect((await refusal(await request(`/back-office/project-items/${randomUUID()}`))).status).toBe(404);
    expect((await refusal(await request(`/back-office/project-items/${project}`))).status).toBe(404);

    // The agent's listing has no fields for sync.
    const crm = await nativePluginTools(ProjectPlugin, { directory: workspace.path });
    cleanups.push(crm.close);
    const listed = z.object({ records: z.array(z.object({ id: z.string(), values: z.record(z.string(), z.unknown()) })) })
      .parse(JSON.parse(await crm.tool.legalwork_back_office_records.execute({ objectId: "notes" }))).records.find((record) => record.id === note.id);
    expect(listed?.values).toEqual({ name: "Termin", body: "Termin.\n", project });

    // A field the firm adds to notes is edited here, with the note's own values sent unchanged.
    const extended = { ...model, objects: model.objects.map((object) => object.id === "notes" ? { ...object, fields: [...object.fields, { id: "fileReference", label: "File reference", type: "text" }] } : object) };
    expect((await request("/back-office/model", { revision: model.revision, model: extended }, "PUT")).status).toBe(200);
    const saved = await request("/back-office/records", { id: note.id, objectId: "notes", revision: note.revision, values: { fileReference: "AZ 12/26", body: "Termin.\n" } });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(BackOfficeRecordSchema.parse(z.object({ record: z.unknown() }).parse(await saved.json()).record).values).toMatchObject({ fileReference: "AZ 12/26", body: "Termin.\n" });

    // Erased on its Erase menu item; a note made again under its name gets the next free one.
    expect(z.object({ erasable: z.boolean() }).parse(await (await request(`/back-office/records/${note.id}/erase`)).json()).erasable).toBe(true);
    expect((await request(`/back-office/records/${note.id}/erase`, {})).status).toBe(200);
    expect(await readdir(join(workspace.path, "Notes"))).toEqual([]);
    // An editor still open on it saves: refused, nothing is made.
    const stale = await request(`/workspace/${workspace.id}/files/content`, { path: `Notes/${NOTE}`, content: "Termin, weiter.\n", baseUpdatedAt: 1 });
    expect(await refusal(stale)).toEqual({ status: 409, code: "note_erased", message: "This note was erased." });
    expect(await readdir(join(workspace.path, "Notes"))).toEqual([]);
    // The note dialog makes one under its name: the next free name.
    const made = await request(`/workspace/${workspace.id}/files/content`, { path: `Notes/${NOTE}`, content: "Neu.\n", createOnly: true });
    expect(z.object({ path: z.string() }).parse(await made.json()).path).toBe("Notes/Termin-ee006b29 (2).md");
    expect(await readFile(join(workspace.path, "Notes", "Termin-ee006b29 (2).md"), "utf8")).toBe("Neu.\n");
    // A file brought back under the erased name is renamed by the pass; an editor open on the old name follows it.
    await writeFile(join(workspace.path, "Notes", NOTE), "Zurück.\n");
    await syncProjectItemRecords(config, { now: () => Date.now() + 60_000 });
    expect((await readdir(join(workspace.path, "Notes"))).sort()).toEqual(["Termin-ee006b29 (2).md", "Termin-ee006b29 (3).md"]);
    const followed = await request(`/workspace/${workspace.id}/files/content`, { path: `Notes/${NOTE}`, content: "Zurück, weiter.\n", baseUpdatedAt: 1, baseContent: "Zurück.\n" });
    expect(z.object({ path: z.string() }).parse(await followed.json()).path).toBe("Notes/Termin-ee006b29 (3).md");
    expect(await readFile(join(workspace.path, "Notes", "Termin-ee006b29 (3).md"), "utf8")).toBe("Zurück, weiter.\n");
    expect(await readdir(join(workspace.path, "Notes"))).not.toContain(NOTE);
  });
});

describe("project items: erase", () => {
  /** A firm whose server erases as the real one: the record's tombstone, a review's runs with it. */
  async function erasingFirm() {
    const made = await itemsFirm();
    const answer = made.firm.answer.bind(made.firm);
    made.firm.answer = async (url, init, userId) => {
      const erase = url.pathname.match(/^\/api\/back-office\/records\/([^/]+)\/erase$/);
      if (erase && init?.method === "POST") {
        const current = made.firm.records.get(erase[1]);
        if (!current) return Response.json({ code: "not_found", message: "The record is unavailable." }, { status: 404 });
        if (current.erased) return Response.json(current);
        if (current.sharing?.follows) return Response.json({ code: "conflict", message: "Only a private record without signed history can be erased." }, { status: 409 });
        // A review's earlier runs go with it.
        const runs = [...made.firm.records.values()].filter(record => record.objectId === "reviewRuns" && record.values.review === current.id);
        const at = new Date().toISOString();
        const [tombstone] = [current, ...runs].map(target => {
          const erased = BackOfficeRecordSchema.parse({ ...backOfficeErasedRecord(target, at), revision: target.revision + 1, updatedAt: at, erased: true });
          made.firm.records.set(target.id, erased);
          return erased;
        });
        made.firm.cursor += 1;
        return Response.json(tombstone);
      }
      return answer(url, init, userId);
    };
    const erase = async (desk: Desk, id: string) => eraseRecord(desk.config, await backOfficeStore(desk.config), FIRM_ORG, (await backOfficeAccess(desk.config, true)).actor, id);
    return { ...made, erase };
  }
  const reviewFiles = async (desk: Desk) => [
    ...(await readdir(join(desk.path, ".opencode", "legalwork", "reviews")).catch(() => [])).filter(name => name.endsWith(".json")),
    ...(await readdir(join(desk.path, ".opencode", "legalwork", "reviews", "history")).catch(() => [])),
  ];
  const everything = (db: { all(sql: string): Record<string, unknown>[] }) => JSON.stringify(db.all("SELECT name FROM sqlite_master WHERE type='table'")
    .map(row => [row.name, db.all(`SELECT * FROM "${String(row.name)}"`)]));
  const RUN = "6d0ffee0-1111-4222-8333-944445555777";

  test("a note and a review with its earlier run are erased here, at the firm and on her second computer, and leave nothing", async () => {
    const { firm, project, computer, sync, switches, erase } = await erasingFirm();
    const anna = await computer(ANNA, "Anna"), laptop = await computer(ANNA, "Anna");
    await switches([anna, laptop], { notes: false, reviews: false });
    await writeNote(anna, "Quokka Vergleich.\n");
    const annas = new ReviewStore(anna.path);
    await annas.create(review({ name: "Quokka Prüfung", status: "complete", runId: RUN }));
    await annas.archive(await annas.read(REVIEW));
    await sync(anna, laptop);
    const reviewId = projectItemRecordId(project, "review", `${REVIEW}.json`), runId = projectItemRecordId(project, "run", `history/${REVIEW}-${RUN}.json`);
    expect(firm.records.get(runId)?.values.review).toBe(reviewId);
    expect(await readNote(laptop)).toBe("Quokka Vergleich.\n");
    expect((await reviewFiles(laptop)).length).toBe(2);
    // Changed on the laptop meanwhile, and a copy in the sync trash.
    await writeNote(laptop, "Quokka Vergleich, geändert.\n");
    await mkdir(join(anna.path, ".legalwork", "sync-trash", "2026-01-01T00-00-00Z"), { recursive: true });
    await writeFile(join(anna.path, ".legalwork", "sync-trash", "2026-01-01T00-00-00Z", NOTE), "Quokka alt.\n");

    for (const id of [noteId(project), reviewId]) expect(await erase(anna, id)).toMatchObject({ values: { name: "Erased" } });
    for (const id of [noteId(project), reviewId, runId]) expect(firm.records.get(id)?.erased).toBe(true);
    expect(await readNote(anna)).toBeNull();
    expect(await trashed(anna, NOTE)).toBeNull();
    expect(await reviewFiles(anna)).toEqual([]);
    const store = await backOfficeStore(anna.config);
    expect(everything(store.db)).not.toMatch(/Quokka|quokka|Termin-ee006b29/);
    expect(store.pending(FIRM_ORG, 100)).toEqual([]);

    await sync(laptop, anna);
    expect(await readNote(laptop)).toBeNull();
    expect(await reviewFiles(laptop)).toEqual([]);
    expect(everything((await backOfficeStore(laptop.config)).db)).not.toMatch(/Quokka|quokka|Termin-ee006b29/);
    expect(await notesOf(anna)).toEqual([]);
    // Erased stays erased: a change, a second erase, nothing comes back.
    await expect(erase(anna, noteId(project))).rejects.toThrow(BACK_OFFICE_ERASED);
    expect(await reviewFiles(anna)).toEqual([]);
  });

  test("a note from before the update, or a shared one, is not erased", async () => {
    const { project, computer, sync, erase } = await erasingFirm();
    const anna = await computer(ANNA, "Anna");
    await writeNote(anna, "Geteilt.\n");
    await sync(anna);
    await expect(erase(anna, noteId(project))).rejects.toThrow("Only a private record without signed history can be erased.");
    const store = await backOfficeStore(anna.config), note = store.raw(FIRM_ORG, noteId(project));
    if (!note) throw new Error("no note");
    // Its id never left signed history here: a note this computer had before the update.
    expect(store.eraseRefusal(FIRM_ORG, (await backOfficeAccess(anna.config, true)).actor, { ...note, id: randomUUID() }, false)?.code).toBe("back_office_erase_signed");
    expect(await readNote(anna)).toBe("Geteilt.\n");
  });

  test("a running review, or this computer's copy of a firm's note, is refused here before the firm is asked", async () => {
    const { firm, project, computer, sync, switches, erase, running } = await erasingFirm();
    const anna = await computer(ANNA, "Anna");
    await switches([anna], { notes: false, reviews: false });
    await writeNote(anna, "Bleibt.\n");
    running.add(REVIEW);
    await new ReviewStore(anna.path).create(review({ status: "running" }));
    await sync(anna);
    const reviewId = projectItemRecordId(project, "review", `${REVIEW}.json`);
    expect(firm.records.get(reviewId)?.values.status).toBe("Running");
    await expect(erase(anna, reviewId)).rejects.toMatchObject({ code: "back_office_erase_running", message: "Stop the Tabular Review before erasing it." });
    expect(firm.records.get(reviewId)?.erased).toBeUndefined();
    // The copy kept in this computer's own directory while the firm's does not hold the project.
    const store = await backOfficeStore(anna.config), note = store.raw(FIRM_ORG, noteId(project));
    if (!note) throw new Error("no note");
    const { actor } = await backOfficeAccess(anna.config, true);
    store.transaction(() => store.db.run("INSERT INTO bo_records VALUES('local',?,?,?)", [note.id, note.objectId, JSON.stringify(note)]), { actor, action: "projectItems.suspend" });
    await expect(eraseRecord(anna.config, store, "local", actor, note.id))
      .rejects.toMatchObject({ code: "back_office_erase_firm_copy" });
    expect(await readNote(anna)).toBe("Bleibt.\n");
  });

  test("erase takes only the note's own sync-trash copies; a conflict copy is a note of its own and stays", async () => {
    const { project, computer, sync, switches, erase } = await erasingFirm();
    const anna = await computer(ANNA, "Anna");
    await switches([anna], { notes: false, reviews: false });
    await writeNote(anna, "Weg.\n");
    await writeNote(anna, "Kopie.\n", "Termin-ee006b29 (Anna, 2026-01-02 10.00).md");
    await sync(anna);
    const round = join(anna.path, ".legalwork", "sync-trash", "2026-01-01T00-00-00Z");
    await mkdir(join(round, "Documents", "Mandant"), { recursive: true });
    await writeFile(join(round, NOTE), "Alt.\n");
    await writeFile(join(round, "Documents", "Mandant", NOTE), "Ein Dokument.\n");
    (await projectSyncStore(anna.config)).addConflict(project, NOTE, "Termin-ee006b29 (Anna, 2026-01-02 10.00).md");
    await erase(anna, noteId(project));
    expect(await readFile(join(round, NOTE), "utf8").catch(() => null)).toBeNull();
    expect(await readFile(join(round, "Documents", "Mandant", NOTE), "utf8")).toBe("Ein Dokument.\n");
    expect(await notesOf(anna)).toEqual(["Termin-ee006b29 (Anna, 2026-01-02 10.00).md"]);
    expect((await projectSyncStore(anna.config)).conflicts(project)).toEqual([]);
  });

  test("a file that cannot be removed or renamed now waits, says so, never syncs, and goes at a later pass", async () => {
    const { firm, project, computer, sync, switches, erase, pass } = await erasingFirm();
    const anna = await computer(ANNA, "Anna"), laptop = await computer(ANNA, "Anna");
    await switches([anna, laptop], { notes: false, reviews: false });
    await writeNote(anna, "Weg.\n");
    await sync(anna);
    const notes = join(anna.path, "Notes");
    await chmod(notes, 0o555);
    try {
      expect(await erase(anna, noteId(project))).toMatchObject({ values: { name: "Erased" } });
      await pass(anna);
      expect(await readNote(anna)).toBe("Weg.\n");
      expect((await projectSyncStatus(anna.config, workspaceOf(anna))).skipped).toContainEqual({ path: NOTE, reason: "erase_waiting" });
    } finally {
      await chmod(notes, 0o755);
    }
    await pass(anna);
    expect(await readNote(anna)).toBeNull();
    expect(itemSyncReport(anna.config, WS).waiting).toEqual([]);
    // On the laptop, which never had the note, a file of its name cannot be renamed yet: it does not sync meanwhile.
    await writeNote(laptop, "Neu.\n");
    await chmod(join(laptop.path, "Notes"), 0o555);
    try {
      await sync(laptop);
      expect(itemSyncReport(laptop.config, WS).waiting).toEqual([{ path: NOTE, reason: "rename_waiting" }]);
      expect([...firm.records.values()].filter(record => record.objectId === "notes" && !record.erased)).toEqual([]);
    } finally {
      await chmod(join(laptop.path, "Notes"), 0o755);
    }
    await sync(laptop);
    expect(await notesOf(laptop)).toEqual(["Termin-ee006b29 (2).md"]);
  });

  test("a rename never replaces a file that appeared under the new name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-erase-move-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "a.md"), "A\n");
    await writeFile(join(dir, "b.md"), "B\n");
    await expect(moveExclusive(join(dir, "a.md"), join(dir, "b.md"))).rejects.toMatchObject({ code: "EEXIST" });
    expect([await readFile(join(dir, "a.md"), "utf8"), await readFile(join(dir, "b.md"), "utf8")]).toEqual(["A\n", "B\n"]);
    await moveExclusive(join(dir, "a.md"), join(dir, "c.md"));
    expect((await readdir(dir)).sort()).toEqual(["b.md", "c.md"]);
  });

  test("rename notices go after 7 days; waiting files of a project no longer here are forgotten", async () => {
    const { project, computer, sync, switches, erase, pass, tick } = await erasingFirm();
    const anna = await computer(ANNA, "Anna");
    await switches([anna], { notes: false, reviews: false });
    await writeNote(anna, "Alt.\n");
    await sync(anna);
    await erase(anna, noteId(project));
    await writeNote(anna, "Neu.\n");
    await pass(anna);
    const db = (await backOfficeStore(anna.config)).db;
    expect(db.all("SELECT from_name FROM project_item_renames")).toEqual([{ from_name: NOTE }]);
    tick(8 * 86_400_000);
    await pass(anna);
    expect(db.all("SELECT from_name FROM project_item_renames")).toEqual([]);
    expect(itemSyncReport(anna.config, WS).renamed).toEqual([]);
    db.run("INSERT INTO project_item_erased VALUES ('local', ?, ?, 'note', 'Gone.md')", [randomUUID(), randomUUID()]);
    await pass(anna);
    expect(db.all("SELECT 1 FROM project_item_erased")).toEqual([]);
  });

  test("a stop between the erase and its files: the next pass removes them", async () => {
    const { project, computer, sync, switches, erase, pass } = await erasingFirm();
    const anna = await computer(ANNA, "Anna");
    await switches([anna], { notes: false, reviews: false });
    await writeNote(anna, "Weg.\n");
    await sync(anna);
    const files = spyOn(items, "removeErasedItemFiles").mockImplementation(async () => {});
    try { await erase(anna, noteId(project)); } finally { files.mockRestore(); }
    expect(await readNote(anna)).toBe("Weg.\n");
    await pass(anna);
    expect(await readNote(anna)).toBeNull();
    expect(itemSyncReport(anna.config, WS).renamed).toEqual([]);
  });

  test("a file under an erased note's name new to a computer, made, dropped in or brought back, gets the next free name on each and is one new note", async () => {
    const { firm, project, computer, sync, switches, erase, round, pass } = await erasingFirm();
    const anna = await computer(ANNA, "Anna"), laptop = await computer(ANNA, "Anna");
    await switches([anna, laptop], { notes: false, reviews: false });
    await writeNote(anna, "Alt.\n");
    await writeNote(anna, "Schon da.\n", "Termin-ee006b29 (2).md");
    await sync(anna);
    await erase(anna, noteId(project));
    // Made again in the folder on Anna's computer; on a laptop that never had the note, brought back by a cloud folder.
    await writeNote(anna, "Neu.\n");
    await writeNote(laptop, "Neu.\n");
    // Each picks the name before either sends it: past the files there, the notes it knows of and the erased ones.
    await round(laptop);
    await pass(laptop);
    await pass(anna);
    expect(await readNote(laptop, "Termin-ee006b29 (3).md")).toBe("Neu.\n");
    await sync(anna, laptop, anna);
    const NEXT = "Termin-ee006b29 (3).md";
    for (const desk of [anna, laptop]) {
      expect(await notesOf(desk)).toEqual(["Termin-ee006b29 (2).md", NEXT]);
      expect(await readNote(desk, NEXT)).toBe("Neu.\n");
      expect(itemSyncReport(desk.config, WS).renamed).toEqual([{ from: NOTE, to: NEXT }]);
      expect((await projectSyncStatus(desk.config, workspaceOf(desk))).skipped).toContainEqual({ path: NOTE, reason: "erased_renamed", newPath: NEXT });
    }
    expect(firm.records.get(noteId(project, NEXT))?.values).toMatchObject({ body: "Neu.\n", itemKey: NEXT });
    expect([...firm.records.values()].filter(record => record.objectId === "notes" && !record.erased).length).toBe(2);
    expect(firm.records.get(noteId(project))?.erased).toBe(true);
  }, 15_000);

  test("an edit sent as the mark arrives goes with the note; a computer that cannot get the mark learns it from the firm's refusal and renames its file", async () => {
    const { firm, project, computer, sync, switches, erase } = await erasingFirm();
    const anna = await computer(ANNA, "Anna"), laptop = await computer(ANNA, "Anna"), ben = await computer(BEN, "Ben");
    await switches([anna, laptop], { notes: false, reviews: false });
    await switches([ben], { notes: false, reviews: false }, false);
    await writeNote(anna, "Alt.\n");
    await sync(anna, laptop);
    await erase(anna, noteId(project));
    // The laptop held the note and edits it; Ben, who cannot read Anna's note and never gets its mark, makes one of that name.
    await writeNote(laptop, "Alt, geändert.\n");
    await writeNote(ben, "Bens Notiz.\n");
    await sync(laptop, ben, laptop, ben);
    expect(await notesOf(laptop)).toEqual([]);
    expect(await notesOf(ben)).toEqual(["Termin-ee006b29 (2).md"]);
    expect(firm.records.get(noteId(project, "Termin-ee006b29 (2).md"))?.values).toMatchObject({ body: "Bens Notiz.\n" });
    expect(firm.records.get(noteId(project))?.erased).toBe(true);
    for (const desk of [laptop, ben]) {
      const store = await backOfficeStore(desk.config);
      expect(store.erasedAnywhere(noteId(project))).toBe(true);
      expect(store.pending(FIRM_ORG, 100)).toEqual([]);
    }
    // Ben's computer never got the mark: the firm's refusal erased it there as the mark would have.
    expect((await backOfficeStore(ben.config)).isErased(FIRM_ORG, noteId(project))).toBe(true);
  });

  test("a review's file brought back under its erased id goes again", async () => {
    const { project, computer, sync, switches, erase } = await erasingFirm();
    const anna = await computer(ANNA, "Anna");
    await switches([anna], { notes: false, reviews: false });
    const annas = new ReviewStore(anna.path);
    await annas.create(review());
    await sync(anna);
    const file = await annas.path(REVIEW), saved = await readFile(file, "utf8");
    await erase(anna, projectItemRecordId(project, "review", `${REVIEW}.json`));
    await writeFile(file, saved);
    await sync(anna);
    expect(await reviewFiles(anna)).toEqual([]);
  });
});

describe("project items when the server's run ends", () => {
  test("a pass stops at the next project: the projects after it, and the erased files' queue, wait for the next start", async () => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-items-run-"));
    cleanups.push(async () => { await closeBackOfficeStoreForTests(config); await rm(root, { recursive: true, force: true }); });
    const config = backOfficeTestConfig(root);
    const run = new AbortController();
    const reached: string[] = [];
    const project = (id: string, then?: () => void): WorkspaceInfo => ({ id, name: id, preset: "starter", workspaceType: "local",
      get path() { reached.push(id); then?.(); return join(root, id); } });
    // The run ends while the first project passes.
    config.workspaces = [project("first", () => run.abort()), project("second")];
    await syncProjectItemRecords(config, { signal: run.signal });
    expect(reached.includes("first")).toBe(true);
    expect(reached.includes("second")).toBe(false);
    // Ended while the last project passes: the erased files' queue is not walked after it.
    const last = new AbortController();
    reached.length = 0;
    let readAfterEnd = 0;
    config.workspaces = [project("one", () => { if (last.signal.aborted) readAfterEnd += 1; }), project("two", () => last.abort())];
    await syncProjectItemRecords(config, { signal: last.signal });
    expect(reached.includes("two")).toBe(true);
    expect(readAfterEnd).toBe(0);
  });
});

describe("project items while a project's storage moves", () => {
  test("the pass leaves the project alone, and passes it by itself once the move lets go", async () => {
    const { firm, project, computer, sync, round, pass } = await itemsFirm();
    const anna = await computer(ANNA, "Anna");
    await sync(anna);
    await writeNote(anna, "# Termin\n\nDer Mandant kommt am Montag.\n");
    const recorded = async () => (await taskStore(anna.config)).records.raw(FIRM_ORG, noteId(project)) !== null;
    await whileProjectStorageMoves([anna.path], async () => {
      await pass(anna);
      await settleSyncWork(anna.config);
      expect(await recorded()).toBe(false);
    });
    // No round asks for it: the pass the move held back comes by itself.
    for (let wait = 0; wait < 150 && !await recorded(); wait++) await new Promise((done) => setTimeout(done, 20));
    expect(await recorded()).toBe(true);
    await round(anna);
    expect(firm.records.get(noteId(project))?.values).toMatchObject({ name: "Termin", project, itemKey: NOTE });
  });
});
