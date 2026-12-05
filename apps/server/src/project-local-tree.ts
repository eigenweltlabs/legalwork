import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";

import { syncExcluded, walkLocal, type LocalEntry } from "./project-file-sync.js";

/** Walked whole at least this often, should the watcher have missed something. */
const FULL_WALK_MS = 10 * 60_000;
/** How long a write sync made itself is recognised when the watcher reports it. */
const OWN_WRITE_MS = 10_000;

type Stamp = { size: number; mtimeMs: number };

/**
 * A synced project folder's files, kept between rounds and brought up to date
 * from the paths the folder watcher reports, instead of a walk of the whole
 * folder every round. It is walked whole the first time, whenever the watcher
 * lost track (an event without a name, a watcher that failed or started
 * anew), and every ten minutes as a safety net.
 *
 * It also keeps each file's hash while its size and time stay the same (a
 * file is read once, not once per round), and what sync itself just wrote
 * here: the watcher reports those writes too, and they are not changes to
 * send back.
 */
export class LocalTree {
  private files = new Map<string, LocalEntry>();
  private hashes = new Map<string, Stamp & { sha256: string }>();
  private dirty = new Set<string>();
  private whole = true;
  private walkedAt = 0;
  private changes = 0;
  private own = new Map<string, { after: Stamp | null; until: number }>();

  constructor(readonly root: string) {}

  /** The watcher saw `name` (relative to the root, as the system spells it) change; null: it could not say what. */
  changed(name: string | null): void {
    this.changes += 1;
    const raw = name?.split(/[\\/]/).filter(Boolean).join("/") ?? "";
    if (raw) this.dirty.add(raw);
    else this.whole = true;
  }

  /** The watcher stopped, failed or started anew: what happened meanwhile is unknown. */
  lost(): void {
    this.changes += 1;
    this.whole = true;
  }

  /** Moves whenever the folder may have changed since it was last read: equal means nothing to look at. */
  get version(): number {
    return this.changes;
  }

  /**
   * Every file of the folder now (without what never syncs). `walk`: walk it
   * whole now, whatever the watcher said (a round someone asked for directly
   * must see a change the watcher has not reported yet).
   */
  async entries(walk = false): Promise<LocalEntry[]> {
    if (walk || this.whole || Date.now() - this.walkedAt > FULL_WALK_MS) {
      const started = Date.now();
      this.whole = false;
      this.changes += 1;
      this.dirty.clear();
      this.files = new Map((await walkLocal(this.root)).map((entry) => [entry.path, entry]));
      this.walkedAt = started;
    } else {
      const changed = [...this.dirty];
      this.dirty.clear();
      for (const raw of changed) await this.refresh(raw);
    }
    for (const path of this.hashes.keys()) if (!this.files.has(path)) this.hashes.delete(path);
    return [...this.files.values()];
  }

  private async refresh(raw: string): Promise<void> {
    const segments = raw.split("/");
    if (segments.some(syncExcluded)) return;
    const path = raw.normalize("NFC");
    const abs = join(this.root, ...segments);
    const info = await lstat(abs).catch(() => null);
    if (info?.isFile()) {
      this.files.set(path, { path, abs, size: info.size, mtimeMs: info.mtimeMs });
      return;
    }
    // Gone, or a folder (moved in, renamed): everything that was below it goes, and what is there now comes back.
    this.files.delete(path);
    const prefix = `${path}/`;
    for (const key of this.files.keys()) if (key.startsWith(prefix)) this.files.delete(key);
    if (info?.isDirectory()) for (const entry of await walkLocal(this.root, abs)) this.files.set(entry.path, entry);
  }

  /** The hash of this file as it is now, if it was read before at this size and time. */
  knownHash(file: LocalEntry): string | undefined {
    const known = this.hashes.get(file.path);
    return known && known.size === file.size && known.mtimeMs === file.mtimeMs ? known.sha256 : undefined;
  }

  rememberHash(file: LocalEntry, sha256: string): void {
    this.hashes.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, sha256 });
  }

  /** Sync itself wrote, moved or removed this file here (null: it is gone now). */
  wrote(path: string, after: Stamp | null): void {
    const now = Date.now();
    if (this.own.size > 1_000) for (const [key, entry] of this.own) if (entry.until < now) this.own.delete(key);
    this.own.set(path, { after: after && { size: after.size, mtimeMs: after.mtimeMs }, until: now + OWN_WRITE_MS });
  }

  /**
   * Whether what the watcher reported is only sync's own write: the file is
   * exactly as sync left it, or a folder sync made or emptied for its files.
   */
  async ownWrite(name: string): Promise<boolean> {
    const raw = name.split(/[\\/]/).filter(Boolean).join("/");
    const path = raw.normalize("NFC");
    const now = Date.now();
    const own = this.own.get(path);
    const info = await stat(join(this.root, ...raw.split("/"))).catch(() => null);
    if (own && own.until >= now) {
      if (own.after === null) return info === null;
      return info !== null && info.isFile() && info.size === own.after.size && info.mtimeMs === own.after.mtimeMs;
    }
    // A folder sync made or emptied along with its files.
    if (info !== null && !info.isDirectory()) return false;
    const prefix = `${path}/`;
    for (const [key, entry] of this.own) if (entry.until >= now && key.startsWith(prefix)) return true;
    return false;
  }
}
