import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defaultBackOfficeModel } from "../back-office/schema.js";
import { PreviewWatch } from "./preview-watch.js";
import { AppRegistry } from "./registry.js";
import { APP_PREVIEW_LOG } from "./schema.js";

const roots: string[] = [];
const watches: PreviewWatch[] = [];
afterAll(async () => {
  for (const watch of watches) watch.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16"/></svg>';
const screen = (title: string) => `import { Page } from "@legalwork/app-kit";\n\nexport default function App() {\n  return <Page title="${title}" />;\n}\n`;
const QUIET_MS = 150;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `check` holds, as file events arrive when the system delivers them. */
async function until(check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(25);
  }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-app-previews-"));
  roots.push(root);
  const registry = new AppRegistry(join(root, "registry"), { model: async () => defaultBackOfficeModel() });
  const built: string[] = [];
  let announced = 0;
  const previews = new PreviewWatch({
    build: async (folder, target) => {
      built.push(folder);
      return registry.registerApp(folder, { origin: "local", preview: { workspaceId: target.workspaceId, sessionId: target.sessionId } });
    },
    changed: () => { announced++; },
    quietMs: QUIET_MS,
  });
  watches.push(previews);
  const folder = join(root, "project", "Apps", "demo");
  const write = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), content);
    }
  };
  await write({ "app.json": JSON.stringify({ id: "demo-app", name: "Demo", version: "1.0.0", runtime: 1 }), "icon.svg": ICON, "src/App.tsx": screen("One") });
  const log = () => readFile(join(folder, ...APP_PREVIEW_LOG.split("/")), "utf8").catch(() => "");
  const target = { id: null, workspaceId: "ws_1", sessionId: "ses_1", path: "Apps/demo" };
  return { registry, previews, folder, write, log, built, target, announced: () => announced };
}

/** Each test waits for real file events and real builds, which take seconds on a busy machine. */
const WAIT_MS = 60_000;

describe("hot reload of previews", () => {
  test("a registered preview follows its folder: one build per burst, none for what did not change", async () => {
    const { registry, previews, write, log, built, target, folder } = await setup();
    const first = await previews.register(folder, target);
    expect(first).toMatchObject({ ok: true, preview: true });
    expect(previews.builds()).toEqual([expect.objectContaining({ id: "demo-app", workspaceId: "ws_1", path: "Apps/demo", log: `Apps/demo/${APP_PREVIEW_LOG}`, state: "built" })]);
    expect(previews.logOf("demo-app")).toBe(`Apps/demo/${APP_PREVIEW_LOG}`);
    expect(await log()).toContain("is the preview now");
    const before = (await registry.getDraft("demo-app"))?.digest;

    // Three writes in a row: one build, a moment after the last.
    await write({ "src/App.tsx": screen("Two") });
    await write({ "src/Form.tsx": "export const x = 1;\n" });
    await write({ "src/App.tsx": screen("Three") });
    await until(async () => (await registry.getDraft("demo-app"))?.digest !== before);
    await sleep(QUIET_MS * 3);
    expect(built.length).toBe(2);
    // The files are named as far as the file system said which changed: a watch that just started hears none.
    const [build] = previews.builds();
    expect(build?.state).toBe("built");
    expect(build?.files.filter((file) => file !== "src/App.tsx" && file !== "src/Form.tsx")).toEqual([]);

    // The log, hidden files and a write of the same content build nothing.
    await write({ ".notes/todo.md": "x", "src/App.tsx": screen("Three") });
    await sleep(QUIET_MS * 4);
    expect(built.length).toBe(2);
  }, WAIT_MS);

  test("a change that does not pass keeps the preview, and the log says why", async () => {
    const { registry, previews, write, log, target, folder } = await setup();
    await previews.register(folder, target);
    const preview = await registry.getDraft("demo-app");
    await write({ "src/App.tsx": "export default function App( {" });
    await until(() => previews.builds()[0]?.state === "failed");
    expect((await registry.getDraft("demo-app"))?.digest).toBe(preview?.digest);
    expect(previews.builds()[0]?.issues.some((each) => each.code === "compile_error")).toBe(true);
    const text = await log();
    expect(text).toContain("Not accepted. The preview stays as it was");
    expect(text).toContain("[compile_error]");

    // Fixed: built again.
    await write({ "src/App.tsx": screen("Fixed") });
    await until(() => previews.builds()[0]?.state === "built");
    expect((await registry.getDraft("demo-app"))?.digest).not.toBe(preview?.digest);
  }, WAIT_MS);

  test("starts and console lines of the current preview go to the log; a discarded preview is no longer built", async () => {
    const { registry, previews, write, log, built, target, folder } = await setup();
    await previews.register(folder, target);
    const digest = (await registry.getDraft("demo-app"))?.digest ?? "";
    previews.mounted("demo-app", { digest, mode: "live", ok: true, issues: [] });
    expect(previews.console("demo-app", { digest, mode: "live", entries: [{ level: "warn", text: "two\nlines" }] })).toBe(true);
    // A frame of another version, not swapped out yet: not this preview's.
    expect(previews.console("demo-app", { digest: "0".repeat(64), mode: "live", entries: [{ level: "log", text: "old" }] })).toBe(false);
    await until(async () => (await log()).includes("console.warn"));
    const text = await log();
    expect(text).toContain("Started in the tab without errors.");
    expect(text).toContain("console.warn: two\n    lines");
    expect(text).not.toContain("old");

    await registry.discardDraft("demo-app");
    await previews.unwatch("demo-app", { dropLog: true });
    expect(await stat(join(folder, ...APP_PREVIEW_LOG.split("/"))).then(() => true, () => false)).toBe(false);
    await write({ "src/App.tsx": screen("After") });
    await sleep(QUIET_MS * 4);
    expect(built.length).toBe(1);
    expect(previews.builds()).toEqual([]);
  }, WAIT_MS);

  test("a working copy is watched before it has a preview: its first change makes one", async () => {
    const { registry, previews, write, target, folder } = await setup();
    await previews.watch(folder, { ...target, id: "demo-app" });
    expect(await registry.getDraft("demo-app")).toBeNull();
    await write({ "src/App.tsx": screen("Changed") });
    await until(async () => (await registry.getDraft("demo-app")) !== null);
    expect((await registry.getDraft("demo-app"))?.workspaceId).toBe("ws_1");
  }, WAIT_MS);
});
