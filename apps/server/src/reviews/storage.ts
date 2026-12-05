import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { SavedReviewSchema, ReviewSettingsSchema, type SavedReview, type ReviewSettings } from "./schema.js";

const locks = new Map<string, Promise<unknown>>();
export async function serialized<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(action);
  locks.set(key, next);
  try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
}
export function missing(error: unknown) { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
export function within(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}
const sharingViolation = (error: unknown) => error instanceof Error && "code" in error && (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY");
/**
 * Windows refuses to replace a file while any process has it open (EPERM/EACCES/EBUSY), for example a
 * virus scanner, an indexer or the sync of the project folder. Such opens are short: retry for about 2 s.
 */
export async function renameReplacing(from: string, to: string, attempts = 12) {
  for (let attempt = 1; ; attempt++) {
    try { return await rename(from, to); }
    catch (error) {
      if (!sharingViolation(error) || attempt >= attempts) { await rm(from, { force: true }).catch(() => undefined); throw error; }
      await new Promise(resolve => setTimeout(resolve, Math.min(400, 10 * 2 ** attempt)));
    }
  }
}
export async function atomicJson(path: string, data: unknown) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  await renameReplacing(tmp, path);
}
export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  // On Linux, Bun's realpath(file) can report " (deleted)" when an atomic
  // save replaces the file. Check the stable parent and final link separately.
  const directory = dirname(path);
  const file = await lstat(path);
  if (file.isSymbolicLink() || await realpath(directory) !== directory) throw new ApiError(403, "review_path", "Review storage must not use symbolic links.");
  if (file.size > 64 * 1024 * 1024) throw new ApiError(413, "review_size", "Review storage exceeds the size limit.");
  return schema.parse(JSON.parse(await readFile(path, "utf8")));
}
const parsedReviews = new Map<string, { mtimeMs: number; size: number; review: SavedReview }>();
async function remember(path: string, review: SavedReview) {
  // Stat right after the write or read; a later change by another process changes size or time.
  try {
    const file = await lstat(path);
    if (parsedReviews.size >= 64 && !parsedReviews.has(path)) parsedReviews.delete(parsedReviews.keys().next().value!);
    parsedReviews.set(path, { mtimeMs: file.mtimeMs, size: file.size, review });
  } catch { parsedReviews.delete(path); }
}
export class ReviewStore {
  constructor(readonly workspace: string) {}
  async directory() {
    const root = await realpath(this.workspace);
    let directory = root;
    for (const segment of [".opencode", "legalwork", "reviews"]) {
      directory = join(directory, segment);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!within(root, await realpath(directory))) throw new ApiError(403, "review_path", "Review storage is outside the project.");
    }
    return directory;
  }
  async path(id: string) { return join(await this.directory(), `${z.string().uuid().parse(id)}.json`); }
  /**
   * Reads wait for a running write of the same review: on Windows an open reader makes the write's
   * replace fail. The last parsed review is kept per file and reused while the file is unchanged, so
   * the 1 s update poll does not read and validate the whole review each time.
   */
  async read(id: string) {
    const path = await this.path(id);
    return serialized(path, () => this.readUnlocked(id, path));
  }
  private async readUnlocked(id: string, path?: string) {
    path ??= await this.path(id);
    try {
      const file = await lstat(path), cached = parsedReviews.get(path);
      if (cached && !file.isSymbolicLink() && cached.mtimeMs === file.mtimeMs && cached.size === file.size) return structuredClone(cached.review);
      const review = await readJson(path, SavedReviewSchema);
      await remember(path, review);
      return structuredClone(review);
    }
    catch (error) { if (missing(error)) throw new ApiError(404, "review_not_found", "Review not found in this project."); throw error; }
  }
  private async write(path: string, review: SavedReview) {
    const valid = SavedReviewSchema.parse(review);
    await atomicJson(path, valid);
    await remember(path, valid);
  }
  async list() {
    const directory = await this.directory();
    const names = (await readdir(directory)).filter(name => /^[0-9a-f-]{36}\.json$/.test(name));
    const rows = await Promise.all(names.map(async name => {
      try { return await this.read(name.slice(0, -5)); }
      catch (error) { if (error instanceof ApiError && error.code === "review_not_found") return null; throw error; }
    }));
    return rows.filter(row => row !== null);
  }
  async create(value: SavedReview) {
    return serialized(await this.path(value.id), async () => {
      try { return await this.readUnlocked(value.id); }
      catch (error) { if (!(error instanceof ApiError && error.code === "review_not_found")) throw error; }
      await this.write(await this.path(value.id), value);
      return value;
    });
  }
  async update(id: string, change: (review: SavedReview) => SavedReview | void, revision?: number) {
    return serialized(await this.path(id), async () => {
      const current = await this.readUnlocked(id);
      if (revision !== undefined && current.revision !== revision) throw new ApiError(409, "review_conflict", "This review has changed. Reload it before saving.");
      const result = change(current) ?? current;
      result.revision++; result.updatedAt = Date.now();
      await this.write(await this.path(id), result);
      return result;
    });
  }
  async archive(review: SavedReview) {
    if (!review.runId) return;
    return serialized(await this.path(review.id), async () => {
      await this.readUnlocked(review.id); // A concurrent delete must not recreate history.
      const directory = join(await this.directory(), "history");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (await realpath(directory) !== directory) throw new ApiError(403, "review_path", "Invalid review history path.");
      await atomicJson(join(directory, `${review.id}-${review.runId}.json`), review);
    });
  }
  async remove(id: string, revision: number) {
    const path = await this.path(id);
    return serialized(path, async () => {
      const current = await this.readUnlocked(id, path);
      if (current.status === "running") throw new ApiError(409, "review_delete_running", "Stop the review before deleting it.");
      if (current.revision !== revision) throw new ApiError(409, "review_conflict", "This review has changed. Reload it before deleting.");
      const history = join(await this.directory(), "history");
      try {
        if (await realpath(history) !== history) throw new ApiError(403, "review_path", "Invalid review history path.");
        for (const name of await readdir(history)) {
          if (name.startsWith(`${id}-`) && name.endsWith(".json")) await rm(join(history, name));
        }
      } catch (error) { if (!missing(error)) throw error; }
      await rm(path);
      parsedReviews.delete(path);
    });
  }
}

/** User defaults live with application state, never inside an individual project. */
export class ReviewDefaults {
  /** `firm`: the firm's review defaults while its policy sets them, and the check before a member's change. */
  constructor(
    private root: string,
    private firm?: { settings: () => Promise<Partial<ReviewSettings> | null>; requireUnmanaged: () => Promise<void> },
  ) {}
  private async path() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    return join(await realpath(this.root), "review-defaults.json");
  }
  async settings(fallback: ReviewSettings) {
    const firm = await this.firm?.settings();
    return firm ? { ...(await this.own(fallback)), ...firm } : this.own(fallback);
  }
  private async own(fallback: ReviewSettings) {
    try { return await readJson(await this.path(), ReviewSettingsSchema); }
    catch (error) { if (missing(error)) return fallback; throw error; }
  }
  async saveSettings(settings: ReviewSettings) {
    await this.firm?.requireUnmanaged();
    const path = await this.path();
    await serialized(path, () => atomicJson(path, ReviewSettingsSchema.parse(settings)));
    return settings;
  }
  async reset() {
    await this.firm?.requireUnmanaged();
    const path = await this.path();
    await serialized(path, () => rm(path, { force: true }));
  }
}
