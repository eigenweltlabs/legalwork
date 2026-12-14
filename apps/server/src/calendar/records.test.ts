import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CalendarItem } from "@legalwork/types/calendar";
import { scheduleOrgPolicySync } from "../org-policy.js";
import { ensureProjectId } from "../project-store.js";
import { PROJECT_SYNC_SCHEMA } from "../project-sync-store.js";
import type { SqliteHandle } from "../runtime-db.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { backOfficeTestConfig } from "../back-office/config.test-support.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../back-office/store.js";
import { ownBackOfficeType, writeOwnTypeDirectory } from "../back-office/own-type-move.test-support.js";
import { BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeRecord } from "../back-office/schema.js";
import { fakeFirm, FIRM_ORG, type Computer } from "../task-records.test-support.js";
import { itemCalendar } from "./ical.js";
import { syncCalendarRecords } from "./records.js";
import { endSyncRun, openSyncRun, settleSyncWork } from "../sync-work.js";
import { calendarStore } from "./store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const WS = "akte";

/** A firm with a project both computers have as `akte`, its calendar shared unless `calendar: false`. */
async function calendarFirm() {
  const made = await fakeFirm();
  cleanups.push(made.close);
  const project = randomUUID();
  made.firm.write(project, "projects", { name: "Akte Müller" });
  const link = (db: Database, calendar = true) => {
    for (const statement of PROJECT_SYNC_SCHEMA) db.exec(statement);
    db.run("INSERT OR REPLACE INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'member', ?, 1, 'active', 0, 0)",
      [WS, project, FIRM_ORG, JSON.stringify({ scope: { calendar } })]);
  };
  const computer = async (userId: string, options: { calendar?: boolean; before?: (db: Database) => void } = {}) => {
    const made_ = await made.computer(userId, userId, { before: (db) => { link(db, options.calendar); options.before?.(db); } });
    const path = join(made_.root, "Akte");
    await mkdir(path);
    await ensureProjectId(path, project);
    made_.config.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
    return made_;
  };
  const sync = async (computer: Computer) => {
    await made.sync(computer);
    await syncCalendarRecords(computer.config, { complete: true });
    return calendarStore(computer.config);
  };
  return { ...made, project, computer, sync };
}

describe("calendar entries: the firm's directory", () => {
  test("an entry made on one computer reaches a colleague's, and a change comes back", async () => {
    const { firm, project, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna"), ben = await computer("user_ben");
    await sync(anna); await sync(ben);
    const calendar = await calendarStore(anna.config);
    expect(calendar.scope).toBe(FIRM_ORG);
    const entry = calendar.create(WS, { title: "Frist Klageerwiderung", start: "2026-12-20", sessionIds: ["ses_anna"], attachmentPaths: ["Schriftsatz.pdf"] });
    await sync(anna);
    expect(firm.records.get(entry.id)?.values).toMatchObject({ name: "Frist Klageerwiderung", project, day: "2026-12-20", attachmentPaths: "Schriftsatz.pdf" });
    const theirs = (await sync(ben)).get(WS, entry.id);
    expect(theirs).toMatchObject({ title: "Frist Klageerwiderung", start: "2026-12-20", attachmentPaths: ["Schriftsatz.pdf"], sessionIds: [] });
    (await calendarStore(ben.config)).patch(WS, entry.id, { revision: theirs.revision, title: "Frist verlängert" });
    await sync(ben);
    expect((await sync(anna)).get(WS, entry.id)).toMatchObject({ title: "Frist verlängert", sessionIds: ["ses_anna"] });
  });

  test("when this computer's own type under the id calendarEntries could not get a new ID, none of its records moves into the firm", async () => {
    const { firm, project, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna");
    const records = await backOfficeStore(anna.config), ten = defaultBackOfficeModel(10), at = new Date(0).toISOString();
    const mine = BackOfficeRecordSchema.parse({ id: randomUUID(), objectId: "calendarEntries", revision: 1, schemaRevision: ten.revision, ownerId: "local",
      values: { name: "Meine Liste", project, start: "2026-12-20", ical: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n" }, createdAt: at, updatedAt: at, archivedAt: null });
    records.transaction(() => {
      records.db.run("INSERT OR REPLACE INTO bo_models VALUES('local',?)", [JSON.stringify({ ...ten, objects: [...ten.objects, ownBackOfficeType("calendarEntries", "Mine")] })]);
      records.db.run("INSERT INTO bo_records VALUES('local',?,?,?)", [mine.id, mine.objectId, JSON.stringify(mine)]);
    }, { action: "test.seed" });
    // The move to a new ID fails: the model stays blocked.
    records.db.exec("CREATE TEMP TRIGGER fail_move BEFORE INSERT ON bo_records WHEN NEW.object_id LIKE 'custom_%' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(records.model("local").objects.find(object => object.id === "calendarEntries")?.plural).toBe("Mine");
      await sync(anna);
      const calendar = await sync(anna);
      expect(calendar.scope).toBe(FIRM_ORG);
      expect(calendar.adoptLocal()).toBe(0);
      expect(firm.records.get(mine.id)).toBeUndefined();
      expect(records.raw("local", mine.id)).toMatchObject({ objectId: "calendarEntries", values: mine.values });
    } finally { warn.mockRestore(); }
  });

  test("a computer without a model of its own gets none from moving its entries into the firm", async () => {
    const { computer, sync } = await calendarFirm();
    const calendar = await sync(await computer("user_anna"));
    expect(calendar.scope).toBe(FIRM_ORG);
    expect(calendar.adoptLocal()).toBe(0);
    expect(calendar.records.db.get("SELECT 1 FROM bo_models WHERE scope = 'local'")).toBeUndefined();
  });

  test("with the project's calendar switch off an entry stays its creator's", async () => {
    const { firm, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna", { calendar: false }), ben = await computer("user_ben");
    await sync(anna); await sync(ben);
    const entry = (await calendarStore(anna.config)).create(WS, { title: "Nur für mich", start: "2026-12-21" });
    await sync(anna);
    expect(firm.records.get(entry.id)?.sharing).toMatchObject({ entries: [], follows: false });
    expect((await sync(ben)).list(WS)).toEqual([]);
    expect((await sync(anna)).list(WS).map(item => item.title)).toEqual(["Nur für mich"]);
  });

  test("a 2 MB iCal import goes as a file and arrives whole on a colleague's computer", async () => {
    const { firm, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna"), ben = await computer("user_ben");
    await sync(anna); await sync(ben);
    // Near the limits: 2,000,000 bytes an import, 2,000,000 characters an entry's (folded) iCal.
    const description = "Sachverhalt ".repeat(160_000);
    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:big@test\r\nDTSTAMP:20260901T000000Z\r\nDTSTART:20261222T090000Z\r\nSUMMARY:Großer Termin\r\nDESCRIPTION:${description}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    const [entry] = (await calendarStore(anna.config)).import(WS, ics, "import.ics");
    expect(entry.ical.length).toBeGreaterThan(1_900_000);
    expect(entry.description).toHaveLength(16_000);
    await sync(anna);
    expect(firm.records.get(entry.id)?.values.ical).toBeNull();
    expect(firm.files.size).toBe(1);
    const arrived = (await sync(ben)).get(WS, entry.id);
    expect(arrived.ical).toBe(entry.ical);
    expect(arrived.title).toBe("Großer Termin");
  });

  test("changed on both computers: the member keeps theirs or mine", async () => {
    const { firm, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna"), ben = await computer("user_ben");
    await sync(anna); await sync(ben);
    const entry = (await calendarStore(anna.config)).create(WS, { title: "Termin", start: "2026-12-23" });
    await sync(anna);
    const bens = await sync(ben);
    bens.patch(WS, entry.id, { revision: bens.get(WS, entry.id).revision, title: "Bens Titel" });
    const annas = await calendarStore(anna.config);
    annas.patch(WS, entry.id, { revision: annas.get(WS, entry.id).revision, title: "Annas Titel" });
    await sync(ben);
    const after = await sync(anna);
    expect(after.get(WS, entry.id).title).toBe("Annas Titel");
    expect(after.conflicts(WS).map(item => item.title)).toEqual(["Bens Titel"]);
    after.resolve(WS, entry.id, after.get(WS, entry.id).revision, "mine");
    await sync(anna);
    expect(firm.records.get(entry.id)?.values.name).toBe("Annas Titel");
    expect((await sync(ben)).get(WS, entry.id).title).toBe("Annas Titel");
  });
});

describe("calendar entries: while sync is unavailable", () => {
  test("the entries stay listed and editable here, and rejoin the firm's directory", async () => {
    const { firm, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna");
    await sync(anna);
    const entry = (await calendarStore(anna.config)).create(WS, { title: "Vor der Pause", start: "2026-12-24" });
    await sync(anna);
    firm.allowSync(false);
    await scheduleOrgPolicySync(anna.config, { force: true });
    const held = await sync(anna);
    expect(held.scope).toBe("local");
    expect(held.list(WS).map(item => item.title)).toEqual(["Vor der Pause"]);
    held.patch(WS, entry.id, { revision: held.get(WS, entry.id).revision, title: "In der Pause geändert" });
    firm.allowSync(true);
    await scheduleOrgPolicySync(anna.config, { force: true });
    for (let round = 0; round < 3; round += 1) await sync(anna);
    const back = await calendarStore(anna.config);
    expect(back.scope).toBe(FIRM_ORG);
    expect(firm.records.get(entry.id)?.values.name).toBe("In der Pause geändert");
    expect(back.list(WS).map(item => item.title)).toEqual(["In der Pause geändert"]);
    expect(back.conflicts(WS)).toEqual([]);
    expect(back.records.raw("local", entry.id)).toBeNull();
  });
});

describe("calendar entries of the old calendar tables", () => {
  const NEVER = "55555555-5555-4555-8555-555555555551", CLEAN = "55555555-5555-4555-8555-555555555552";
  const DIRTY = "55555555-5555-4555-8555-555555555553", KEPT = "55555555-5555-4555-8555-555555555554";
  const item = (id: string, title: string): CalendarItem => {
    const at = "2026-11-01T10:00:00.000Z";
    const value: CalendarItem = { id, uid: `${id}@legalwork`, projectId: WS, kind: "deadline", title, description: "", start: "2026-12-28", end: null,
      timeZone: "Europe/Berlin", status: "active", verified: false, assigneeUserId: null, taskIds: [], attachmentPaths: [], sessionIds: ["ses_old"],
      reminders: [1440], provenance: { kind: "manual", source: "", reason: "" }, ical: "", revision: 3, createdAt: at, updatedAt: at, deletedAt: null };
    return { ...value, ical: itemCalendar(value) };
  };
  const oldTables = (db: Database) => {
    db.exec(`CREATE TABLE calendar_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, uid TEXT NOT NULL, data TEXT NOT NULL,
      remote_revision INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1, replica INTEGER NOT NULL DEFAULT 0, UNIQUE(project_id, uid));
      CREATE TABLE calendar_conflicts (item_id TEXT PRIMARY KEY, remote TEXT NOT NULL);`);
    const insert = (entry: CalendarItem, remote: number, dirty: number, replica: number) =>
      db.run("INSERT INTO calendar_items VALUES (?, ?, ?, ?, ?, ?, ?)", [entry.id, WS, entry.uid, JSON.stringify(entry), remote, dirty, replica]);
    insert(item(NEVER, "Nie gesendet"), 0, 1, 0);
    insert(item(CLEAN, "Abgeglichen"), 3, 0, 1);
    insert(item(DIRTY, "Hier geändert"), 3, 1, 0);
    insert(item(KEPT, "Mein Konflikt"), 3, 1, 0);
    db.run("INSERT INTO calendar_conflicts VALUES (?, ?)", [KEPT, JSON.stringify(item(KEPT, "Ihr alter Stand"))]);
  };

  test("never sent, synced, changed here with a newer firm copy, and a kept conflict: nothing lost, nothing twice", async () => {
    const { firm, project, computer, sync } = await calendarFirm();
    // The firm's backfill made records of what it had (same ids).
    const record = (id: string, name: string) => {
      const entry = { ...item(id, name), sessionIds: [] };
      firm.write(id, "calendarEntries", { name, kind: "Deadline", status: "Active", start: entry.start, day: entry.start, timeZone: entry.timeZone, verified: false,
        project, reminders: ["1440"], provenance: "Manual", uid: entry.uid, ical: entry.ical });
    };
    record(CLEAN, "Abgeglichen");
    record(DIRTY, "An der Kanzlei geändert");
    record(KEPT, "Ihr neuer Stand");
    const anna = await computer("user_anna", { before: oldTables });
    // Before the first round the old entries are listed already.
    expect((await calendarStore(anna.config)).list(WS).map(entry => entry.id).sort()).toEqual([NEVER, CLEAN, DIRTY, KEPT].sort());
    for (let round = 0; round < 3; round += 1) await sync(anna);
    const calendar = await calendarStore(anna.config);
    expect(calendar.list(WS).map(entry => [entry.id, entry.title]).sort()).toEqual([
      [NEVER, "Nie gesendet"], [CLEAN, "Abgeglichen"], [DIRTY, "Hier geändert"], [KEPT, "Mein Konflikt"],
    ].sort());
    expect(calendar.conflicts(WS).map(entry => entry.title).sort()).toEqual(["An der Kanzlei geändert", "Ihr neuer Stand"]);
    expect(firm.records.get(NEVER)?.values.name).toBe("Nie gesendet");
    expect(firm.records.get(CLEAN)?.revision).toBe(1);
    expect(calendar.get(WS, NEVER).sessionIds).toEqual(["ses_old"]);
    expect(calendar.records.db.all("SELECT id FROM bo_records WHERE scope = 'local' AND object_id = 'calendarEntries'")).toEqual([]);
    // The old tables are as they were.
    expect(calendar.records.db.get("SELECT COUNT(1) AS n FROM calendar_items")?.n).toBe(4);
    expect(calendar.records.db.get("SELECT COUNT(1) AS n FROM calendar_conflicts")?.n).toBe(1);
  });

  test("this computer's own type under the id calendarEntries at 10 gets a new ID first: the old entries become LegalWork's, nothing goes into the user's type", async () => {
    const { computer } = await calendarFirm();
    const own: BackOfficeRecord[] = [];
    const anna = await computer("user_anna", { before: db => { oldTables(db); own.push(writeOwnTypeDirectory(db, 10, "calendarEntries")); } });
    const calendar = await calendarStore(anna.config), db = calendar.records.db;
    const [move] = calendar.records.objectMoves("local"), [mine] = own;
    expect(move?.fromId).toBe("calendarEntries");
    expect(calendar.list(WS).map(entry => entry.id).sort()).toEqual([NEVER, CLEAN, DIRTY, KEPT].sort());
    expect(db.all("SELECT id FROM bo_records WHERE scope = 'local' AND object_id = ?", [move?.toId ?? ""])).toEqual([{ id: mine.id }]);
    expect(calendar.records.raw("local", mine.id)?.values).toEqual(mine.values);
  });

  test("an interrupted or repeated migration adds nothing", async () => {
    const { computer } = await calendarFirm();
    const anna = await computer("user_anna", { before: oldTables });
    const calendar = await calendarStore(anna.config), db = calendar.records.db;
    const count = () => db.get("SELECT COUNT(1) AS n FROM bo_records WHERE object_id = 'calendarEntries'")?.n;
    expect(count()).toBe(4);
    // As if it stopped before recording any entry as done: the next run finds the records and only marks them.
    db.run("DELETE FROM calendar_record_migration");
    const { CalendarStore } = await import("./store.js");
    await CalendarStore.open(String(db.get("PRAGMA database_list")?.file), calendar.tasks);
    expect(count()).toBe(4);
    expect(db.get("SELECT COUNT(1) AS n FROM calendar_record_migration")?.n).toBe(4);
    expect(db.get("SELECT COUNT(1) AS n FROM calendar_firm_copies")?.n).toBe(4);
  });
});

describe("deadline links of the old link table", () => {
  const link = (db: SqliteHandle, account: string, sourceId: string, recordId: string, stamp: string | null, present = 1) => db.run(
    "INSERT INTO native_directory_links(account,kind,sourceId,projectKey,recordId,present,stamp) VALUES(?,'deadline',?,?,?,?,?)", [account, sourceId, WS, recordId, present, stamp]);

  test("on this computer every one goes into the link fields once; a link to a type without a field stays behind", async () => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-deadline-link-migration-"));
    const config = backOfficeTestConfig(root);
    cleanups.push(async () => { await closeBackOfficeStoreForTests(config); await rm(root, { recursive: true, force: true }); });
    const calendar = await calendarStore(config), db = calendar.records.db;
    expect(calendar.scope).toBe("local");
    const record = (objectId: string, name: string) => calendar.records.saveRecord("local", calendar.tasks.directoryActor, { objectId, revision: 0, values: { name } }).id;
    const matter = record("matters", "Acme ./. Beta"), company = record("companies", "Beta GmbH"), fee = record("feeAgreements", "Pauschale");
    const deadline = calendar.create(WS, { title: "Klageerwiderung", start: "2026-12-20" });
    for (const id of [matter, company, fee]) link(db, "local", deadline.id, id, null);
    link(db, "local", deadline.id, randomUUID(), null, 0);
    expect(calendar.migrateLinks()).toBe(1);
    const values = () => calendar.records.raw("local", deadline.id)?.values;
    expect(values()).toMatchObject({ matters: [matter], companies: [company], name: "Klageerwiderung", day: "2026-12-20" });
    expect(Object.values(values() ?? {}).flat()).not.toContain(fee);
    // Unlinked since: a second run changes nothing, and the old rows stay.
    calendar.linkRecords(deadline.id, [], [matter]);
    const revision = calendar.records.raw("local", deadline.id)?.revision;
    expect(calendar.migrateLinks()).toBe(0);
    expect(calendar.records.raw("local", deadline.id)).toMatchObject({ revision, values: { matters: [], companies: [company] } });
    expect(db.get("SELECT COUNT(1) AS n FROM native_directory_links WHERE kind = 'deadline'")?.n).toBe(4);
  });

  test("in the firm's directory only the links never sent; the firm carries over the others", async () => {
    const { firm, computer, sync } = await calendarFirm();
    const matter = randomUUID(), person = randomUUID();
    firm.write(matter, "matters", { name: "Acme ./. Beta" });
    firm.write(person, "people", { name: "Erika Muster" });
    const anna = await computer("user_anna");
    await sync(anna);
    const calendar = await calendarStore(anna.config), db = calendar.records.db;
    const deadline = calendar.create(WS, { title: "Klageerwiderung", start: "2026-12-20" });
    await sync(anna);
    const principal = String(calendar.records.connectedPrincipalKey());
    link(db, principal, deadline.id, matter, "unsent-stamp");
    link(db, principal, deadline.id, person, null);
    link(db, "local", deadline.id, person, null);
    await sync(anna);
    expect(calendar.records.raw(FIRM_ORG, deadline.id)?.values.matters).toEqual([matter]);
    await sync(anna);
    expect(firm.records.get(deadline.id)?.values.matters).toEqual([matter]);
    expect(firm.records.get(deadline.id)?.values.people ?? []).toEqual([]);
    const revision = firm.records.get(deadline.id)?.revision;
    await sync(anna);
    expect(firm.records.get(deadline.id)?.revision).toBe(revision);
  });
});

describe("calendar entries: when the server's run ends", () => {
  test("the iCal files still to come stop at the next one; the next start brings them", async () => {
    const { firm, computer, sync } = await calendarFirm();
    const anna = await computer("user_anna"), ben = await computer("user_ben");
    await sync(anna); await sync(ben);
    const big = (uid: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}@test\r\nDTSTAMP:20260901T000000Z\r\nDTSTART:20261222T090000Z\r\nSUMMARY:Termin ${uid}\r\nDESCRIPTION:${"Sachverhalt ".repeat(160_000)}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    const store = await calendarStore(anna.config);
    store.import(WS, big("eins"), "eins.ics");
    store.import(WS, big("zwei"), "zwei.ics");
    await sync(anna);
    expect(firm.files.size).toBe(2);
    openSyncRun(ben.config);
    const answer = firm.answer.bind(firm);
    firm.answer = async (url, init, userId) => {
      const answered = await answer(url, init, userId);
      // The run ends while the first file comes.
      if (url.pathname.startsWith("/files/") && (init?.method ?? "GET") === "GET") endSyncRun(ben.config);
      return answered;
    };
    await sync(ben);
    await settleSyncWork(ben.config);
    expect(firm.fileReads.length).toBe(1);
    firm.answer = answer;
    openSyncRun(ben.config);
    await sync(ben);
    // Only the one that did not come.
    expect(firm.fileReads.length).toBe(2);
    expect((await calendarStore(ben.config)).list(WS).map((entry) => entry.ical.length > 1_900_000)).toEqual([true, true]);
  });
});
