import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

import { announceSyncChange } from "../app-sync-events.js";
import { backOfficeAccess } from "../back-office/access.js";
import type { BackOfficeModel } from "../back-office/schema.js";
import { backOfficeStore } from "../back-office/store.js";
import { ApiError } from "../errors.js";
import { runtimeStorageDir } from "../runtime-opencode-config-store.js";
import type { ServerConfig } from "../types.js";
import { issue } from "./issues.js";
import { appSecretStore } from "./secret-store.js";
import {
  APP_MANIFEST_FILE, AppIssueSchema, AppManifestSchema, AppSummarySchema,
  type AppBundle, type AppDraft, type AppIssue, type AppMountReport, type AppRegisterResult, type AppSummary,
} from "./schema.js";
import { digestOf, validateAppFolder, type AppFile } from "./validate.js";

/**
 * The apps LegalWork may mount on this computer, kept in one place for all
 * projects. A saved app is its snapshot here: the accepted source files, the
 * compiled bundle and the checked icon, under the digest of the sources.
 * LegalWork mounts that snapshot, never a folder, and no project holds the app.
 *
 * Apps are built and changed in working copies: folders of a project. A new
 * app starts in one; a saved app is copied into one (copyApp) to change it.
 * Registering a working copy checks it (validate.ts) and keeps what passes as
 * a preview, shown to the member in a project tab and made the app (or its new
 * version) only when the member saves it. Until then the library, the sidebar
 * and the firm keep the version saved before. A folder that fails changes
 * nothing.
 *
 * Every working copy knows the saved version it started from (its base). A
 * preview of a saved app must start from the version saved now: when someone
 * saved the app since the copy was made, the preview and the save are refused,
 * and a fresh copy is made. So no change overwrites another unseen.
 *
 *   <dir>/index.json                        the saved apps, the previews and the working copies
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
  /** A preview's: the working copy it was checked from. */
  folder: z.string().nullable().optional(),
  /** A preview's: the digest of the saved version its working copy started from; null for a new app. */
  base: z.string().nullable().optional(),
});
type Stored = z.infer<typeof StoredSchema>;
/** A working copy: a folder that holds an app, and the digest of the saved version it started from. */
const CopySchema = z.strictObject({ folder: z.string(), id: z.string(), base: z.string() });
type Copy = z.infer<typeof CopySchema>;
type Index = { apps: Stored[]; drafts: Stored[]; copies: Copy[] };
type Hub = NonNullable<AppSummary["hub"]>;

const summaryOf = (stored: Stored): AppSummary => ({ ...stored.app, issues: [...stored.warnings, ...stored.reported] });
const draftOf = (stored: Stored): AppDraft => ({ ...summaryOf(stored), workspaceId: stored.workspaceId ?? null });
/** The working copy record of `folder` for the app `id`, with the other records. */
const withCopy = (copies: readonly Copy[], folder: string, id: string, base: string): Copy[] => [...copies.filter((copy) => copy.folder !== folder), { folder, id, base }];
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

/** An app.json with another name: every field it has, in the order it has them. Null when it is not the app.json of `id`. */
function manifestNamed(content: Buffer, id: string, name: string): Buffer | null {
  try {
    const fields = z.record(z.string(), z.unknown()).safeParse(JSON.parse(content.toString("utf8")));
    return fields.success && fields.data.id === id ? Buffer.from(`${JSON.stringify({ ...fields.data, name }, null, 2)}\n`, "utf8") : null;
  } catch {
    return null;
  }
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
    private readonly options: {
      model: () => Promise<BackOfficeModel | null>;
      changed?: () => void;
      /** The values of the app's secrets entered here: none of them may be in its files. */
      secretValues?: (id: string) => Promise<Array<{ name: string; value: string }>>;
    },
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
      const index = z.object({ apps: z.array(z.unknown()), drafts: z.array(z.unknown()).default([]), copies: z.array(z.unknown()).default([]) })
        .parse(JSON.parse(await readFile(join(this.dir, "index.json"), "utf8")));
      // Apps saved before the registry kept them apart from projects name the folder they were registered from:
      // that folder becomes a working copy of the version saved now, so it can still be changed and saved again.
      const stored = (entries: unknown[]) => entries.flatMap((entry) => {
        const app: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "app") : undefined;
        const source: unknown = typeof app === "object" && app !== null ? Reflect.get(app, "sourcePath") : undefined;
        if (typeof app === "object" && app !== null) Reflect.deleteProperty(app, "sourcePath");
        const parsed = StoredSchema.safeParse(entry);
        return parsed.success ? [{ stored: parsed.data, folder: typeof source === "string" ? source : undefined }] : [];
      });
      const apps = stored(index.apps), drafts = stored(index.drafts);
      const copies = index.copies.flatMap((entry) => { const parsed = CopySchema.safeParse(entry); return parsed.success ? [parsed.data] : []; });
      for (const { stored: each, folder } of apps) {
        if (folder && each.app.origin === "local" && !copies.some((copy) => copy.folder === folder)) copies.push({ folder, id: each.app.id, base: each.app.digest });
      }
      for (const { stored: each, folder } of drafts) {
        if (each.folder !== undefined) continue;
        each.folder = folder ?? null;
        each.base = apps.find((app) => app.stored.app.id === each.app.id)?.stored.app.digest ?? null;
      }
      return { apps: apps.map((each) => each.stored), drafts: drafts.map((each) => each.stored), copies };
    } catch {
      return { apps: [], drafts: [], copies: [] };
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

  /** The previews an agent builds in a project, with the working copy each was checked from: what LegalWork watches. */
  async previewSources(): Promise<Array<{ id: string; digest: string; folder: string; workspaceId: string; sessionId: string | null }>> {
    return (await this.peek()).drafts.flatMap((each) => each.folder && each.workspaceId
      ? [{ id: each.app.id, digest: each.app.digest, folder: each.folder, workspaceId: each.workspaceId, sessionId: each.sessionId ?? null }]
      : []);
  }

  /** Whether `id` names something a frame can run here: an app or a preview. */
  async knows(id: string): Promise<boolean> {
    const { apps, drafts } = await this.peek();
    return apps.some((each) => each.app.id === id) || drafts.some((each) => each.app.id === id);
  }

  /** What the app asks for in each version registered here: the saved one and its preview. Empty for an app nobody registered. */
  async permissions(id: string): Promise<AppSummary["permissions"][]> {
    const { apps, drafts } = await this.peek();
    return [...apps, ...drafts].filter((each) => each.app.id === id).map((each) => each.app.permissions);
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

  /** The source files of the app's snapshot, as they were checked, with the digest they have. */
  async appFiles(id: string): Promise<{ digest: string; files: AppFile[] } | null> {
    const app = await this.getApp(id);
    const files = app ? await filesUnder(join(this.snapshot(app), "files")).catch(() => null) : null;
    return app && files ? { digest: app.digest, files } : null;
  }

  /**
   * IDs are one namespace: an app of the firm keeps its ID, and a saved app
   * changes only through a working copy of the version saved now.
   */
  private taken(existing: Stored | undefined, id: string, checked: { base: string | null; digest: string }, options: { origin: AppSummary["origin"]; hub?: Hub | null }): AppIssue | null {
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
    if (options.origin !== "local" || existing.app.origin !== "local") return null;
    if (checked.base === existing.app.digest || checked.digest === existing.app.digest) return null;
    if (checked.base === null) {
      return issue("app_exists", `An app with the ID "${id}" is already in the App library, and this folder is not a working copy of it.`, {
        file: APP_MANIFEST_FILE, hint: `To change that app, make a working copy of it (legalwork_app_copy) and change the files there. For a new app, give this one another "id" in ${APP_MANIFEST_FILE}.`,
      });
    }
    return issue("app_changed", `The app "${id}" was saved again after this working copy was made: it is version ${existing.app.version} now.`, {
      hint: "Make a fresh working copy of the saved app (legalwork_app_copy) and make your changes there again, so they do not undo the other ones.",
    });
  }

  /** A file that holds the value of one of the app's secrets: named by the secret, never by the value. */
  private async secretsIn(id: string, files: readonly AppFile[]): Promise<AppIssue[]> {
    // Values this short are words, not keys: they turn up in code by chance.
    const values = (await this.options.secretValues?.(id) ?? []).filter((secret) => secret.value.length >= 8);
    return files.flatMap((file) => {
      const text = file.content.toString("utf8");
      return values.filter((secret) => text.includes(secret.value)).map((secret) => issue("secret_in_files", `${file.path} holds the value of the secret ${secret.name}.`, {
        file: file.path, hint: `Take the value out of the file and write secret("${secret.name}") where the request needs it. LegalWork puts the value in when the request is sent.`,
      }));
    });
  }

  /** One preview per app: another working copy's preview waits until the member saves or discards it, unless that copy no longer holds the app. */
  private async previewTaken(pending: Stored, id: string, folder: string): Promise<AppIssue | null> {
    const other = pending.folder;
    if (!other || other === folder) return null;
    const still = await readFile(join(other, APP_MANIFEST_FILE), "utf8").then((text) => z.object({ id: z.string() }).safeParse(JSON.parse(text)).data?.id, () => null).catch(() => null);
    if (still !== id) return null;
    return issue("id_taken", `Another working copy of "${id}" has a preview waiting for the member to save or discard it.`, {
      hint: "Ask the member to save or discard that preview in the App library first. For a new app, give this one another \"id\" in app.json.",
    });
  }

  /**
   * Makes `folder` a working copy of the saved app: its source files as saved,
   * remembered as starting from the version saved now. A folder that already
   * holds exactly those files is taken as it is; one holding anything else is
   * replaced only with `replace`.
   */
  copyApp(id: string, folder: string, options: { replace?: boolean } = {}): Promise<{ app: AppSummary; files: number; replaced: boolean }> {
    return this.exclusive(async () => {
      const index = await this.read();
      const stored = index.apps.find((each) => each.app.id === id);
      if (!stored) throw new ApiError(404, "app_not_found", `There is no saved app "${id}" on this computer.`);
      const files = await filesUnder(join(this.snapshot(stored.app), "files"));
      // Hidden files are LegalWork's own (the preview's log) or the system's: no part of the app.
      const present = (await filesUnder(folder).catch(() => [])).filter((file) => !file.path.split("/").some((segment) => segment.startsWith(".")));
      const same = present.length === files.length && files.every((file) => present.some((each) => each.path === file.path && each.content.equals(file.content)));
      const replaced = present.length > 0 && !same;
      if (replaced && !options.replace) {
        throw new ApiError(409, "app_copy_exists", "The folder already holds other files: an older copy or other work. Look at them, then name another folder or replace what it holds.", { files: present.length });
      }
      if (!same) {
        await rm(folder, { recursive: true, force: true });
        for (const file of files) {
          const path = join(folder, ...file.path.split("/"));
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, file.content);
        }
      }
      index.copies = withCopy(index.copies, folder, id, stored.app.digest);
      await this.write(index);
      return { app: summaryOf(stored), files: files.length, replaced };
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
      const { apps, drafts, copies } = index;
      // Where app.json does not parse, the app this folder is a working copy of answers.
      const id = checked.manifest?.id ?? copies.find((copy) => copy.folder === folder)?.id;
      const same = (each: Stored) => each.app.id === id;
      const existing = id ? apps.find(same) : undefined;
      const pending = id && options.preview ? drafts.find(same) : undefined;
      // The saved version this folder started from, where it is a working copy of this app.
      const base = copies.find((copy) => copy.folder === folder && copy.id === id)?.base ?? null;
      const refused = (issues: AppIssue[]): AppRegisterResult =>
        ({ ok: false, app: pending ? summaryOf(pending) : existing ? summaryOf(existing) : null, preview: Boolean(pending), issues });
      if (!checked.ok) return refused(checked.issues);
      const { manifest, digest } = checked;
      const leaked = await this.secretsIn(manifest.id, checked.files);
      if (leaked.length) return refused([...leaked, ...checked.issues]);
      const taken = this.taken(existing, manifest.id, { base, digest }, options) ?? (pending ? await this.previewTaken(pending, manifest.id, folder) : null);
      if (taken) return refused([taken, ...checked.issues]);
      // The folder is what the preview already is: it stays, with what its mounts found, and no frame starts it again.
      if (options.preview && pending?.app.digest === digest && pending.folder === folder && pending.workspaceId === options.preview.workspaceId) {
        if ((pending.sessionId ?? null) !== (options.preview.sessionId ?? null)) {
          pending.sessionId = options.preview.sessionId ?? null;
          await this.write(index);
        }
        return { ok: true, app: summaryOf(pending), preview: true, issues: checked.issues };
      }
      // The folder is what the library already has: there is nothing to preview, and the folder is a working copy of it.
      if (options.preview && existing?.app.digest === digest) {
        await this.write({ apps, drafts: pending ? drafts.filter((each) => each !== pending) : drafts, copies: withCopy(copies, folder, manifest.id, digest) }, manifest.id);
        if (pending) this.options.changed?.();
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
          surfaces: manifest.surfaces, permissions: manifest.permissions, secrets: manifest.secrets, data: manifest.data, origin: options.origin,
          registeredAt: new Date().toISOString(), health: "unchecked",
          // A local app its author published stays that Firm Hub item's source across versions.
          hub: options.hub ?? (options.origin === "local" && existing?.app.origin === "local" ? existing.app.hub : null),
        },
        warnings: checked.issues,
        reported: [],
        ...(options.preview ? { workspaceId: options.preview.workspaceId, sessionId: options.preview.sessionId ?? null, folder, base: existing ? base : null } : {}),
      };
      const replace = (list: Stored[], old: Stored | undefined) => (old ? list.map((each) => (each === old ? stored : each)) : [...list, stored]);
      await this.write(options.preview
        ? { apps, drafts: replace(drafts, pending), copies }
        // Saved outright (the firm's): a preview of the same app is of an older state.
        : {
          apps: replace(apps, existing), drafts: drafts.filter((each) => each.app.id !== manifest.id),
          copies: options.origin === "local" ? withCopy(copies, folder, manifest.id, digest) : copies,
        }, manifest.id);
      this.options.changed?.();
      return { ok: true, app: summaryOf(stored), preview: Boolean(options.preview), issues: checked.issues };
    });
  }

  /**
   * The member saves a preview: it becomes the app, or its new version, and
   * its working copy starts from it. Null when there is no preview. Refused
   * when the app was saved again since the preview's working copy was made.
   */
  saveDraft(id: string): Promise<AppSummary | null> {
    return this.exclusive(async () => {
      const { apps, drafts, copies } = await this.read();
      const draft = drafts.find((each) => each.app.id === id);
      if (!draft) return null;
      const existing = apps.find((each) => each.app.id === id);
      if (existing?.app.origin === "local" && (draft.base ?? null) !== existing.app.digest) {
        throw new ApiError(409, "app_changed",
          `“${existing.app.name}” was saved again after this preview was started (it is version ${existing.app.version} now). Ask the assistant to make a fresh copy of the app and apply the changes again.`);
      }
      const stored: Stored = {
        app: { ...draft.app, registeredAt: new Date().toISOString(), hub: existing?.app.hub ?? draft.app.hub },
        warnings: draft.warnings,
        reported: draft.reported,
      };
      await this.write({
        apps: existing ? apps.map((each) => (each === existing ? stored : each)) : [...apps, stored], drafts: drafts.filter((each) => each !== draft),
        copies: draft.folder ? withCopy(copies, draft.folder, id, draft.app.digest) : copies,
      }, id);
      this.options.changed?.();
      return summaryOf(stored);
    });
  }

  /** The member drops a preview: what the library has stays the app. */
  discardDraft(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const { apps, drafts, copies } = await this.read();
      if (!drafts.some((each) => each.app.id === id)) return false;
      await this.write({ apps, drafts: drafts.filter((each) => each.app.id !== id), copies }, id);
      this.options.changed?.();
      return true;
    });
  }

  /** `stored` under another name: a snapshot of its own with the same code and icon, whose app.json names it anew. */
  private async named(stored: Stored, name: string): Promise<Stored> {
    if (stored.app.name === name) return stored;
    const from = this.snapshot(stored.app);
    const files = await filesUnder(join(from, "files")).catch(() => []);
    const manifest = files.find((file) => file.path === APP_MANIFEST_FILE);
    const renamed = manifest ? manifestNamed(manifest.content, stored.app.id, name) : null;
    if (!manifest || !renamed) throw new ApiError(409, "app_snapshot_missing", "The saved files of this app are missing on this computer. Ask the assistant to save it again, then rename it.");
    manifest.content = renamed;
    const digest = digestOf(files);
    const [bundle, icon] = await Promise.all([readFile(join(from, "bundle.js")), readFile(join(from, "icon.svg"))]);
    const target = this.snapshot({ id: stored.app.id, digest });
    const staging = `${target}.${randomUUID()}.tmp`;
    try {
      for (const file of files) {
        const path = join(staging, "files", ...file.path.split("/"));
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, file.content);
      }
      await writeFile(join(staging, "bundle.js"), bundle);
      await writeFile(join(staging, "icon.svg"), icon);
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { ...stored, app: { ...stored.app, name, digest } };
  }

  /**
   * The member gives their app another name. The name is part of the app (its
   * app.json), so the saved version becomes one with that name: what the firm
   * gets when the member publishes it. A preview of the app and its working
   * copies are renamed with it, each from where it stands, so the next change
   * an agent makes neither brings the old name back nor is refused as behind.
   * Null when there is no such app or preview.
   */
  renameApp(id: string, name: string): Promise<AppSummary | null> {
    return this.exclusive(async () => {
      const { apps, drafts, copies } = await this.read();
      const saved = apps.find((each) => each.app.id === id);
      const draft = drafts.find((each) => each.app.id === id);
      const current = saved ?? draft;
      if (!current) return null;
      if (saved && saved.app.origin !== "local") throw new ApiError(409, "app_from_firm", "This app comes from your firm: its name is the firm's to choose.");
      if ([saved, draft].every((each) => !each || each.app.name === name)) return summaryOf(current);
      const next = saved ? await this.named(saved, name) : null;
      // What started from the version saved until now starts from the one saved under the new name.
      const based = <Base extends string | null | undefined>(base: Base) => (saved && next && base === saved.app.digest ? next.app.digest : base);
      const preview = draft ? { ...(await this.named(draft, name)), base: based(draft.base) } : null;
      for (const folder of new Set([...copies.filter((copy) => copy.id === id).map((copy) => copy.folder), ...(draft?.folder ? [draft.folder] : [])])) {
        const file = join(folder, APP_MANIFEST_FILE);
        // A folder that holds another app by now, or none, stays as it is.
        const renamed = await readFile(file).then((content) => manifestNamed(content, id, name), () => null);
        if (renamed) await writeFile(file, renamed);
      }
      await this.write({
        apps: apps.map((each) => (each === saved && next ? next : each)),
        drafts: drafts.map((each) => (each === draft && preview ? preview : each)),
        copies: copies.map((copy) => (copy.id === id ? { ...copy, base: based(copy.base) } : copy)),
      }, id);
      this.options.changed?.();
      return summaryOf(next ?? preview ?? current);
    });
  }

  /** Takes the app away, and its preview with it. Its working copies stay as folders, but no longer copies of anything. */
  removeApp(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const { apps, drafts, copies } = await this.read();
      if (![...apps, ...drafts].some((each) => each.app.id === id)) return false;
      await this.write({ apps: apps.filter((each) => each.app.id !== id), drafts: drafts.filter((each) => each.app.id !== id), copies: copies.filter((copy) => copy.id !== id) }, id);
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

  /** The Firm Hub item a local app was published as, or null once it is no longer published. */
  setAppHub(id: string, hub: Hub | null): Promise<AppSummary | null> {
    return this.exclusive(async () => {
      const index = await this.read();
      const stored = index.apps.find((each) => each.app.id === id);
      if (!stored) return null;
      if (stored.app.hub?.id === hub?.id && stored.app.hub?.version === hub?.version && stored.app.hub?.digest === hub?.digest
        && stored.app.hub?.secrets.join() === hub?.secrets.join()) return summaryOf(stored);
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
    registry = new AppRegistry(dir, {
      model: () => backOfficeModel(config), changed: () => announceSyncChange(config, "apps"),
      secretValues: async (id) => Object.entries(await appSecretStore(config).own(id)).map(([name, secret]) => ({ name, value: secret.value })),
    });
    registries.set(dir, registry);
  }
  return registry;
}
