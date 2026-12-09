import { watch as watchFolder, type FSWatcher } from "node:fs";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { announceSyncChange } from "../app-sync-events.js";
import type { ServerConfig } from "../types.js";
import { appRegistry, type AppRegistry } from "./registry.js";
import { APP_PREVIEW_LOG, appIssue, appPreviewLog, type AppBuild, type AppIssue, type AppLogInput, type AppMountReport, type AppRegisterResult } from "./schema.js";
import { appFileMatters, folderFingerprint } from "./validate.js";

/**
 * Hot reload for previews. While an agent builds or changes an app, LegalWork
 * watches its working copy: a moment after the files stop changing, the copy
 * is checked again and what passes becomes the preview, which an open tab
 * swaps in. Driven by the file system's events, never by polling; one build
 * of a copy at a time with at most one more waiting (and the registry checks
 * one copy at a time); a change that leaves the files as they were builds
 * nothing; a check that fails keeps the preview as it was.
 *
 * Every build, every start of the preview and what the preview writes to its
 * console go to a log in the working copy (APP_PREVIEW_LOG), which the agent
 * reads when it wants to. Nothing of it is pushed to the agent.
 */

/** Quiet time after the last change before a build: an agent writing several files in a row builds once. */
export const PREVIEW_QUIET_MS = 1_500;
/**
 * A watch does not hear what changes in the moment it starts (the system's
 * stream of file events is not running yet). So once, this long after its
 * start, the copy is compared with what the latest build checked.
 */
const WATCH_START_MS = 1_500;

/** The chat that changes a working copy, and the app it holds once that is known. */
export type PreviewTarget = { id: string | null; workspaceId: string; sessionId: string | null; path: string };

type Watched = {
  folder: string;
  target: PreviewTarget;
  watcher: FSWatcher | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** The one look at the copy after its watch started. */
  started: ReturnType<typeof setTimeout> | null;
  /** This copy's builds, one after the other. */
  chain: Promise<unknown>;
  /** A build for changes waits in the chain. */
  waiting: boolean;
  /** The fingerprint of what the latest build checked. */
  seen: string | null;
  /** The files the file system said changed since. */
  pending: Set<string>;
  /** The preview's digest as the latest passing build made it: what mounts and console lines are about. */
  digest: string | null;
  build: AppBuild | null;
  /** The log's writes, in order. */
  writes: Promise<void>;
};

const clock = () => new Date().toTimeString().slice(0, 8);
const issueLines = (issues: readonly AppIssue[]) => issues.map((each) =>
  `  ${each.severity} [${each.code}] ${each.message}${each.file ? ` (${each.file}${each.line ? `:${each.line}` : ""})` : ""}${each.count && each.count > 1 ? ` x${each.count}` : ""}${each.hint ? `\n    Hint: ${each.hint}` : ""}`);
const indented = (text: string) => text.replace(/\n/g, "\n    ");

export class PreviewWatch {
  private readonly watched = new Map<string, Watched>();
  private readonly quietMs: number;

  constructor(private readonly options: {
    /** Checks the working copy and keeps what passes as the preview. */
    build: (folder: string, target: PreviewTarget) => Promise<AppRegisterResult>;
    /** What windows show of the builds changed. */
    changed: () => void;
    quietMs?: number;
  }) {
    this.quietMs = options.quietMs ?? PREVIEW_QUIET_MS;
  }

  /** The latest build of every watched working copy that holds a known app. */
  builds(): AppBuild[] {
    return [...this.watched.values()].flatMap((each) => (each.build ? [each.build] : []));
  }

  /** The watched working copy in `folder`, relative to its project; null when it is not watched. */
  pathAt(folder: string): string | null {
    return this.watched.get(folder)?.target.path ?? null;
  }

  /** Where the log of the app's working copy is, relative to its project; null when no copy of it is watched. */
  logOf(id: string): string | null {
    const entry = this.find(id);
    return entry ? appPreviewLog(entry.target.path) : null;
  }

  /**
   * Watch a working copy for the chat that changes it: from now on a change
   * builds. `digest` is the preview it already has, if any.
   */
  async watch(folder: string, target: PreviewTarget, digest: string | null = null): Promise<void> {
    const seen = await folderFingerprint(folder);
    const known = this.watched.get(folder);
    if (known) {
      known.target = { ...target, id: target.id ?? known.target.id };
      this.listen(known);
      return;
    }
    const entry = this.entry(folder, target);
    entry.seen = seen;
    entry.digest = digest;
    this.listen(entry);
  }

  /**
   * The agent asked for a check: it runs after a build under way, whatever
   * changed, and the working copy is watched from then on (once it holds an
   * app).
   */
  register(folder: string, target: PreviewTarget): Promise<AppRegisterResult> {
    const known = this.watched.get(folder);
    if (known) known.target = { ...target, id: target.id ?? known.target.id };
    const entry = known ?? this.entry(folder, target);
    return this.enqueue(entry, async () => {
      const result = await this.run(entry, "register");
      if (!result) throw new Error("The working copy is no longer watched.");
      return result;
    });
  }

  /** Stop watching the app's working copies: the member discarded its preview or removed the app. With `dropLog`, their logs go too. */
  async unwatch(id: string, options: { dropLog?: boolean } = {}): Promise<void> {
    for (const entry of [...this.watched.values()]) {
      if (entry.target.id !== id) continue;
      this.forget(entry);
      if (options.dropLog) await entry.writes.then(() => rm(join(entry.folder, ...APP_PREVIEW_LOG.split("/")), { force: true })).catch(() => undefined);
    }
    this.options.changed();
  }

  /** What a mount of the preview found, for its log. */
  mounted(id: string, report: AppMountReport): void {
    const entry = this.find(id);
    if (!entry || entry.digest !== report.digest) return;
    const where = report.mode === "live" ? "in the tab" : "in a hidden test mount";
    this.write(entry, report.ok
      ? `[${clock()}] Started ${where} without errors.\n${issueLines(report.issues).map((line) => `${line}\n`).join("")}`
      : `[${clock()}] Ran into errors ${where}:\n${issueLines(report.issues).map((line) => `${line}\n`).join("")}`);
  }

  /** What the preview wrote to its console, for its log. Of another version (a frame not yet swapped out), nothing. */
  console(id: string, input: AppLogInput): boolean {
    const entry = this.find(id);
    if (!entry || entry.digest !== input.digest) return false;
    const where = input.mode === "live" ? "" : " (hidden test mount)";
    const time = clock();
    this.write(entry, input.entries.map((each) => `[${time}] console.${each.level}${where}: ${indented(each.text)}\n`).join(""));
    return true;
  }

  /** Stops every watch: the server stops. */
  close(): void {
    for (const entry of [...this.watched.values()]) this.forget(entry);
  }

  private find(id: string): Watched | undefined {
    return [...this.watched.values()].find((each) => each.target.id === id);
  }

  private entry(folder: string, target: PreviewTarget): Watched {
    const entry: Watched = { folder, target, watcher: null, timer: null, started: null, chain: Promise.resolve(), waiting: false, seen: null, pending: new Set(), digest: null, build: null, writes: Promise.resolve() };
    this.watched.set(folder, entry);
    return entry;
  }

  /** Hears the copy's changes, once it holds an app. A folder that cannot be watched still builds when the agent registers it. */
  private listen(entry: Watched): void {
    if (entry.watcher || entry.target.id === null) return;
    try {
      entry.watcher = watchFolder(entry.folder, { recursive: true, persistent: false }, (_event, name) => {
        if (name !== null && !appFileMatters(String(name))) return;
        if (name !== null) entry.pending.add(String(name).replace(/\\/g, "/"));
        this.changed(entry);
      });
      // The folder was removed or became unreadable: registering it again watches it again.
      entry.watcher.on("error", () => this.forget(entry));
      // What changed before the watch could hear it: one comparison, which builds only when the files differ.
      entry.started = setTimeout(() => {
        entry.started = null;
        this.check(entry);
      }, Math.max(this.quietMs, WATCH_START_MS));
    } catch {
      entry.watcher = null;
    }
  }

  private forget(entry: Watched): void {
    if (this.watched.get(entry.folder) === entry) this.watched.delete(entry.folder);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.started) clearTimeout(entry.started);
    entry.started = null;
    entry.watcher?.close();
    entry.watcher = null;
  }

  private changed(entry: Watched): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.check(entry);
    }, this.quietMs);
  }

  /** Builds the copy if its files are not what the latest build checked; at most one such build waits. */
  private check(entry: Watched): void {
    if (entry.waiting || this.watched.get(entry.folder) !== entry) return;
    entry.waiting = true;
    void this.enqueue(entry, () => {
      entry.waiting = false;
      return this.run(entry, "change");
    }).catch(() => undefined);
  }

  private enqueue<T>(entry: Watched, job: () => Promise<T>): Promise<T> {
    const result = entry.chain.then(job, job);
    entry.chain = result.catch(() => undefined);
    return result;
  }

  /** One build. For changes, nothing when the files are what the latest build checked. */
  private async run(entry: Watched, reason: "change" | "register"): Promise<AppRegisterResult | null> {
    if (reason === "change" && this.watched.get(entry.folder) !== entry) return null;
    const fingerprint = await folderFingerprint(entry.folder);
    const files = [...entry.pending].sort();
    entry.pending.clear();
    if (reason === "change" && fingerprint === entry.seen) return null;
    entry.seen = fingerprint;
    const at = new Date().toISOString();
    const { target } = entry;
    const log = appPreviewLog(target.path);
    if (target.id) {
      entry.build = { id: target.id, workspaceId: target.workspaceId, path: target.path, log, state: "building", issues: entry.build?.issues ?? [], files, at };
      this.options.changed();
    }
    this.write(entry, `LegalWork's log of the preview built from ${target.path}. Each build starts it afresh.\n\n[${clock()}] Checking the files (${reason === "change" ? `changed: ${files.join(", ") || "some"}` : "legalwork_app_register"}).\n`, true);
    let result: AppRegisterResult;
    try {
      result = await this.options.build(entry.folder, target);
    } catch (error) {
      const failure = appIssue("error", "app_build", `LegalWork could not check the files: ${error instanceof Error ? error.message : String(error)}`);
      this.write(entry, `[${clock()}] ${failure.message}\n`);
      // The log has the reason before anyone sees the build failed.
      await entry.writes;
      if (target.id) entry.build = { id: target.id, workspaceId: target.workspaceId, path: target.path, log, state: "failed", issues: [failure], files, at };
      this.options.changed();
      throw error;
    }
    const id = result.app?.id ?? target.id;
    const before = entry.digest;
    if (result.app) entry.target = { ...entry.target, id: result.app.id };
    if (result.ok && result.app) entry.digest = result.app.digest;
    this.write(entry, !result.ok
      ? `[${clock()}] Not accepted. The preview stays as it was until the files pass:\n${issueLines(result.issues).map((line) => `${line}\n`).join("")}`
      : `[${clock()}] ${!result.preview
        ? "Checked: the files are exactly what the App library has saved, so there is no preview."
        : result.app?.digest === before
          ? `Checked: nothing changed since the preview was built. It ${result.app.health === "ok" ? "started without errors" : result.app.health === "failing" ? "ran into errors (see above, or legalwork_app_issues)" : "has not been started yet"}.`
          : `Checked: version ${result.app?.version ?? "?"} is the preview now. A LegalWork window starts it next; what it finds follows here.`}\n${issueLines(result.issues).map((line) => `${line}\n`).join("")}`);
    // Nothing of an app to watch for (app.json does not even name one): the next registration tries again.
    if (id === null) this.forget(entry);
    else this.listen(entry);
    // The log has the result before anyone sees the build is done, or the agent that asked for it reads it.
    await entry.writes;
    entry.build = id ? { id, workspaceId: target.workspaceId, path: target.path, log, state: result.ok ? "built" : "failed", issues: result.issues, files, at } : null;
    this.options.changed();
    return result;
  }

  private write(entry: Watched, text: string, fresh = false): void {
    const file = join(entry.folder, ...APP_PREVIEW_LOG.split("/"));
    entry.writes = entry.writes
      .then(async () => {
        // Only inside the working copy as it is: a copy that was removed is not made again by its log.
        await mkdir(dirname(file)).catch((error: unknown) => {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        });
        await (fresh ? writeFile(file, text, "utf8") : appendFile(file, text, "utf8"));
      })
      .catch(() => undefined);
  }
}

const previews = new Map<AppRegistry, PreviewWatch>();

/** This computer's watch over the working copies of previews, beside its registry. */
export function appPreviews(config: ServerConfig): PreviewWatch {
  const registry = appRegistry(config);
  let watch = previews.get(registry);
  if (!watch) {
    watch = new PreviewWatch({
      build: (folder, target) => registry.registerApp(folder, { origin: "local", preview: { workspaceId: target.workspaceId, sessionId: target.sessionId } }),
      changed: () => announceSyncChange(config, "apps"),
    });
    previews.set(registry, watch);
  }
  return watch;
}
