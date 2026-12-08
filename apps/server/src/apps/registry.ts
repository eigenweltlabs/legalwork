import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

import { announceSyncChange } from "../app-sync-events.js";
import { backOfficeAccess } from "../back-office/access.js";
import type { BackOfficeModel } from "../back-office/schema.js";
import { backOfficeStore } from "../back-office/store.js";
import { runtimeStorageDir } from "../runtime-opencode-config-store.js";
import type { ServerConfig } from "../types.js";
import { issue } from "./issues.js";
import {
  APP_MANIFEST_FILE, AppIssueSchema, AppManifestSchema, AppSummarySchema,
  type AppBundle, type AppDraft, type AppIssue, type AppMountReport, type AppRegisterResult, type AppSummary,
} from "./schema.js";
import { validateAppFolder, type AppFile } from "./validate.js";

/**
 * The apps LegalWork may mount on this computer. Registering a folder checks
 * it (validate.ts) and, when it passes, keeps a snapshot: the accepted source
 * files, the compiled bundle and the checked icon, under the digest of the
 * sources. LegalWork mounts that snapshot, never the folder. A folder that
 * fails changes nothing.
 *
 * A folder can also be kept as a preview: checked and compiled like any other,
 * shown to the member in a project tab, and made the app (or its new version)
 * only when the member saves it. Until then the library, the sidebar and the
 * firm keep the version saved before.
 *
 *   <dir>/index.json                        the registered apps and the previews
 *   <dir>/snapshots/<id>/<digest>/files/…   what was checked
 *   <dir>/snapshots/<id>/<digest>/bundle.js what a frame runs
 *   <dir>/snapshots/<id>/<digest>/icon.svg
 */

const StoredSchema = z.strictObject({
  app: AppSummarySchema.omit({ issues: true }),
  /** What registering it warned of, and what its mounts reported since. */
  warnings: z.array(AppIssueSchema),
  reported: z.array(AppIssueSchema),
  /** A preview's project: where the agent built it. */
  workspaceId: z.string().nullable().optional(),
  /** A preview's: the chat whose agent built it. */
  sessionId: z.string().nullable().optional(),
});
type Stored = z.infer<typeof StoredSchema>;
type Index = { apps: Stored[]; drafts: Stored[] };
type Hub = NonNullable<AppSummary["hub"]>;

const summaryOf = (stored: Stored): AppSummary => ({ ...stored.app, issues: [...stored.warnings, ...stored.reported] });
const draftOf = (stored: Stored): AppDraft => ({ ...summaryOf(stored), workspaceId: stored.workspaceId ?? null });
const sameIssue = (left: AppIssue, right: AppIssue) =>
  left.severity === right.severity && left.code === right.code && left.message === right.message && left.file === right.file && left.line === right.line;

/** What mounts reported, each problem once: a repeat counts up. */
function mergeIssues(known: readonly AppIssue[], incoming: readonly AppIssue[]): AppIssue[] {
  const merged = known.map((each) => ({ ...each }));
  for (const next of incoming) {
    const same = merged.find((each) => sameIssue(each, next));
    if (same) same.count = (same.count ?? 1) + (next.count ?? 1);
    else merged.push({ ...next });
  }
  return merged;
}

async function filesUnder(dir: string, prefix = ""): Promise<AppFile[]> {
  const files: AppFile[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await filesUnder(dir, path)));
    else if (entry.isFile()) files.push({ path, content: await readFile(join(dir, path)) });
  }
  return files;
}

export class AppRegistry {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly options: { model: () => Promise<BackOfficeModel | null>; changed?: () => void },
  ) {}

  private previewFailed: ((preview: AppDraft, sessionId: string | null) => void) | null = null;

  /**
   * Who hears that a preview stopped working or fails in a new way, with the
   * chat whose agent built it: the server tells that agent.
   */
  onPreviewFailed(listener: (preview: AppDraft, sessionId: string | null) => void): void {
    this.previewFailed = listener;
  }

  /** One change at a time: two registrations never interleave. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * The index as last read or written. This registry is its folder's only
   * writer, so the file is read once: listing the apps, and above all asking
   * whether an ID is an app (every Back Office call an app makes), costs no
   * read of the disk and no parsing.
   */
  private index: Index | null = null;

  /** For reading: the index as it is. Not to be changed. */
  private async peek(): Promise<Index> {
    this.index ??= await this.load();
    return this.index;
  }

  /** For a change: a copy to work on, which `write` makes the index. */
  private async read(): Promise<Index> {
    return structuredClone(await this.peek());
  }

  private async load(): Promise<Index> {
    try {
      const index = z.object({ apps: z.array(z.unknown()), drafts: z.array(z.unknown()).default([]) }).parse(JSON.parse(await readFile(join(this.dir, "index.json"), "utf8")));
      const stored = (entries: unknown[]) => entries.flatMap((entry) => {
        const parsed = StoredSchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      });
      return { apps: stored(index.apps), drafts: stored(index.drafts) };
    } catch {
      return { apps: [], drafts: [] };
    }
  }

  /** Writes the index, then drops every snapshot of `id` that neither the app nor its preview uses. */
  private async write(index: Index, id?: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temporary = join(this.dir, `index.json.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify({ version: 1, ...index }), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, join(this.dir, "index.json"));
    this.index = index;
    if (id === undefined) return;
    const used = new Set([...index.apps, ...index.drafts].filter((each) => each.app.id === id).map((each) => each.app.digest));
    const snapshots = join(this.dir, "snapshots", id);
    if (!used.size) await rm(snapshots, { recursive: true, force: true });
    else for (const name of await readdir(snapshots).catch(() => [])) if (!used.has(name)) await rm(join(snapshots, name), { recursive: true, force: true });
  }

  private snapshot(app: Pick<AppSummary, "id" | "digest">): string {
    return join(this.dir, "snapshots", app.id, app.digest);
  }

  async listApps(): Promise<AppSummary[]> {
    return (await this.peek()).apps.map(summaryOf);
  }

  async getApp(id: string): Promise<AppSummary | null> {
    return (await this.listApps()).find((app) => app.id === id) ?? null;
  }

  /** The previews: checked, shown to the member, not saved to the library. */
  async listDrafts(): Promise<AppDraft[]> {
    return (await this.peek()).drafts.map(draftOf);
  }

  async getDraft(id: string): Promise<AppDraft | null> {
    return (await this.listDrafts()).find((draft) => draft.id === id) ?? null;
  }

  /** Whether `id` names something a frame can run here: an app or a preview. */
  async knows(id: string): Promise<boolean> {
    const { apps, drafts } = await this.peek();
    return apps.some((each) => each.app.id === id) || drafts.some((each) => each.app.id === id);
  }

  /** What a frame needs to mount the app (or its preview): its summary, the module it starts and the compiled modules of its snapshot. */
  async appBundle(id: string, draft = false): Promise<AppBundle | null> {
    const app = draft ? await this.getDraft(id) : await this.getApp(id);
    if (!app) return null;
    const snapshot = this.snapshot(app);
    const [code, manifest] = await Promise.all([
      readFile(join(snapshot, "bundle.js"), "utf8").catch(() => null),
      readFile(join(snapshot, "files", APP_MANIFEST_FILE), "utf8").then((text) => AppManifestSchema.safeParse(JSON.parse(text))).catch(() => null),
    ]);
    return code !== null && manifest?.success ? { app, entry: manifest.data.entry, code } : null;
  }

  /** The source files of the app's snapshot, as they were checked. */
  async appFiles(id: string): Promise<AppFile[] | null> {
    const app = await this.getApp(id);
    return app ? filesUnder(join(this.snapshot(app), "files")).catch(() => null) : null;
  }

  /** IDs are one namespace: an app of the firm, or one registered from another folder, keeps its ID. */
  private async taken(existing: Stored | undefined, id: string, folder: string, options: { origin: AppSummary["origin"]; hub?: Hub | null }): Promise<AppIssue | null> {
    if (!existing) return null;
    if (options.origin === "local" && existing.app.origin === "firm") {
      return issue("id_taken", `Your firm has an app with the ID "${id}" installed on this computer.`, {
        file: APP_MANIFEST_FILE, hint: `Give this app another "id" in ${APP_MANIFEST_FILE}.`,
      });
    }
    if (options.origin === "firm" && existing.app.origin === "local" && existing.app.hub?.id !== options.hub?.id) {
      return issue("id_taken", `An app of yours on this computer already has the ID "${id}".`, {
        hint: "Remove your own app from the App library, or give it another ID, to use the firm's.",
      });
    }
    const other = existing.app.sourcePath;
    if (options.origin !== "local" || existing.app.origin !== "local" || !other || other === folder) return null;
    // The folder it came from may have moved; then this registration is that app again.
    const still = await readFile(join(other, APP_MANIFEST_FILE), "utf8").then((text) => z.object({ id: z.string() }).safeParse(JSON.parse(text)), () => null).catch(() => null);
    if (!still?.success || still.data.id !== id) return null;
    return issue("id_taken", `The ID "${id}" belongs to the app registered from ${other}.`, {
      file: APP_MANIFEST_FILE, hint: `Give this app another "id" in ${APP_MANIFEST_FILE}. To replace the other app, the user removes it from the App library first.`,
    });
  }

  /**
   * Checks the folder and, when it passes, makes it the app's registered
   * snapshot, or with `preview` its preview, which the member saves.
   */
  registerApp(folder: string, options: { origin: AppSummary["origin"]; hub?: Hub | null; preview?: { workspaceId: string | null; sessionId?: string | null } }): Promise<AppRegisterResult> {
    return this.exclusive(async () => {
      const checked = await validateAppFolder(folder, { model: await this.options.model().catch(() => null) });
      const index = await this.read();
      const { apps, drafts } = index;
      const id = checked.manifest?.id;
      const same = (each: Stored) => (id ? each.app.id === id : options.origin === "local" && each.app.sourcePath === folder);
      const existing = apps.find(same);
      const pending = options.preview ? drafts.find(same) : undefined;
      const refused = (issues: AppIssue[]): AppRegisterResult =>
        ({ ok: false, app: pending ? summaryOf(pending) : existing ? summaryOf(existing) : null, preview: Boolean(pending), issues });
      if (!checked.ok) return refused(checked.issues);
      const { manifest, digest } = checked;
      const taken = await this.taken(existing, manifest.id, folder, options) ?? (options.preview ? await this.taken(pending, manifest.id, folder, options) : null);
      if (taken) return refused([taken, ...checked.issues]);
      // The folder is what the library already has: there is nothing to preview.
      if (options.preview && existing?.app.digest === digest) {
        if (pending) {
          await this.write({ apps, drafts: drafts.filter((each) => each !== pending) }, manifest.id);
          this.options.changed?.();
        }
        return { ok: true, app: summaryOf(existing), preview: false, issues: existing.warnings };
      }

      const target = this.snapshot({ id: manifest.id, digest });
      const staging = `${target}.${randomUUID()}.tmp`;
      try {
        for (const file of checked.files) {
          const path = join(staging, "files", ...file.path.split("/"));
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await writeFile(path, file.content);
        }
        await writeFile(join(staging, "bundle.js"), checked.bundle, "utf8");
        await writeFile(join(staging, "icon.svg"), checked.icon, "utf8");
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      const stored: Stored = {
        app: {
          id: manifest.id, name: manifest.name, description: manifest.description, version: manifest.version, digest, icon: checked.icon,
          iconStyle: checked.iconStyle, category: manifest.category,
          surfaces: manifest.surfaces, permissions: manifest.permissions, data: manifest.data, origin: options.origin,
          sourcePath: options.origin === "local" ? folder : null, registeredAt: new Date().toISOString(), health: "unchecked",
          // A local app its author shared stays that Firm Hub item's source across registrations.
          hub: options.hub ?? (options.origin === "local" && existing?.app.origin === "local" ? existing.app.hub : null),
        },
        warnings: checked.issues,
        reported: [],
        ...(options.preview ? { workspaceId: options.preview.workspaceId, sessionId: options.preview.sessionId ?? null } : {}),
      };
      const replace = (list: Stored[], old: Stored | undefined) => (old ? list.map((each) => (each === old ? stored : each)) : [...list, stored]);
      await this.write(options.preview
        ? { apps, drafts: replace(drafts, pending) }
        // Registered outright (from the library, or the firm's): a preview of the same app is of an older state.
        : { apps: replace(apps, existing), drafts: drafts.filter((each) => each.app.id !== manifest.id) }, manifest.id);
      this.options.changed?.();
      return { ok: true, app: summaryOf(stored), preview: Boolean(options.preview), issues: checked.issues };
    });
  }

  /** The member saves a preview: it becomes the app, or its new version. Null when there is no preview. */
  saveDraft(id: string): Promise<AppSummary | null> {
    return this.exclusive(async () => {
      const { apps, drafts } = await this.read();
      const draft = drafts.find((each) => each.app.id === id);
      if (!draft) return null;
      const existing = apps.find((each) => each.app.id === id);
      const stored: Stored = {
        app: { ...draft.app, registeredAt: new Date().toISOString(), hub: existing?.app.hub ?? draft.app.hub },
        warnings: draft.warnings,
        reported: draft.reported,
      };
      await this.write({ apps: existing ? apps.map((each) => (each === existing ? stored : each)) : [...apps, stored], drafts: drafts.filter((each) => each !== draft) }, id);
      this.options.changed?.();
      return summaryOf(stored);
    });
  }

  /** The member drops a preview: what the library has stays the app. */
  discardDraft(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const { apps, drafts } = await this.read();
      if (!drafts.some((each) => each.app.id === id)) return false;
      await this.write({ apps, drafts: drafts.filter((each) => each.app.id !== id) }, id);
      this.options.changed?.();
      return true;
    });
  }

  /** Takes the app away, and its preview with it. */
  removeApp(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const { apps, drafts } = await this.read();
      if (![...apps, ...drafts].some((each) => each.app.id === id)) return false;
      await this.write({ apps: apps.filter((each) => each.app.id !== id), drafts: drafts.filter((each) => each.app.id !== id) }, id);
      this.options.changed?.();
      return true;
    });
  }

  /** What a mount of the app's snapshot, or of its preview's, found. A report about another digest is about code that is gone. */
  reportMount(id: string, report: AppMountReport): Promise<AppSummary | null> {
    return this.exclusive(async () => {
      const index = await this.read();
      // The preview when the report is about its snapshot; otherwise the app.
      const stored = index.drafts.find((each) => each.app.id === id && each.app.digest === report.digest) ?? index.apps.find((each) => each.app.id === id)
        ?? index.drafts.find((each) => each.app.id === id);
      if (!stored) return null;
      if (stored.app.digest !== report.digest) return summaryOf(stored);
      const health = report.ok ? "ok" : "failing";
      // A mount that came up settles what earlier ones reported.
      const reported = mergeIssues(report.ok ? [] : stored.reported, report.issues);
      const repeated = reported.length === stored.reported.length && reported.every((each, index) => { const before = stored.reported[index]; return before !== undefined && sameIssue(each, before); });
      const counted = repeated && reported.every((each, index) => each.count === stored.reported[index]?.count);
      if (health === stored.app.health && counted) return summaryOf(stored);
      const changed = health !== stored.app.health || !repeated;
      stored.app.health = health;
      stored.reported = reported;
      await this.write(index);
      // The same problems once more only count up: nothing a window must re-read.
      if (changed) this.options.changed?.();
      if (changed && health === "failing" && index.drafts.includes(stored)) this.previewFailed?.(draftOf(stored), stored.sessionId ?? null);
      return summaryOf(stored);
    });
  }

  /** The Firm Hub item a local app was shared as, or null once it is no longer shared. */
  setAppHub(id: string, hub: Hub | null): Promise<AppSummary | null> {
    return this.exclusive(async () => {
      const index = await this.read();
      const stored = index.apps.find((each) => each.app.id === id);
      if (!stored) return null;
      if (stored.app.hub?.id === hub?.id && stored.app.hub?.version === hub?.version) return summaryOf(stored);
      stored.app.hub = hub;
      await this.write(index);
      this.options.changed?.();
      return summaryOf(stored);
    });
  }
}

/** The model apps are checked against: the directory Back Office opens by default. Null when it cannot be read. */
async function backOfficeModel(config: ServerConfig): Promise<BackOfficeModel | null> {
  try {
    const { scope, actor } = await backOfficeAccess(config);
    const store = await backOfficeStore(config);
    store.checkIntegrity();
    store.requireAccount(scope, actor);
    store.restrictTeamAccess(scope, actor);
    return store.model(scope);
  } catch {
    return null;
  }
}

const registries = new Map<string, AppRegistry>();

/** This computer's registry, beside its runtime database. */
export function appRegistry(config: ServerConfig): AppRegistry {
  const dir = join(runtimeStorageDir(config), "apps");
  let registry = registries.get(dir);
  if (!registry) {
    registry = new AppRegistry(dir, { model: () => backOfficeModel(config), changed: () => announceSyncChange(config, "apps") });
    registries.set(dir, registry);
  }
  return registry;
}
