import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defaultBackOfficeModel } from "../back-office/schema.js";
import { AppRegistry } from "./registry.js";
import { AppBundleSchema, publication, type AppIssue } from "./schema.js";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const WIDE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 20" fill="none" stroke="currentColor"><path d="M4 6h16"/></svg>';
const app = (title: string) => `import { Page } from "@legalwork/app-kit";\n\nexport default function App() {\n  return <Page title="${title}" />;\n}\n`;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-app-registry-"));
  roots.push(root);
  let announced = 0;
  const registry = new AppRegistry(join(root, "registry"), { model: async () => defaultBackOfficeModel(), changed: () => { announced++; } });
  /** Writes (or overwrites) an app folder in the project. */
  const write = async (name: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name, path)), { recursive: true });
      await writeFile(join(root, name, path), content);
    }
    return join(root, name);
  };
  const folder = (name: string, id = "demo-app", title = "Demo") => write(name, {
    "app.json": JSON.stringify({ id, name: title, version: "1.0.0", runtime: 1 }), "icon.svg": WIDE_ICON, "src/App.tsx": app(title),
  });
  const snapshots = (id: string) => readdir(join(root, "registry", "snapshots", id)).catch(() => []);
  return { root, registry, write, folder, snapshots, announced: () => announced };
}

const issue = (code: string, message: string): AppIssue => ({ severity: "error", code, message, file: "src/App.tsx", line: 4 });

describe("the app registry", () => {
  test("register, list, bundle, register again, a failed registration, mount reports, removal", async () => {
    const { registry, write, folder, snapshots, announced } = await setup();
    const source = await folder("Apps/demo");

    const first = await registry.registerApp(source, { origin: "local" });
    expect(first.ok).toBe(true);
    if (!first.app) throw new Error("not registered");
    expect(first.app).toMatchObject({ id: "demo-app", name: "Demo", origin: "local", health: "unchecked", hub: null });
    // Where the app was built is nobody's business: the library keeps the app, not a folder.
    expect(JSON.stringify(first.app)).not.toContain(source);
    // A warning is kept with the app: the icon is not square.
    expect(first.issues.map((each) => each.code)).toEqual(["icon_not_square"]);
    expect(first.app.issues).toEqual(first.issues);
    expect(announced()).toBe(1);
    expect(await registry.listApps()).toEqual([first.app]);
    expect(await registry.getApp("demo-app")).toEqual(first.app);
    expect(await registry.getApp("other")).toBeNull();
    const bundle = await registry.appBundle("demo-app");
    expect(bundle?.app).toEqual(first.app);
    expect(bundle?.code).toContain('__legalworkApp.define("src/App.tsx"');
    expect(bundle?.entry).toBe("src/App.tsx");
    expect((await registry.appFiles("demo-app"))?.files.map((file) => file.path).sort()).toEqual(["app.json", "icon.svg", "src/App.tsx"]);
    expect((await registry.appFiles("demo-app"))?.digest).toBe(first.app.digest);
    expect(await snapshots("demo-app")).toEqual([first.app.digest]);

    // Registering a changed folder replaces the snapshot.
    await write("Apps/demo", { "src/App.tsx": app("Demo, changed") });
    const second = await registry.registerApp(source, { origin: "local" });
    if (!second.app) throw new Error("not registered");
    expect(second.app.digest).not.toBe(first.app.digest);
    expect(second.app.health).toBe("unchecked");
    expect(await snapshots("demo-app")).toEqual([second.app.digest]);
    expect((await registry.appBundle("demo-app"))?.code).toContain("Demo, changed");
    expect(announced()).toBe(2);

    // A folder that fails changes nothing: the last good snapshot stays the app.
    await write("Apps/demo", { "src/App.tsx": "export default function App() {\n  return <div>;\n}\n" });
    const failed = await registry.registerApp(source, { origin: "local" });
    expect(failed.ok).toBe(false);
    expect(failed.app).toEqual(second.app);
    expect(failed.issues.map((each) => each.code)).toContain("compile_error");
    // Even when app.json no longer parses, the app this folder is a working copy of answers.
    await write("Apps/demo", { "app.json": "{" });
    expect((await registry.registerApp(source, { origin: "local" })).app).toEqual(second.app);
    expect(await registry.listApps()).toEqual([second.app]);
    expect((await registry.appBundle("demo-app"))?.code).toContain("Demo, changed");
    expect(announced()).toBe(2);

    // A report about code that is gone changes nothing.
    const digest = second.app.digest;
    expect(await registry.reportMount("demo-app", { digest: "0".repeat(64), mode: "check", ok: false, issues: [issue("render", "Boom")] })).toEqual(second.app);
    expect(await registry.reportMount("other", { digest, mode: "check", ok: true, issues: [] })).toBeNull();
    expect(announced()).toBe(2);

    // A failing mount: its problems join the registration's warnings.
    const failing = await registry.reportMount("demo-app", { digest, mode: "check", ok: false, issues: [issue("render", "Boom"), issue("render", "Boom")] });
    expect(failing?.health).toBe("failing");
    expect(failing?.issues.map((each) => [each.code, each.count])).toEqual([["icon_not_square", undefined], ["render", 2]]);
    expect(announced()).toBe(3);
    // The same problem again only counts up, without telling the windows.
    const again = await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("render", "Boom")] });
    expect(again?.issues.find((each) => each.code === "render")?.count).toBe(3);
    expect(announced()).toBe(3);
    // A new problem is news.
    await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("scope", "Refused")] });
    expect((await registry.getApp("demo-app"))?.issues.map((each) => each.code)).toEqual(["icon_not_square", "render", "scope"]);
    expect(announced()).toBe(4);
    // A mount that comes up settles what earlier ones reported; the registration's warnings stay.
    const ok = await registry.reportMount("demo-app", { digest, mode: "check", ok: true, issues: [] });
    expect(ok?.health).toBe("ok");
    expect(ok?.issues.map((each) => each.code)).toEqual(["icon_not_square"]);
    expect(announced()).toBe(5);
    expect(await registry.reportMount("demo-app", { digest, mode: "live", ok: true, issues: [] })).toEqual(ok);
    expect(announced()).toBe(5);

    expect(await registry.removeApp("demo-app")).toBe(true);
    expect(await registry.listApps()).toEqual([]);
    expect(await snapshots("demo-app")).toEqual([]);
    expect(announced()).toBe(6);
    expect(await registry.removeApp("demo-app")).toBe(false);
    expect(await registry.appBundle("demo-app")).toBeNull();
  });

  test("a preview is checked and runs, but is the app only once saved; dropped, it leaves what was saved", async () => {
    const { registry, write, folder, snapshots, announced } = await setup();
    const source = await folder("Apps/demo");

    // A new app as a preview: not in the library, mountable as a preview.
    const first = await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    expect([first.ok, first.preview, first.app?.health]).toEqual([true, true, "unchecked"]);
    if (!first.app) throw new Error("no preview");
    expect(await registry.listApps()).toEqual([]);
    expect(await registry.listDrafts()).toEqual([{ ...first.app, workspaceId: "ws_1" }]);
    expect(await registry.appBundle("demo-app")).toBeNull();
    // What a window mounts as the preview: it parses with the contract, as the window parses it.
    expect(AppBundleSchema.parse(await registry.appBundle("demo-app", true))).toMatchObject({ entry: "src/App.tsx", app: { id: "demo-app", workspaceId: "ws_1" } });
    expect(await registry.knows("demo-app")).toBe(true);
    // Its mounts report to the preview.
    const digest = first.app.digest;
    expect((await registry.reportMount("demo-app", { digest, mode: "live", ok: true, issues: [] }))?.health).toBe("ok");
    expect((await registry.getDraft("demo-app"))?.health).toBe("ok");

    // Saved, it is the app, with its health; the preview is gone.
    const saved = await registry.saveDraft("demo-app");
    expect(saved).toMatchObject({ id: "demo-app", digest, health: "ok" });
    expect(await registry.listApps()).toEqual(saved ? [saved] : []);
    expect(await registry.listDrafts()).toEqual([]);
    expect(await registry.saveDraft("demo-app")).toBeNull();

    // A change is a preview beside the saved version, which stays what the library has.
    await write("Apps/demo", { "src/App.tsx": app("Demo, changed") });
    const changed = await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    expect([changed.ok, changed.preview]).toEqual([true, true]);
    expect((await registry.appBundle("demo-app"))?.code).not.toContain("Demo, changed");
    expect((await registry.appBundle("demo-app", true))?.code).toContain("Demo, changed");
    expect((await snapshots("demo-app")).sort()).toEqual([digest, changed.app?.digest ?? ""].sort());
    // A report about the saved snapshot is the app's, not the preview's.
    await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("render", "Boom")] });
    expect([(await registry.getApp("demo-app"))?.health, (await registry.getDraft("demo-app"))?.health]).toEqual(["failing", "unchecked"]);

    // A folder that fails keeps the preview there was.
    await write("Apps/demo", { "src/App.tsx": "export default function App() {\n  return <div>;\n}\n" });
    const broken = await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    expect([broken.ok, broken.preview, broken.app?.digest]).toEqual([false, true, changed.app?.digest]);

    // Dropped: the saved version is all there is.
    const before = announced();
    expect(await registry.discardDraft("demo-app")).toBe(true);
    expect([await registry.listDrafts(), await snapshots("demo-app"), announced()]).toEqual([[], [digest], before + 1]);
    expect(await registry.discardDraft("demo-app")).toBe(false);

    // The folder as the library has it is nothing to preview, and settles a preview of something else.
    await write("Apps/demo", { "src/App.tsx": app("Demo, changed") });
    await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    await write("Apps/demo", { "src/App.tsx": app("Demo") });
    const same = await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    expect([same.ok, same.preview, same.app?.digest]).toEqual([true, false, digest]);
    expect(await registry.listDrafts()).toEqual([]);

    // Registered outright, an app replaces its preview; removed, both go.
    await write("Apps/demo", { "src/App.tsx": app("Demo, changed") });
    await registry.registerApp(source, { origin: "local", preview: { workspaceId: null } });
    await registry.registerApp(source, { origin: "local" });
    expect([(await registry.listApps()).map((each) => each.digest), await registry.listDrafts()]).toEqual([[changed.app?.digest ?? ""], []]);
    await write("Apps/demo", { "src/App.tsx": app("Demo, once more") });
    await registry.registerApp(source, { origin: "local", preview: { workspaceId: null } });
    expect(await registry.removeApp("demo-app")).toBe(true);
    expect([await registry.listApps(), await registry.listDrafts(), await snapshots("demo-app"), await registry.knows("demo-app")]).toEqual([[], [], [], false]);
  });

  test("a preview that fails is announced with the chat that built it: once per way of failing, never for a saved app", async () => {
    const { registry, folder } = await setup();
    const heard: { id: string; workspaceId: string | null; sessionId: string | null; codes: string[] }[] = [];
    registry.onPreviewFailed((preview, sessionId) => heard.push({ id: preview.id, workspaceId: preview.workspaceId, sessionId, codes: preview.issues.filter((each) => each.severity === "error").map((each) => each.code) }));
    const source = await folder("Apps/demo");
    const preview = await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1", sessionId: "ses_builder" } });
    const digest = preview.app?.digest ?? "";

    // It starts: nothing to tell.
    await registry.reportMount("demo-app", { digest, mode: "check", ok: true, issues: [] });
    expect(heard).toEqual([]);
    // It breaks while the member uses it.
    await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("app_render", "Boom")] });
    expect(heard).toEqual([{ id: "demo-app", workspaceId: "ws_1", sessionId: "ses_builder", codes: ["app_render"] }]);
    // The same failure again only counts up.
    await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("app_render", "Boom")] });
    expect(heard).toHaveLength(1);
    // Another failure is news.
    await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("app_load", "LegalWork could not load the app")] });
    expect(heard).toHaveLength(2);
    expect(heard[1]?.codes).toEqual(["app_render", "app_load"]);

    // Saved, it is the member's app: its failures reach an agent with the reminder about open apps, not as a note to one chat.
    await registry.saveDraft("demo-app");
    await registry.reportMount("demo-app", { digest, mode: "live", ok: false, issues: [issue("app_error", "Later")] });
    expect(heard).toHaveLength(2);
  });

  test("an app's category and how its icon is drawn are part of what the library shows; apps registered before there were either keep working", async () => {
    const { root, registry, write } = await setup();
    const FULL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#1f4fd8"/><path d="M152 256h208" stroke="#fff" stroke-width="40"/></svg>';
    const source = await write("Apps/kyc", {
      "app.json": JSON.stringify({ id: "kyc-check", name: "KYC", version: "1.0.0", runtime: 1, category: "compliance" }), "icon.svg": FULL, "src/App.tsx": app("KYC"),
    });
    const registered = await registry.registerApp(source, { origin: "local" });
    expect([registered.app?.category, registered.app?.iconStyle]).toEqual(["compliance", "full"]);
    await write("Apps/plain", { "app.json": JSON.stringify({ id: "plain-app", name: "Plain", version: "1.0.0", runtime: 1 }), "icon.svg": WIDE_ICON.replace("0 0 24 20", "0 0 24 24"), "src/App.tsx": app("Plain") });
    const plain = await registry.registerApp(join(root, "Apps/plain"), { origin: "local" });
    expect([plain.app?.category, plain.app?.iconStyle, plain.issues]).toEqual(["other", "glyph", []]);
    // A category LegalWork does not have is the agent's to correct, with the ones there are.
    await write("Apps/kyc", { "app.json": JSON.stringify({ id: "kyc-check", name: "KYC", version: "1.0.1", runtime: 1, category: "money-laundering" }) });
    const refused = await registry.registerApp(source, { origin: "local" });
    expect([refused.ok, refused.issues.map((each) => each.code)]).toEqual([false, ["manifest_invalid"]]);
    expect(refused.issues[0]?.message).toContain("compliance");

    // The index as a version before categories and full icons wrote it.
    const indexPath = join(root, "registry", "index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { apps: { app: Record<string, unknown> }[] };
    for (const stored of index.apps) {
      delete stored.app.category;
      delete stored.app.iconStyle;
    }
    await writeFile(indexPath, JSON.stringify(index));
    const reopened = new AppRegistry(join(root, "registry"), { model: async () => defaultBackOfficeModel() });
    expect((await reopened.listApps()).map((each) => [each.id, each.category, each.iconStyle])).toEqual([["kyc-check", "other", "glyph"], ["plain-app", "other", "glyph"]]);
  });

  test("the index is read from disk once: what an app asks with every Back Office call costs no read", async () => {
    const { root, registry, folder } = await setup();
    await registry.registerApp(await folder("Apps/demo"), { origin: "local" });
    expect(await registry.knows("demo-app")).toBe(true);
    // Whatever happens to the file now, this registry is its only writer and answers from what it wrote.
    const indexPath = join(root, "registry", "index.json");
    await writeFile(indexPath, "not the index");
    expect([await registry.knows("demo-app"), await registry.knows("other-app"), (await registry.listApps()).map((each) => each.id)]).toEqual([true, false, ["demo-app"]]);
    // A reader may not change what the registry holds.
    (await registry.listApps())[0]!.name = "Changed by a reader";
    expect((await registry.listApps())[0]?.name).toBe("Demo");
    // A change writes the whole index again, from what the registry holds.
    await registry.reportMount("demo-app", { digest: (await registry.getApp("demo-app"))?.digest ?? "", mode: "check", ok: true, issues: [] });
    expect((await new AppRegistry(join(root, "registry"), { model: async () => defaultBackOfficeModel() }).listApps()).map((each) => [each.id, each.health])).toEqual([["demo-app", "ok"]]);
    // A change that fails leaves what the registry holds as it was.
    await rm(join(root, "registry"), { recursive: true, force: true });
    await writeFile(join(root, "registry"), "a file where the folder was");
    await expect(registry.reportMount("demo-app", { digest: (await registry.getApp("demo-app"))?.digest ?? "", mode: "live", ok: false, issues: [issue("app_render", "Boom")] })).rejects.toThrow();
    expect((await registry.getApp("demo-app"))?.health).toBe("ok");
  });

  test("one ID namespace: a saved app changes only through its working copies, and the member's and the firm's apps keep their IDs", async () => {
    const { registry, write, folder } = await setup();
    const first = await registry.registerApp(await folder("Apps/one"), { origin: "local" });
    // Another folder with the same ID is not a working copy of the saved app.
    const second = await registry.registerApp(await folder("Apps/two", "demo-app", "Demo two"), { origin: "local", preview: { workspaceId: "ws_1" } });
    expect(second.ok).toBe(false);
    expect(second.app).toEqual(first.app);
    expect(second.issues[0]).toMatchObject({ severity: "error", code: "app_exists", file: "app.json" });
    expect(second.issues[0]?.hint).toContain("legalwork_app_copy");
    // The same files as the saved app are that app, wherever they are.
    const identical = await registry.registerApp(await folder("Apps/three"), { origin: "local", preview: { workspaceId: "ws_1" } });
    expect([identical.ok, identical.preview, identical.app?.digest]).toEqual([true, false, first.app?.digest]);
    // Renamed, it is a new app.
    await write("Apps/two", { "app.json": JSON.stringify({ id: "renamed-app", name: "Renamed", version: "1.0.0", runtime: 1 }) });
    expect((await registry.registerApp(join(dirname(await folder("Apps/one")), "two"), { origin: "local" })).ok).toBe(true);
    expect(await registry.listApps()).toHaveLength(2);

    // The firm's app of the same ID is not installed over the member's own, and the other way round.
    const firm = await registry.registerApp(await folder("firm/demo"), { origin: "firm", hub: { id: "hub-1", version: 1, digest: null, secrets: [] } });
    expect(firm.ok).toBe(false);
    expect(firm.issues[0]?.code).toBe("id_taken");
    const firmOnly = await registry.registerApp(await folder("firm/other", "firm-app", "Firm app"), { origin: "firm", hub: { id: "hub-2", version: 3, digest: null, secrets: [] } });
    expect(firmOnly.app).toMatchObject({ id: "firm-app", origin: "firm", hub: { id: "hub-2", version: 3, digest: null, secrets: [] } });
    const local = await registry.registerApp(await folder("Apps/four", "firm-app"), { origin: "local" });
    expect(local.ok).toBe(false);
    expect(local.issues[0]?.code).toBe("id_taken");
    expect(local.app).toEqual(firmOnly.app);
  });

  test("a working copy: written from the saved app, changed and saved as its next version; a copy that is behind is refused", async () => {
    const { root, registry, write, folder } = await setup();
    const saved = await registry.registerApp(await folder("Projects/a/Apps/demo"), { origin: "local" });
    const v1 = saved.app?.digest ?? "";

    // Copied into another project: the saved files, nothing else.
    const copyB = join(root, "Projects/b/Apps/demo");
    const copied = await registry.copyApp("demo-app", copyB);
    expect([copied.app.id, copied.files, copied.replaced]).toEqual(["demo-app", 3, false]);
    expect((await readdir(copyB, { recursive: true })).sort()).toEqual(["app.json", "icon.svg", "src", join("src", "App.tsx")]);
    expect(await readFile(join(copyB, "src/App.tsx"), "utf8")).toBe(app("Demo"));
    // A copy of a copy is the same copy: nothing is written again.
    expect((await registry.copyApp("demo-app", copyB)).replaced).toBe(false);
    // A second working copy, made at the same time.
    const copyC = join(root, "Projects/c/Apps/demo");
    await registry.copyApp("demo-app", copyC);

    // Changed in B, previewed and saved: the next version.
    await write("Projects/b/Apps/demo", { "src/App.tsx": app("Demo from B") });
    const preview = await registry.registerApp(copyB, { origin: "local", preview: { workspaceId: "ws_b" } });
    expect([preview.ok, preview.preview]).toEqual([true, true]);
    const v2 = (await registry.saveDraft("demo-app"))?.digest ?? "";
    expect(v2).not.toBe(v1);
    // B starts from what it saved: it goes on changing the app.
    await write("Projects/b/Apps/demo", { "src/App.tsx": app("Demo from B, again") });
    expect((await registry.registerApp(copyB, { origin: "local", preview: { workspaceId: "ws_b" } })).ok).toBe(true);
    expect(await registry.discardDraft("demo-app")).toBe(true);

    // C started from version one: its changes would undo B's, so they are refused until C is a fresh copy.
    await write("Projects/c/Apps/demo", { "src/App.tsx": app("Demo from C") });
    const behind = await registry.registerApp(copyC, { origin: "local", preview: { workspaceId: "ws_c" } });
    expect([behind.ok, behind.issues[0]?.code, behind.app?.digest]).toEqual([false, "app_changed", v2]);
    // A fresh copy over C's changed files only when asked.
    await expect(registry.copyApp("demo-app", copyC)).rejects.toMatchObject({ status: 409, code: "app_copy_exists" });
    expect(await readFile(join(copyC, "src/App.tsx"), "utf8")).toBe(app("Demo from C"));
    expect((await registry.copyApp("demo-app", copyC, { replace: true })).replaced).toBe(true);
    expect(await readFile(join(copyC, "src/App.tsx"), "utf8")).toBe(app("Demo from B"));
    await write("Projects/c/Apps/demo", { "src/App.tsx": app("Demo from C") });
    expect((await registry.registerApp(copyC, { origin: "local", preview: { workspaceId: "ws_c" } })).ok).toBe(true);
    // One preview per app: B's next change waits until the member saved or dropped C's.
    await write("Projects/b/Apps/demo", { "src/App.tsx": app("Demo from B, third") });
    const waiting = await registry.registerApp(copyB, { origin: "local", preview: { workspaceId: "ws_b" } });
    expect([waiting.ok, waiting.issues[0]?.code]).toEqual([false, "id_taken"]);
    expect((await registry.saveDraft("demo-app"))?.digest).not.toBe(v2);

    // An app that is not saved cannot be copied; removed, its copies are folders like any other.
    await expect(registry.copyApp("missing-app", join(root, "Projects/b/Apps/missing"))).rejects.toMatchObject({ status: 404 });
    await registry.removeApp("demo-app");
    const again = await registry.registerApp(copyB, { origin: "local", preview: { workspaceId: "ws_b" } });
    expect([again.ok, again.preview]).toEqual([true, true]);
  });

  test("the member renames their app: the saved version, its preview and its working copies carry the name, and the next change is not refused as behind", async () => {
    const { root, registry, write, folder, snapshots, announced } = await setup();
    const source = await folder("Projects/a/Apps/demo");
    const saved = await registry.registerApp(source, { origin: "local" });
    const v1 = saved.app?.digest ?? "";
    await registry.setAppHub("demo-app", { id: "hub_1", version: 1, digest: v1, secrets: [] });
    const copy = join(root, "Projects/b/Apps/demo");
    await registry.copyApp("demo-app", copy);
    const told = announced();

    const renamed = await registry.renameApp("demo-app", "Deadlines");
    if (!renamed) throw new Error("not renamed");
    // The name is part of the app: another version of the same code, with the icon and what the app is published as.
    expect([renamed.name, renamed.version, renamed.hub?.id]).toEqual(["Deadlines", "1.0.0", "hub_1"]);
    expect(renamed.digest).not.toBe(v1);
    expect(await registry.getApp("demo-app")).toEqual(renamed);
    expect(announced()).toBe(told + 1);
    expect(await snapshots("demo-app")).toEqual([renamed.digest]);
    const files = await registry.appFiles("demo-app");
    expect(files?.digest).toBe(renamed.digest);
    expect(JSON.parse(files?.files.find((file) => file.path === "app.json")?.content.toString("utf8") ?? "")).toEqual({ id: "demo-app", name: "Deadlines", version: "1.0.0", runtime: 1 });
    expect((await registry.appBundle("demo-app"))?.code).toContain('__legalworkApp.define("src/App.tsx"');
    // What the firm has is the version from before: the library offers to publish again.
    expect(publication(renamed)).toBe("changed");

    // Both working copies say the new name and start from the renamed version: a change in either is the app's next version.
    for (const each of [source, copy]) expect(JSON.parse(await readFile(join(each, "app.json"), "utf8")).name).toBe("Deadlines");
    await write("Projects/b/Apps/demo", { "src/App.tsx": app("Demo, changed") });
    const preview = await registry.registerApp(copy, { origin: "local", preview: { workspaceId: "ws_b" } });
    expect([preview.ok, preview.preview, preview.app?.name]).toEqual([true, true, "Deadlines"]);

    // Renamed while that preview waits: the preview and the saved app both carry the name, and the preview still saves.
    const again = await registry.renameApp("demo-app", "Court deadlines");
    expect(again?.name).toBe("Court deadlines");
    expect((await registry.getDraft("demo-app"))?.name).toBe("Court deadlines");
    expect(JSON.parse(await readFile(join(copy, "app.json"), "utf8")).name).toBe("Court deadlines");
    // The copy holds what the preview is: registering it again changes nothing.
    const same = await registry.registerApp(copy, { origin: "local", preview: { workspaceId: "ws_b" } });
    expect([same.ok, same.app?.digest]).toEqual([true, (await registry.getDraft("demo-app"))?.digest]);
    const next = await registry.saveDraft("demo-app");
    expect(next?.name).toBe("Court deadlines");
    expect((await registry.appBundle("demo-app"))?.code).toContain("Demo, changed");
    expect(await snapshots("demo-app")).toEqual([next?.digest ?? ""]);

    // The same name again changes nothing; a folder that holds another app by now is left alone.
    const before = announced();
    expect((await registry.renameApp("demo-app", "Court deadlines"))?.digest).toBe(next?.digest);
    expect(announced()).toBe(before);
    await write("Projects/a/Apps/demo", { "app.json": JSON.stringify({ id: "other-app", name: "Other", version: "1.0.0", runtime: 1 }) });
    await registry.renameApp("demo-app", "Deadlines");
    expect(JSON.parse(await readFile(join(source, "app.json"), "utf8")).name).toBe("Other");

    // A new app that is only a preview is renamed the same way; an app of the firm's is not the member's to name.
    const fresh = await folder("Projects/a/Apps/fresh", "fresh-app", "Fresh");
    await registry.registerApp(fresh, { origin: "local", preview: { workspaceId: "ws_a" } });
    expect((await registry.renameApp("fresh-app", "Intake"))?.name).toBe("Intake");
    expect([(await registry.getDraft("fresh-app"))?.name, await registry.getApp("fresh-app")]).toEqual(["Intake", null]);
    expect((await registry.saveDraft("fresh-app"))?.name).toBe("Intake");
    await registry.registerApp(await folder("Hub/firm", "firm-app", "Firm"), { origin: "firm", hub: { id: "hub_2", version: 1, digest: null, secrets: [] } });
    await expect(registry.renameApp("firm-app", "Mine")).rejects.toMatchObject({ status: 409, code: "app_from_firm" });
    expect(await registry.renameApp("missing-app", "Nothing")).toBeNull();
  });

  test("a preview is not saved over a version saved after its copy was made", async () => {
    const { root, registry, write, folder } = await setup();
    const source = await folder("Apps/demo");
    await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    await registry.saveDraft("demo-app");
    await write("Apps/demo", { "src/App.tsx": app("Demo, changed") });
    await registry.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } });
    // The index as it may stand: the preview started from a version that is no longer the one saved.
    const indexPath = join(root, "registry", "index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { drafts: { base: string }[] };
    index.drafts[0]!.base = "f".repeat(64);
    await writeFile(indexPath, JSON.stringify(index));
    const reopened = new AppRegistry(join(root, "registry"), { model: async () => defaultBackOfficeModel() });
    await expect(reopened.saveDraft("demo-app")).rejects.toMatchObject({ status: 409, code: "app_changed" });
    expect((await reopened.listDrafts()).map((each) => each.id)).toEqual(["demo-app"]);
  });

  test("apps saved while the registry named their folder: the folder becomes a working copy of the saved version, and no path is shown", async () => {
    const { root, registry, write, folder } = await setup();
    const source = await folder("Apps/demo");
    const saved = await registry.registerApp(source, { origin: "local" });
    const other = await folder("Apps/other", "other-app", "Other");
    await registry.registerApp(other, { origin: "local", preview: { workspaceId: "ws_1" } });
    // The index as the version before working copies wrote it.
    const indexPath = join(root, "registry", "index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { apps: { app: Record<string, unknown> }[]; drafts: Record<string, unknown>[]; copies?: unknown };
    for (const stored of index.apps) stored.app.sourcePath = source;
    for (const draft of index.drafts) {
      (draft.app as Record<string, unknown>).sourcePath = other;
      delete draft.folder;
      delete draft.base;
    }
    delete index.copies;
    await writeFile(indexPath, JSON.stringify(index));

    const reopened = new AppRegistry(join(root, "registry"), { model: async () => defaultBackOfficeModel() });
    expect(await reopened.listApps()).toEqual(saved.app ? [saved.app] : []);
    expect(JSON.stringify([await reopened.listApps(), await reopened.listDrafts()])).not.toContain("sourcePath");
    // The old folder goes on: its next change is a preview of the saved app.
    await write("Apps/demo", { "src/App.tsx": app("Demo, changed") });
    expect((await reopened.registerApp(source, { origin: "local", preview: { workspaceId: "ws_1" } })).preview).toBe(true);
    // The old preview keeps its folder and is saved as the new app it is.
    await write("Apps/other", { "src/App.tsx": app("Other, changed") });
    expect((await reopened.registerApp(other, { origin: "local", preview: { workspaceId: "ws_1" } })).ok).toBe(true);
    expect((await reopened.saveDraft("other-app"))?.id).toBe("other-app");
  });

  test("a published local app keeps its Firm Hub item and the version it published across saves until it is unpublished", async () => {
    const { registry, write, folder } = await setup();
    const source = await folder("Apps/demo");
    const first = await registry.registerApp(source, { origin: "local" });
    const published = { id: "hub-1", version: 2, digest: first.app?.digest ?? null, secrets: [] };
    expect((await registry.setAppHub("demo-app", published))?.hub).toEqual(published);
    expect(publication((await registry.getApp("demo-app"))!)).toBe("current");
    await write("Apps/demo", { "src/App.tsx": app("Version two") });
    const second = await registry.registerApp(source, { origin: "local" });
    expect(second.app?.hub).toEqual(published);
    // Saved again: the firm has the version before, so it can be republished.
    expect(publication(second.app!)).toBe("changed");
    expect(publication({ ...second.app!, hub: { ...published, digest: null } })).toBe("unknown");
    expect((await registry.setAppHub("demo-app", null))?.hub).toBeNull();
    expect(await registry.setAppHub("missing-app", null)).toBeNull();
  });

  test("a file that holds the value of one of the app's secrets is refused, naming the secret and never the value", async () => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-app-registry-"));
    roots.push(root);
    const value = "pk_live_4f9a1c7e2b8d";
    const registry = new AppRegistry(join(root, "registry"), {
      model: async () => defaultBackOfficeModel(), changed: () => {},
      secretValues: async (id) => (id === "pep-check" ? [{ name: "PEP_API_KEY", value }, { name: "SHORT", value: "abc" }] : []),
    });
    const source = join(root, "Apps/pep");
    await mkdir(join(source, "src"), { recursive: true });
    await writeFile(join(source, "app.json"), JSON.stringify({
      id: "pep-check", name: "PEP check", version: "1.0.0", runtime: 1,
      secrets: [{ name: "PEP_API_KEY", hosts: ["api.pep-check.example"] }],
    }));
    await writeFile(join(source, "icon.svg"), WIDE_ICON.replace("0 0 24 20", "0 0 24 24"));
    const code = (key: string) => `import { Page, web } from "@legalwork/app-kit";

export const screen = () => web.fetch("https://api.pep-check.example/v1", { headers: { Authorization: \`Bearer ${key}\` } });
export default function App() {
  return <Page title="abc" />;
}
`;
    await writeFile(join(source, "src/App.tsx"), code(value));
    const leaked = await registry.registerApp(source, { origin: "local" });
    expect(leaked.ok).toBe(false);
    expect(leaked.issues.map((each) => [each.code, each.file])).toEqual([["secret_in_files", "src/App.tsx"]]);
    expect(JSON.stringify(leaked.issues)).toContain("PEP_API_KEY");
    expect(JSON.stringify(leaked)).not.toContain(value);
    expect(await registry.getApp("pep-check")).toBeNull();

    await writeFile(join(source, "src/App.tsx"), code('${secret("PEP_API_KEY")}').replace("{ Page, web }", "{ Page, secret, web }"));
    const clean = await registry.registerApp(source, { origin: "local" });
    expect(clean.issues).toEqual([]);
    expect(clean.app?.secrets).toEqual([{ name: "PEP_API_KEY", description: "", hosts: ["api.pep-check.example"] }]);
  });

  test("registrations never interleave, and the index survives a new registry on the same folder", async () => {
    const { root, registry, folder } = await setup();
    const results = await Promise.all(["a", "b", "c"].map(async (name) => registry.registerApp(await folder(`Apps/${name}`, `app-${name}`), { origin: "local" })));
    expect(results.every((each) => each.ok)).toBe(true);
    const reopened = new AppRegistry(join(root, "registry"), { model: async () => null });
    expect((await reopened.listApps()).map((each) => each.id).sort()).toEqual(["app-a", "app-b", "app-c"]);
    expect((await stat(join(root, "registry", "index.json"))).isFile()).toBe(true);
  });
});
