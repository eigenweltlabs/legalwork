import { constants } from "node:fs";
import { copyFile, link, readdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

import { projectItemRecordId } from "./back-office/schema.js";
import { forgetSearchText } from "./content-search.js";
import type { BackOfficeStore } from "./back-office/store.js";
import { syncExcluded } from "./project-file-sync.js";
import { REVIEW_SYNC_PREFIX } from "./project-review-sync.js";
import type { SqliteHandle } from "./runtime-db.js";

/**
 * An erased note, Tabular Review or earlier run of a layout 2 project (docs/back-office.md, "Erase"). In the erase's
 * transaction (BackOfficeStore.onErase, also for a tombstone or a refusal from the firm) what the database keeps of
 * it goes: its rows, the bases its files were merged against, the copy kept in `local`. Its files go after, right
 * after an erase here and at every pass of the project (project_item_erased holds them until they are gone, so a
 * stop in between, or a file that cannot be removed now, is done at a later pass).
 *
 * Only an item this computer held as the erased one loses its files: one the firm had acknowledged here, or any in
 * this computer's own directory. A note file under an erased note's name that is new here keeps its text and gets
 * the next free name (settleErasedFiles); a review's or run's file under an erased id is always the erased one.
 * A conflict copy is a note of its own (its own record): it stays; only the conflict's prompt goes.
 */

const SCHEMA = [
  // Files of erased items still on disk here, removed at the project's next pass.
  "CREATE TABLE IF NOT EXISTS project_item_erased (scope TEXT NOT NULL, record_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL, PRIMARY KEY (scope, record_id))",
  // Notes renamed because an erased note had their name: the project's sync status says so for a week.
  "CREATE TABLE IF NOT EXISTS project_item_renames (project_id TEXT NOT NULL, from_name TEXT NOT NULL, to_name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project_id, from_name))",
];
const RENAME_SHOWN_MS = 7 * 86_400_000;
const tables = (db: SqliteHandle) => { for (const statement of SCHEMA) db.exec(statement); };
/** As project-item-records.ts: a note is one record whatever the disk does to its name. */
const nameKey = (name: string) => name.normalize("NFC").toLowerCase();
const isNote = (name: string) => /^[^/]+\.md$/i.test(name) && !syncExcluded(name);
const reviewsFolder = (root: string) => join(root, ".opencode", "legalwork", "reviews");
const TRASH = [".legalwork", "sync-trash"];

/** What of a project's erased items is still on disk because it could not be removed or renamed yet, for the sync status. */
export type ErasedFileSkip = { path: string; reason: "erase_waiting" | "rename_waiting" };

/** In the erase's transaction: what the database keeps of an erased item of a project goes. */
export function forgetErasedItem(db: SqliteHandle, scope: string, id: string) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_item_records'")) return;
  const rows = db.all("SELECT scope, project_id, kind, item_key, confirmed_revision, confirmed_sha256 FROM project_item_records WHERE record_id = ?", [id]);
  if (!rows.length) return;
  tables(db);
  const projectId = String(rows[0].project_id), kind = String(rows[0].kind), key = String(rows[0].item_key);
  const held = scope === "local" || kind !== "note" || rows.some(row => row.scope !== "local" && (row.confirmed_revision !== null || row.confirmed_sha256 !== null));
  if (held) {
    db.run("INSERT OR IGNORE INTO project_item_erased (scope, record_id, project_id, kind, item_key) VALUES (?, ?, ?, ?, ?)", [scope, id, projectId, kind, key]);
    // Its copy kept in this computer's own directory goes with it.
    if (scope !== "local") db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
  }
  const keys = [projectId, ...rows.map(row => `items:${String(row.scope)}:${projectId}`), `items:local:${projectId}`];
  const marks = keys.map(() => "?").join(", ");
  if (kind === "note") {
    for (const base of db.all(`SELECT project_id, path_key, path FROM project_file_base WHERE project_id IN (${marks})`, keys)) {
      if (nameKey(String(base.path)) !== nameKey(key)) continue;
      for (const table of ["project_file_base", "project_file_base_text"]) db.run(`DELETE FROM ${table} WHERE project_id = ? AND path_key = ?`, [String(base.project_id), String(base.path_key)]);
    }
  } else db.run(`DELETE FROM project_review_base WHERE project_id IN (${marks}) AND path = ?`, [...keys, `${REVIEW_SYNC_PREFIX}/${key}`]);
  db.run("DELETE FROM project_item_records WHERE record_id = ?", [id]);
}

/** The files of `item` in the sync trash: only where the notes pass and the reviews pass put them (`<round>/<name>`, `<round>/.opencode/legalwork/reviews/…`). */
async function trashed(root: string, item: (dir: string) => Promise<string[]>): Promise<string[]> {
  const rounds = await readdir(join(root, ...TRASH)).catch(() => []);
  return (await Promise.all(rounds.map(round => item(join(root, ...TRASH, round))))).flat();
}
/** In `dir`, the files whose name `match` says. */
const filesIn = async (dir: string, match: (name: string) => boolean) =>
  (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isFile() && match(entry.name)).map(entry => join(dir, entry.name));

/** The files of the project's erased items still here: the note, or the review with its earlier runs, and their sync-trash copies. */
export async function removeErasedFiles(db: SqliteHandle, root: string, projectId: string): Promise<ErasedFileSkip[]> {
  tables(db);
  const waiting: ErasedFileSkip[] = [];
  for (const row of db.all("SELECT scope, record_id, kind, item_key FROM project_item_erased WHERE project_id = ?", [projectId])) {
    const key = String(row.item_key);
    let paths: string[];
    if (row.kind === "note") {
      const same = (name: string) => nameKey(name) === nameKey(key);
      paths = [...await filesIn(join(root, "Notes"), same), ...await trashed(root, dir => filesIn(dir, same))];
      // Its conflict's prompt goes; the copy is a note of its own.
      for (const conflict of db.all("SELECT path, copy_path FROM project_conflicts WHERE project_id = ?", [projectId]))
        if (same(String(conflict.path))) db.run("DELETE FROM project_conflicts WHERE project_id = ? AND copy_path = ?", [projectId, String(conflict.copy_path)]);
    } else {
      const name = key.split("/").at(-1) ?? key, runs = `${key.slice(0, 36)}-`;
      const run = (file: string) => row.kind === "review" ? file.startsWith(runs) && file.endsWith(".json") : file === name;
      const inReviews = async (folder: string) => [
        ...row.kind === "review" ? await filesIn(folder, file => file === name) : [],
        ...await filesIn(join(folder, "history"), run),
      ];
      paths = [...await inReviews(reviewsFolder(root)), ...await trashed(root, dir => inReviews(reviewsFolder(dir)))];
    }
    const failed = (await Promise.all(paths.map(path => rm(path, { force: true }).then(() => false, () => true)))).some(Boolean);
    forgetSearchText(paths);
    if (failed) waiting.push({ path: row.kind === "note" ? key : `${REVIEW_SYNC_PREFIX}/${key}`, reason: "erase_waiting" });
    else db.run("DELETE FROM project_item_erased WHERE scope = ? AND record_id = ?", [String(row.scope), String(row.record_id)]);
  }
  return waiting;
}

/** Erased items whose files still wait here, of projects no longer on this computer (`kept`: the ids of those that are): they never come back. */
export function pruneErasedFiles(db: SqliteHandle, kept: Set<string>) {
  tables(db);
  for (const row of db.all("SELECT DISTINCT project_id FROM project_item_erased"))
    if (!kept.has(String(row.project_id))) db.run("DELETE FROM project_item_erased WHERE project_id = ?", [String(row.project_id)]);
}

const noteFiles = async (folder: string) =>
  (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(item => item.isFile() && isNote(item.name)).map(item => item.name);
/** The names of files here and of the project's notes this computer has heard of, which another computer may have as files already. */
function takenNames(records: BackOfficeStore, projectId: string, files: string[]) {
  const known = records.db.all("SELECT json_extract(data, '$.values.itemKey') AS name FROM bo_records WHERE object_id = 'notes' AND json_extract(data, '$.values.project') = ?", [projectId]);
  return new Set([...files, ...known.flatMap(row => typeof row.name === "string" ? [row.name] : [])].map(nameKey));
}
const erasedNote = (records: BackOfficeStore, projectId: string, name: string) => records.erasedAnywhere(projectItemRecordId(projectId, "note", name));
/** `name`, or when an erased note had it, the next name past `taken` and erased notes: `<name> (2).md`, `(3)`… */
function freeName(records: BackOfficeStore, projectId: string, name: string, taken: Set<string>) {
  if (!erasedNote(records, projectId, name)) return name;
  const stem = name.replace(/\.md$/i, "");
  let next = "";
  for (let index = 2; !next || taken.has(nameKey(next)) || erasedNote(records, projectId, next); index++) next = `${stem} (${index}).md`;
  return next;
}

/** `from` as `to`, never over a file that is there: a link, or where links are not offered an exclusive copy, then `from` goes. */
export async function moveExclusive(from: string, to: string) {
  await link(from, to).catch(async (error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw error;
    await copyFile(from, to, constants.COPYFILE_EXCL);
  });
  // `from` cannot go: nor does its copy, so that the next pass does not make another.
  await unlink(from).catch(async (error: unknown) => {
    await unlink(to).catch(() => undefined);
    throw error;
  });
}
const exists = (error: unknown) => error instanceof Error && "code" in error && error.code === "EEXIST";

/** Where a new note under `name` goes (the note dialog): `name`, or the next free name when an erased note had it. */
export async function newNoteName(records: BackOfficeStore, root: string, projectId: string, name: string): Promise<string> {
  return isNote(name) ? freeName(records, projectId, name, takenNames(records, projectId, await noteFiles(join(root, "Notes")))) : name;
}

/**
 * Where a save from an open editor of `Notes/<name>` goes when its file is gone: `name` (not an erased note's), the name the
 * file got because an erased note had its name (it follows), or `null`: the note was erased.
 */
export function savedNoteName(records: BackOfficeStore, projectId: string, name: string): string | null {
  if (!isNote(name) || !erasedNote(records, projectId, name)) return name;
  tables(records.db);
  const renamed = records.db.get("SELECT to_name FROM project_item_renames WHERE project_id = ? AND from_name = ?", [projectId, name]);
  return renamed ? String(renamed.to_name) : null;
}

/**
 * A pass's first step for a project. The files of erased items go; a note file under an erased note's name that this
 * computer did not hold as that note (made here after the erase, dropped in, brought back by a cloud or shared folder)
 * is a new note: it takes the next free name, the same on every computer (`<name> (2).md`, `(3)`…, past the names of
 * files here, of the project's notes and of erased notes), and syncs as that. A review's or run's file under an erased
 * id is the erased one: it goes. What cannot be removed or renamed now stays, is retried at the next pass and is
 * answered for the sync status; it never syncs meanwhile (its id is erased).
 */
export async function settleErasedFiles(records: BackOfficeStore, root: string, projectId: string, now = Date.now()): Promise<ErasedFileSkip[]> {
  tables(records.db);
  records.db.run("DELETE FROM project_item_renames WHERE at <= ?", [now - RENAME_SHOWN_MS]);
  const waiting = await removeErasedFiles(records.db, root, projectId);
  const folder = join(root, "Notes"), files = await noteFiles(folder), taken = takenNames(records, projectId, files);
  for (const name of files) {
    if (!erasedNote(records, projectId, name)) continue;
    for (;;) {
      const next = freeName(records, projectId, name, taken);
      taken.add(nameKey(next));
      const moved = await moveExclusive(join(folder, name), join(folder, next)).then(() => true, (error: unknown) => exists(error) ? null : false);
      // Another file took that name meanwhile: the next one.
      if (moved === null) continue;
      if (moved) records.db.run("INSERT OR REPLACE INTO project_item_renames (project_id, from_name, to_name, at) VALUES (?, ?, ?, ?)", [projectId, name, next, now]);
      else waiting.push({ path: name, reason: "rename_waiting" });
      break;
    }
  }
  const reviews = reviewsFolder(root);
  for (const [dir, prefix] of [[reviews, ""], [join(reviews, "history"), "history/"]]) {
    for (const file of await readdir(dir).catch(() => [])) {
      const key = `${prefix}${file}`;
      if (!erasedReviewFile(records, projectId, key)) continue;
      if (await rm(join(dir, file), { force: true }).then(() => false, () => true)) waiting.push({ path: `${REVIEW_SYNC_PREFIX}/${key}`, reason: "erase_waiting" });
    }
  }
  return waiting;
}

/** Whether a file of the reviews folder (`<id>.json`, `history/<id>-<run>.json`) is of an erased review or run: it never syncs. */
export function erasedReviewFile(records: BackOfficeStore, projectId: string, key: string): boolean {
  const live = /^[0-9a-f-]{36}\.json$/.test(key), run = /^history\/[0-9a-f-]{36}-[0-9a-f-]{36}\.json$/.test(key);
  if (!live && !run) return false;
  const review = (run ? key.slice("history/".length) : key).slice(0, 36);
  return records.erasedAnywhere(projectItemRecordId(projectId, "review", `${review}.json`)) || (run && records.erasedAnywhere(projectItemRecordId(projectId, "run", key)));
}

/** The notes renamed this week because an erased note had their name. */
export function erasedNameRenames(db: SqliteHandle, projectId: string, now = Date.now()): { from: string; to: string }[] {
  tables(db);
  return db.all("SELECT from_name, to_name FROM project_item_renames WHERE project_id = ? AND at > ? ORDER BY at", [projectId, now - RENAME_SHOWN_MS])
    .map(row => ({ from: String(row.from_name), to: String(row.to_name) }));
}
