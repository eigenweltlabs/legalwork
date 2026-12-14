import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { projectItemRecordId } from "./back-office/schema.js";
import type { BackOfficeStore } from "./back-office/store.js";
import { syncExcluded } from "./project-file-sync.js";
import { REVIEW_SYNC_PREFIX } from "./project-review-sync.js";
import type { SqliteHandle } from "./runtime-db.js";

/**
 * An erased note, Tabular Review or earlier run of a layout 2 project (docs/back-office.md, "Erase"). In the erase's
 * transaction (BackOfficeStore.onErase, also for a tombstone or a refusal from the firm) what the database keeps of
 * it goes: its rows, the bases its files were merged against, the copy kept in `local`. Its files go after, at the
 * project's next pass (project_item_erased holds them until then, so a stop in between finishes at the next start).
 *
 * Only an item this computer held as the erased one loses its files: one the firm had acknowledged here, or any in
 * this computer's own directory. A note file under an erased note's name that is new here keeps its text and gets
 * the next free name (renameErasedNotes); a review's or run's file under an erased id is always the erased one.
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

/** Every file of `name` in the project's sync trash (one folder per round), as `match` says. */
async function trashed(root: string, match: (name: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, item.name);
      if (item.isDirectory()) await walk(path);
      else if (match(item.name)) found.push(path);
    }
  };
  await walk(join(root, ".legalwork", "sync-trash"));
  return found;
}

/** The files of the project's erased items still here: the note (with its sync copies), or the review with its earlier runs. */
export async function removeErasedFiles(db: SqliteHandle, root: string, projectId: string) {
  tables(db);
  for (const row of db.all("SELECT scope, record_id, kind, item_key FROM project_item_erased WHERE project_id = ?", [projectId])) {
    const key = String(row.item_key), paths: string[] = [];
    if (row.kind === "note") {
      const same = (name: string) => nameKey(name) === nameKey(key);
      for (const name of await readdir(join(root, "Notes")).catch(() => [])) if (same(name)) paths.push(join(root, "Notes", name));
      paths.push(...await trashed(root, same));
      for (const conflict of db.all("SELECT path, copy_path FROM project_conflicts WHERE project_id = ?", [projectId])) {
        if (!same(String(conflict.path))) continue;
        paths.push(join(root, "Notes", ...String(conflict.copy_path).split("/")));
        db.run("DELETE FROM project_conflicts WHERE project_id = ? AND copy_path = ?", [projectId, String(conflict.copy_path)]);
      }
    } else {
      const name = key.split("/").pop() ?? key, review = `${key.slice(0, 36)}-`;
      const same = (file: string) => file === name || (row.kind === "review" && file.startsWith(review));
      paths.push(join(reviewsFolder(root), ...key.split("/")), ...await trashed(root, same));
      if (row.kind === "review") for (const file of await readdir(join(reviewsFolder(root), "history")).catch(() => [])) if (file.startsWith(review)) paths.push(join(reviewsFolder(root), "history", file));
    }
    for (const path of paths) await rm(path, { force: true });
    db.run("DELETE FROM project_item_erased WHERE scope = ? AND record_id = ?", [String(row.scope), String(row.record_id)]);
  }
}

const noteFiles = async (folder: string) =>
  (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(item => item.isFile() && isNote(item.name)).map(item => item.name);
/** The names of files here and of the project's notes this computer has heard of, which another computer may have as files already. */
function takenNames(records: BackOfficeStore, projectId: string, files: string[]) {
  const known = records.db.all("SELECT json_extract(data, '$.values.itemKey') AS name FROM bo_records WHERE object_id = 'notes' AND json_extract(data, '$.values.project') = ?", [projectId]);
  return new Set([...files, ...known.flatMap(row => typeof row.name === "string" ? [row.name] : [])].map(nameKey));
}
/** `name`, or when an erased note had it, the next name past `taken` and erased notes: `<name> (2).md`, `(3)`… */
function freeName(records: BackOfficeStore, projectId: string, name: string, taken: Set<string>) {
  const erased = (other: string) => records.erasedAnywhere(projectItemRecordId(projectId, "note", other));
  if (!erased(name)) return name;
  const stem = name.replace(/\.md$/i, "");
  let next = "";
  for (let index = 2; !next || taken.has(nameKey(next)) || erased(next); index++) next = `${stem} (${index}).md`;
  return next;
}

/** A note made in the app (`Notes/<name>.md` of a layout 2 project) under an erased note's name: the name it gets instead. */
export async function newNoteName(records: BackOfficeStore, root: string, projectId: string, name: string): Promise<string> {
  if (!isNote(name)) return name;
  const folder = join(root, "Notes");
  return freeName(records, projectId, name, takenNames(records, projectId, await noteFiles(folder)));
}

/**
 * A note file under an erased note's name that this computer did not hold as that note (made here after the erase,
 * dropped in, brought back by a cloud or shared folder) is a new note: it takes the next free name, the same on
 * every computer (`<name> (2).md`, `(3)`…, past the names of files here, of the project's notes and of erased notes), and syncs as that.
 * A review's or run's file under an erased id is the erased one: it goes. The renames are kept for the sync status.
 */
export async function settleErasedFiles(records: BackOfficeStore, root: string, projectId: string): Promise<void> {
  tables(records.db);
  await removeErasedFiles(records.db, root, projectId);
  const folder = join(root, "Notes"), files = await noteFiles(folder), taken = takenNames(records, projectId, files);
  for (const name of files) {
    const next = freeName(records, projectId, name, taken);
    if (next === name) continue;
    await rename(join(folder, name), join(folder, next));
    taken.add(nameKey(next));
    records.db.run("INSERT OR REPLACE INTO project_item_renames (project_id, from_name, to_name, at) VALUES (?, ?, ?, ?)", [projectId, name, next, Date.now()]);
  }
  const reviews = reviewsFolder(root);
  for (const [dir, prefix] of [[reviews, ""], [join(reviews, "history"), "history/"]]) {
    for (const file of await readdir(dir).catch(() => [])) {
      const live = /^[0-9a-f-]{36}\.json$/.test(file), run = /^[0-9a-f-]{36}-[0-9a-f-]{36}\.json$/.test(file);
      if (!(prefix ? run : live)) continue;
      const gone = records.erasedAnywhere(projectItemRecordId(projectId, "review", `${file.slice(0, 36)}.json`))
        || (run && records.erasedAnywhere(projectItemRecordId(projectId, "run", `history/${file}`)));
      if (gone) await rm(join(dir, file), { force: true });
    }
  }
}

/** The notes renamed this week because an erased note had their name. */
export function erasedNameRenames(db: SqliteHandle, projectId: string, now = Date.now()): { from: string; to: string }[] {
  tables(db);
  return db.all("SELECT from_name, to_name FROM project_item_renames WHERE project_id = ? AND at > ? ORDER BY at", [projectId, now - RENAME_SHOWN_MS])
    .map(row => ({ from: String(row.from_name), to: String(row.to_name) }));
}
