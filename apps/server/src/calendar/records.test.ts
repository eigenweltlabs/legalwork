import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CalendarItem } from "@legalwork/types/calendar";
import { scheduleOrgPolicySync } from "../org-policy.js";
import { ensureProjectId } from "../project-store.js";
import { PROJECT_SYNC_SCHEMA } from "../project-sync-store.js";
import { fakeFirm, FIRM_ORG, type Computer } from "../task-records.test-support.js";
import { itemCalendar } from "./ical.js";
import { syncCalendarRecords } from "./records.js";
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
      firm.write(id, "calendarEntries", { name, kind: "deadline", status: "active", start: entry.start, day: entry.start, timeZone: entry.timeZone, verified: false,
        project, reminders: ["1440"], provenance: "manual", uid: entry.uid, ical: entry.ical });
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
