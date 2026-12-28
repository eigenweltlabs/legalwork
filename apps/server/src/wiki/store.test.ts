import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { ServerConfig } from "../types.js";
import { WikiStore } from "./store.js";
import { StoredViewSchema } from "../views/schema.js";
import { prepareLocalProjects } from "../project-storage.js";
import { wikiForDirectory } from "./access.js";
import { buildWikiFilePolicy } from "./file-access-policy.js";
import { clearCanonicalPathCache } from "../canonical-path-cache.js";
import { recheckUnreachableFolders } from "./workspace-safety.js";

const roots: string[] = [], stores: WikiStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-wiki-")));
  roots.push(root);
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "wiki-client", hostToken: "wiki-host", configPath: join(root, "config", "server.json"),
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], workspaces: [], authorizedRoots: [], readOnly: false,
    startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const store = new WikiStore(config);
  stores.push(store);
  return { root, config, store };
}

describe("Markdown wiki store", () => {
  test("wiki migration preserves content, IDs and own-wiki policy across reopen and restore", async () => {
    const f = await fixture();
    const wiki = await f.store.create({ name: "Knowledge", root: join(f.root, "Connected wiki"), template: "blank" });
    await writeFile(join(wiki.root, "Preserved.md"), "Existing knowledge");
    await mkdir(join(wiki.root, ".legalwork"), { recursive: true });
    await writeFile(join(wiki.root, ".legalwork", "retained.txt"), "Local support");
    f.config.projectsDirectory = join(f.root, "homes");
    expect(await prepareLocalProjects(f.config)).toBe(true);
    const workspace = f.config.workspaces.find(item => item.id === wiki.workspaceId)!;
    expect(workspace.contentPath).toBe(wiki.root);
    expect(workspace.path).toBe(join(f.config.projectsDirectory, wiki.workspaceId));
    expect(await readFile(join(workspace.path, ".legalwork", "retained.txt"), "utf8")).toBe("Local support");
    expect(await readFile(join(wiki.root, "Preserved.md"), "utf8")).toBe("Existing knowledge");
    expect(wikiForDirectory(await f.store.list(), workspace.path, f.config.workspaces)?.id).toBe(wiki.id);
    expect((await buildWikiFilePolicy(await f.store.list(), workspace.path, [], f.config.workspaces)).ownRoot).toBe(wiki.root);
    await f.store.archive(wiki.id); await f.store.restoreWiki(wiki.id);
    const restored = f.config.workspaces.find(item => item.id === wiki.workspaceId)!;
    expect(restored).toMatchObject({ path: workspace.path, contentPath: wiki.root });
    expect((await f.store.get(wiki.id)).workspaceId).toBe(wiki.workspaceId);
    const created = await f.store.create({ name: "Local wiki", template: "blank" });
    const fresh = f.config.workspaces.find(item => item.id === created.workspaceId)!;
    expect(created.root).toBe(join(fresh.path, "files"));
  });
  test("a wiki created in its own project home is local again after a restart, with nothing left to migrate", async () => {
    const f = await fixture(); f.config.projectsDirectory = join(f.root, "homes");
    const created = await f.store.create({ name: "Legal Research", template: "blank" });
    // The next launch starts from the saved registry only (server.json has no entry for the wiki).
    const restarted: ServerConfig = { ...f.config, workspaces: [], authorizedRoots: [] };
    const store = new WikiStore(restarted); stores.push(store);
    await store.list({ publish: false });
    const workspace = restarted.workspaces.find(item => item.id === created.workspaceId);
    expect(workspace).toMatchObject({ path: join(f.config.projectsDirectory, created.workspaceId), contentPath: created.root });
    expect(restarted.workspaces.some(item => !item.contentPath)).toBe(false);
  });
  test("contributions flatten legacy paths, resolve collisions without overwrites and recover completed publication", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Research", template: "blank" });
    const assets = [{ path: "Sources/old-draft/a.pdf", data: Buffer.from("A") }, { path: "Sources/old-draft/b.pdf", data: Buffer.from("B") }];
    await store.writeAsset(wiki.id, "Sources/b.pdf", Buffer.from("Other"), "");
    const content = "# Finding\n\n## Source files\n\n- [Existing source](Sources/b.pdf)\n";
    const saved = await store.writeContribution(wiki.id, "Finding.md", content, "", assets);
    expect(saved.attachments.map(file => file.path)).toEqual(["Sources/a.pdf", "Sources/b (2).pdf"]);
    expect(saved.content).toContain("Sources/b%20%282%29.pdf");
    expect(saved.content).toContain("[Existing source](Sources/b.pdf)");
    expect(saved.content).not.toContain("old-draft");
    expect(saved.content).not.toContain("<!--");
    expect(await store.readAsset(wiki.id, "Sources/b.pdf")).toEqual(Buffer.from("Other"));
    expect(await store.readAsset(wiki.id, "Sources/b (2).pdf")).toEqual(Buffer.from("B"));
    // A status-write failure may leave a pending project draft after publication.
    expect((await store.writeContribution(wiki.id, "Finding.md", content, "", assets)).revision).toBe(saved.revision);
    expect((await store.snapshot(wiki.id)).assets).toHaveLength(3);
    await expect(store.writeContribution(wiki.id, "Finding.md", "# Stale", "", assets)).rejects.toMatchObject({ code: "wiki_revision_conflict" });
    const updated = await store.writeContribution(wiki.id, "Finding.md", saved.content.replace("# Finding", "# Updated finding"), saved.revision, []);
    expect(updated.content).toContain("Sources/b%20%282%29.pdf");
    const extended = await store.writeContribution(wiki.id, "Finding.md", updated.content, updated.revision, [{ path: "Sources/c.pdf", data: Buffer.from("C") }]);
    expect(extended.content).toContain("Sources/b%20%282%29.pdf");
    expect(extended.content).toContain("Sources/c.pdf");
    expect((extended.content.match(/## Source files/g) ?? [])).toHaveLength(1);
  });
  test("agent publication enforces approval even without attachments and rechecks setting changes", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Knowledge", template: "blank" });
    expect((await store.get(wiki.id)).requireAgentApproval).toBe(true);
    await expect(store.writeContribution(wiki.id, "Finding.md", "# Finding", "", [], true)).rejects.toMatchObject({ code: "human_review_required" });
    await store.update(wiki.id, { requireAgentApproval: false });
    await store.writeContribution(wiki.id, "Finding.md", "# Finding", "", [], true);
    await store.update(wiki.id, { requireAgentApproval: true });
    await expect(store.writeContribution(wiki.id, "Next.md", "# Next", "", [], true)).rejects.toMatchObject({ code: "human_review_required" });
  });
  test("a failed page write rolls back newly copied sources and permits a later retry", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Research", template: "blank" });
    const folder = join(wiki.root, "ReadOnly");
    await mkdir(folder);
    await chmod(folder, 0o500);
    const assets = [{ path: "Sources/source.pdf", data: Buffer.from("PDF") }];
    try {
      await expect(store.writeContribution(wiki.id, "ReadOnly/Finding.md", "# Finding", "", assets)).rejects.toBeDefined();
      await expect(store.readAsset(wiki.id, assets[0]!.path)).rejects.toMatchObject({ status: 404 });
    } finally { await chmod(folder, 0o700); }
    await store.writeContribution(wiki.id, "ReadOnly/Finding.md", "# Finding", "", assets);
    expect(await store.readAsset(wiki.id, assets[0]!.path)).toEqual(assets[0]!.data);
  });
  test("duplicating a dashboard or its folder assigns new IDs but retains same-wiki live queries", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Views", template: "blank" });
    const original = StoredViewSchema.parse({ version: 1, id: crypto.randomUUID(), updatedAt: 100, title: "Live overview", mode: "dashboard", catalog: "legalwork-1", program: 'root = Text("Overview")', queries: { rows: { fields: ["title"] } } });
    const bytes = Buffer.from(JSON.stringify(original));
    await store.writeAsset(wiki.id, "Dashboards/Overview.view.json", bytes, "");
    const file = await store.entry(wiki.id, "Dashboards/Overview.view.json");
    await store.changeEntry(wiki.id, { action: "copy", path: file.path, destination: "Dashboards/Overview copy.view.json", baseRevision: file.revision });
    const folder = await store.entry(wiki.id, "Dashboards");
    await store.changeEntry(wiki.id, { action: "copy", path: folder.path, destination: "Copies", baseRevision: folder.revision });
    const ids = new Set([original.id]);
    for (const path of ["Dashboards/Overview copy.view.json", "Copies/Overview.view.json", "Copies/Overview copy.view.json"]) {
      const copy = StoredViewSchema.parse(JSON.parse((await store.readAsset(wiki.id, path)).toString()));
      ids.add(copy.id); expect(copy.queries).toEqual(original.queries);
    }
    expect(ids.size).toBe(4);
    expect(await store.readAsset(wiki.id, file.path)).toEqual(bytes);
    await expect(store.changeEntry(wiki.id, { action: "copy", path: file.path, destination: "Wrong.json", baseRevision: file.revision })).rejects.toMatchObject({ code: "invalid_view_path" });
  });
  test("identifies default storage across canonical paths and keeps custom folders distinct", async () => {
    const { root, store } = await fixture();
    const managed = await store.create({ name: "Managed", template: "blank" });
    const custom = await store.create({ name: "Custom", template: "blank", root: join(root, "custom") });
    expect((await store.snapshot(managed.id)).wiki.isDefaultLocation).toBe(true);
    expect((await store.snapshot(custom.id)).wiki.isDefaultLocation).toBe(false);
    await store.update(managed.id, { name: "Renamed" });
    expect((await store.snapshot(managed.id)).wiki.isDefaultLocation).toBe(true);
  });

  test("wikis with the same name own distinct workspaces and retain them after rename and reopen", async () => {
    const { store, config } = await fixture();
    const first = await store.create({ name: "Firm knowledge" });
    const second = await store.create({ name: "Firm knowledge" });
    expect(second.workspaceId).not.toBe(first.workspaceId);
    expect(second.root).not.toBe(first.root);
    for (const wiki of [first, second]) {
      expect(config.workspaces.find(item => item.id === wiki.workspaceId)).toMatchObject({ path: wiki.root, preset: "wiki" });
    }
    await store.update(first.id, { name: "Renamed firm knowledge" });
    expect((await store.get(first.id)).workspaceId).toBe(first.workspaceId);
    await store.close();
    const reopened = new WikiStore(config);
    stores.push(reopened);
    expect((await reopened.list()).map(wiki => wiki.workspaceId)).toEqual([first.workspaceId, second.workspaceId]);
  });

  test("external agent batches update the watched tree, relations and indexed fields without a manual refresh", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Import", template: "firm" });
    const before = (await store.graph(wiki.id, undefined, true)).revision;
    await writeFile(join(wiki.root, "Clients/C001.md"), "---\ntype: client\nclient_id: C001\n---\n# Example client\n");
    await writeFile(join(wiki.root, "Matters/M001.md"), '---\ntype: matter\nclient: "[[Clients/C001.md]]"\nstage: active\n---\n# Example matter\n');
    await mkdir(join(wiki.root, "Attachments/Batch 1"), { recursive: true });
    await writeFile(join(wiki.root, "Attachments/Batch 1/source.pdf"), Buffer.from([0, 255, 1]));
    let revision = before;
    for (let attempt = 0; attempt < 100 && revision === before; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      revision = (await store.graph(wiki.id, undefined, true)).revision;
    }
    expect(revision).not.toBe(before);
    const snapshot = await store.snapshot(wiki.id);
    expect(snapshot.pages.find(page => page.path === "Matters/M001.md")?.properties.stage).toBe("active");
    expect(snapshot.assets.some(file => file.path === "Attachments/Batch 1/source.pdf")).toBe(true);
    expect(snapshot.folders).toContain("Attachments/Batch 1");
    const graph = await store.graph(wiki.id);
    if (graph.kind !== "snapshot") throw new Error("Expected graph snapshot");
    expect(graph.edges.some(edge => edge.source === "Matters/M001.md" && edge.target === "Clients/C001.md")).toBe(true);
  });

  test("graph polling observes edits, assets, folders and configuration without returning rich snapshots", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Graph", template: "blank" });
    const a = await store.write(wiki.id, "A.md", "# A\n[[B]]", "");
    await store.write(wiki.id, "B.md", "# B", "");
    const first = await store.graph(wiki.id);
    if (first.kind !== "snapshot") throw new Error("Expected initial graph");
    expect(first.nodes.map((node) => node.path)).toContain("A.md");
    expect(first.edges.some((edge) => edge.source === "A.md" && edge.target === "B.md")).toBe(true);
    expect(first.nodes.every((node) => node.properties !== undefined && !("excerpt" in node))).toBe(true);
    const contentBefore = (await store.graph(wiki.id, undefined, true)).revision;
    await store.write(wiki.id, "A.md", "# A\n[[B]]\nChanged body", a.revision);
    expect((await store.graph(wiki.id, undefined, true)).revision).not.toBe(contentBefore);
    expect(await store.graph(wiki.id, first.revision)).toEqual({ kind: "unchanged", revision: first.revision });
    let contentRevision = (await store.graph(wiki.id, undefined, true)).revision;
    await store.writeAsset(wiki.id, "scan.png", Buffer.from([0, 255]), "");
    expect((await store.graph(wiki.id, undefined, true)).revision).not.toBe(contentRevision);
    contentRevision = (await store.graph(wiki.id, undefined, true)).revision;
    await store.changeEntry(wiki.id, { action: "create-folder", path: "Empty" });
    expect((await store.graph(wiki.id, undefined, true)).revision).not.toBe(contentRevision);
    contentRevision = (await store.graph(wiki.id, undefined, true)).revision;
    await store.update(wiki.id, { name: "Renamed wiki" });
    expect((await store.graph(wiki.id, undefined, true)).revision).not.toBe(contentRevision);
    await writeFile(join(wiki.root, "B.md"), "# External edit");
    let external = await store.graph(wiki.id, first.revision);
    for (let attempt = 0; attempt < 30 && external.kind === "unchanged"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20)); external = await store.graph(wiki.id, first.revision);
    }
    expect(external.kind).toBe("delta");
    if (external.kind !== "delta") throw new Error("Expected external change delta");
    expect(external.nodes.some((node) => node.title === "External edit")).toBe(true);
    await rm(join(wiki.root, "B.md"));
    // Explicit snapshots still reconcile immediately, even before a watcher event arrives.
    expect((await store.snapshot(wiki.id)).pages.some((page) => page.path === "B.md")).toBe(false);
    const removed = await store.graph(wiki.id, external.revision);
    if (removed.kind !== "delta") throw new Error("Expected removal delta");
    expect(removed.removedNodes).toContain("B.md"); expect(removed.removedEdges).toHaveLength(1);
  });

  test("file explorer creates empty nested folders and copies or moves complete folder contents", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Explorer", template: "blank" });
    await store.changeEntry(wiki.id, { action: "create-folder", path: "Research/Empty" });
    expect((await store.snapshot(wiki.id)).folders).toContain("Research/Empty");
    const source = "---\nowner: Test\n---\n# Untouched\n";
    await store.write(wiki.id, "Research/Note.md", source, "");
    await store.write(wiki.id, "Research/Nested/Details.md", "# Details\n", "");
    const bytes = Buffer.from([0, 255, 12, 89]);
    await store.writeAsset(wiki.id, "Research/scan.png", bytes, "");
    const entry = await store.entry(wiki.id, "Research");
    await store.changeEntry(wiki.id, { action: "copy", path: entry.path, destination: "Research copy", baseRevision: entry.revision });
    expect((await store.read(wiki.id, "Research copy/Note.md")).content).toBe(source);
    expect((await store.read(wiki.id, "Research copy/Nested/Details.md")).content).toBe("# Details\n");
    expect(await store.readAsset(wiki.id, "Research copy/scan.png")).toEqual(bytes);
    expect((await store.snapshot(wiki.id)).folders).toContain("Research copy/Empty");
    await store.changeEntry(wiki.id, { action: "move", path: entry.path, destination: "Archive/Research", baseRevision: entry.revision });
    const snapshot = await store.snapshot(wiki.id);
    expect(snapshot.folders).toContain("Archive/Research/Empty");
    expect(snapshot.pages.some((page) => page.path === "Research/Note.md")).toBe(false);
    expect((await store.read(wiki.id, "Archive/Research/Note.md")).content).toBe(source);
    expect(await store.readAsset(wiki.id, "Archive/Research/scan.png")).toEqual(bytes);
    const file = await store.entry(wiki.id, "Archive/Research/Note.md");
    await store.changeEntry(wiki.id, { action: "copy", path: file.path, destination: "Note copy.md", baseRevision: file.revision });
    expect((await store.read(wiki.id, "Note copy.md")).content).toBe(source);
    await expect(store.changeEntry(wiki.id, { action: "copy", path: file.path, destination: "Note copy.md", baseRevision: file.revision })).rejects.toMatchObject({ code: "wiki_entry_exists" });
    expect((await store.read(wiki.id, "Note copy.md")).content).toBe(source);
  });

  test("folder actions reject stale revisions and occupied destinations without changing originals", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Conflicts" });
    const page = await store.write(wiki.id, "Work/Note.md", "# Original\n", "");
    const original = await store.entry(wiki.id, "Work");
    await store.write(wiki.id, page.path, "# Newer\n", page.revision);
    await expect(store.changeEntry(wiki.id, { action: "trash", path: original.path, baseRevision: original.revision })).rejects.toMatchObject({ code: "wiki_revision_conflict" });
    await store.changeEntry(wiki.id, { action: "create-folder", path: "Occupied" });
    const fresh = await store.entry(wiki.id, "Work");
    await expect(store.changeEntry(wiki.id, { action: "copy", path: fresh.path, destination: "Occupied", baseRevision: fresh.revision })).rejects.toMatchObject({ status: 409, code: "wiki_entry_exists" });
    expect((await store.snapshot(wiki.id)).folders).toContain("Occupied");
    await expect(store.changeEntry(wiki.id, { action: "move", path: fresh.path, destination: "Occupied", baseRevision: fresh.revision })).rejects.toMatchObject({ status: 409, code: "wiki_entry_exists" });
    await expect(store.changeEntry(wiki.id, { action: "copy", path: fresh.path, destination: "Work/Nested", baseRevision: fresh.revision })).rejects.toMatchObject({ code: "invalid_wiki_destination" });
    expect((await store.read(wiki.id, page.path)).content).toBe("# Newer\n");
    expect(await store.trash(wiki.id)).toEqual([]);
  });

  test("trash and restore retain page bytes, binary assets and empty directories without overwriting newer files", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Recover" });
    const page = await store.write(wiki.id, "Matter/Note.md", "# Kept verbatim\n", "");
    await store.writeAsset(wiki.id, "Matter/file.bin", Buffer.from([0, 255]), "");
    await store.changeEntry(wiki.id, { action: "create-folder", path: "Matter/Empty" });
    const entry = await store.entry(wiki.id, "Matter");
    await store.changeEntry(wiki.id, { action: "trash", path: entry.path, baseRevision: entry.revision });
    expect((await store.snapshot(wiki.id)).pages.some((item) => item.path === page.path)).toBe(false);
    expect((await store.files(wiki.id)).some((item) => item.path.includes("legalwork-trash"))).toBe(false);
    const [deleted] = await store.trash(wiki.id);
    expect(deleted?.path).toBe("Matter");
    await store.changeEntry(wiki.id, { action: "create-folder", path: "Matter" });
    await expect(store.changeEntry(wiki.id, { action: "restore", trashId: deleted.id })).rejects.toMatchObject({ status: 409, code: "wiki_entry_exists" });
    expect(await store.trash(wiki.id)).toHaveLength(1);
    await rm(join(wiki.root, "Matter"), { recursive: true });
    await store.changeEntry(wiki.id, { action: "restore", trashId: deleted.id });
    expect((await store.read(wiki.id, page.path)).content).toBe(page.content);
    expect(await store.readAsset(wiki.id, "Matter/file.bin")).toEqual(Buffer.from([0, 255]));
    expect((await store.snapshot(wiki.id)).folders).toContain("Matter/Empty");
    expect(await store.trash(wiki.id)).toEqual([]);
  });

  test("file actions reject traversal and symbolic links, including links inside folders", async () => {
    const { store, root } = await fixture(), wiki = await store.create({ name: "Safety" });
    const page = await store.write(wiki.id, "Work/Note.md", "# Original\n", "");
    const file = await store.entry(wiki.id, page.path);
    await expect(store.changeEntry(wiki.id, { action: "copy", path: page.path, destination: "../Outside.md", baseRevision: file.revision })).rejects.toMatchObject({ status: 400 });
    await symlink(root, join(wiki.root, "Work/Escape"), "dir");
    await expect(store.entry(wiki.id, "Work")).rejects.toMatchObject({ code: "unsafe_wiki_path" });
    await expect(store.changeEntry(wiki.id, { action: "create-folder", path: "Work/Escape/Created" })).rejects.toMatchObject({ code: "unsafe_wiki_path" });
    expect((await store.read(wiki.id, page.path)).content).toBe(page.content);
  });

  test("creates portable starter files, registers a wiki workspace, and forgets without deleting content", async () => {
    const { root, config, store } = await fixture();
    const wiki = await store.create({ name: "VC knowledge", root: join(root, "content"), template: "firm" });
    expect(config.workspaces.find((workspace) => workspace.id === wiki.workspaceId)?.path).toBe(wiki.root);
    const registry = await readFile(store.path, "utf8");
    expect(registry).toContain("wikis:");
    const configMarkdown = await readFile(join(wiki.root, "Wiki.md"), "utf8");
    expect(configMarkdown).toContain("VC knowledge");
    expect(configMarkdown).not.toContain("workspaceId");
    expect(configMarkdown).not.toContain(wiki.root);
    const snapshot = await store.snapshot(wiki.id);
    expect(snapshot.pages.some((page) => page.path === "Structure.md")).toBe(true);
    expect(snapshot.pages.some((page) => page.path === "Skills/wiki-capture/SKILL.md")).toBe(true);
    expect(snapshot.pages.some((page) => page.path === "Skills/wiki-setup/SKILL.md")).toBe(true);
    const original = await store.write(wiki.id, "Recover.md", "# Recover\n", "");
    await store.forget(wiki.id);
    expect(await store.list()).toEqual([]);
    expect(await readFile(join(wiki.root, "Structure.md"), "utf8")).toContain("How this wiki is organized");
    const reattached = await store.create({ name: "Reattached", root: wiki.root, attach: true });
    expect(reattached.id).toBe(wiki.id);
    expect((await store.history(reattached.id, original.path))).toHaveLength(1);
  });

  test("attaching to a shared folder preserves local originals and seeds no starter files", async () => {
    const { root, store } = await fixture();
    const folder = join(root, "existing");
    await mkdir(folder);
    await writeFile(join(folder, "Original.md"), "# Original\n");
    const wiki = await store.create({ name: "Shared", root: folder, attach: true, sync: { workspaceId: "project", connectionId: "team", path: "Knowledge" } });
    expect((await store.files(wiki.id)).map((file) => file.path)).toEqual(["Original.md"]);
    expect(await readFile(join(folder, "Original.md"), "utf8")).toBe("# Original\n");
  });

  test("project selection persists in the registry and wiki/project folder overlaps fail safely", async () => {
    const { root, config, store } = await fixture();
    const project = join(root, "project");
    await mkdir(project);
    config.workspaces.push({ id: "project", name: "Project", path: project, preset: "starter", workspaceType: "local" });
    await expect(store.create({ name: "Nested", root: join(project, "Wiki") })).rejects.toMatchObject({ status: 409, code: "wiki_workspace_overlap" });
    const wiki = await store.create({ name: "Independent", root: join(root, "independent") });
    await store.update(wiki.id, { projectWorkspaceIds: ["project"] });
    expect((await store.get(wiki.id)).projectWorkspaceIds).toEqual(["project"]);
    await store.update(wiki.id, { projectWorkspaceIds: [] });
    expect((await store.get(wiki.id)).projectWorkspaceIds).toEqual([]);
    await store.update(wiki.id, { projectWorkspaceIds: null });
    expect((await store.get(wiki.id)).projectWorkspaceIds).toBe(null);
    config.workspaces.push({ id: "bypass", name: "Bypass", path: wiki.root, preset: "starter", workspaceType: "local" });
    await expect(store.list()).rejects.toMatchObject({ status: 409, code: "wiki_workspace_overlap" });
  });

  /** Every lookup at or below `folder` fails the way Windows reports a network drive that does not answer. */
  function unreachableDrive(folder: string, code = "UNKNOWN") {
    const original = fs.realpath;
    const lookups = { count: 0 };
    const reject = async (path: string) => {
      // A drive letter that is gone has no parent that could be resolved instead.
      const gone = code === "ENOENT" && folder.startsWith(path);
      if (!gone && path !== folder && !path.startsWith(folder + sep)) return original(path);
      lookups.count++;
      throw Object.assign(new Error(`${code}: unknown error, realpath`), { code });
    };
    clearCanonicalPathCache();
    const spy = spyOn(fs, "realpath").mockImplementation(reject as typeof original);
    return { lookups, reconnect: () => spy.mockRestore() };
  }

  test.each(["UNKNOWN", "EACCES", "ENOENT"])("a project on a drive that cannot be reached (%s) leaves the wikis listed, and its real folder is checked once the drive is back", async (code) => {
    const { root, config, store } = await fixture();
    const wiki = await store.create({ name: "Knowledge", root: join(root, "knowledge") });
    const home = join(root, "home"), alias = join(root, "Drive");
    await mkdir(home);
    // The drive's folder really is the wiki, which its path does not show.
    await symlink(wiki.root, alias, process.platform === "win32" ? "junction" : "dir");
    const drive = unreachableDrive(alias, code);
    try {
      config.workspaces.push({ id: "project", name: "Project", path: home, contentPath: alias, preset: "starter", workspaceType: "local" });
      expect((await store.list({ publish: false })).map(item => item.id)).toEqual([wiki.id]);
      // Later requests do not wait for the drive again.
      const before = drive.lookups.count;
      expect((await store.list()).map(item => item.id)).toEqual([wiki.id]);
      expect(drive.lookups.count).toBe(before);
      await recheckUnreachableFolders();
      expect((await store.list()).map(item => item.id)).toEqual([wiki.id]);
    } finally { drive.reconnect(); }
    await recheckUnreachableFolders();
    await expect(store.list()).rejects.toMatchObject({ status: 409, code: "wiki_workspace_overlap" });
  });

  test("a wiki and a project on an unreachable drive are compared by their paths as written", async () => {
    const { root, config, store } = await fixture();
    const wiki = await store.create({ name: "Knowledge", root: join(root, "Drive", "Knowledge") });
    const drive = unreachableDrive(join(root, "Drive"));
    try {
      config.workspaces.push({ id: "beside", name: "Beside", path: join(root, "Drive", "Matter"), preset: "starter", workspaceType: "local" });
      expect((await store.list()).map(item => item.id)).toEqual([wiki.id]);
      config.workspaces.push({ id: "around", name: "Around", path: join(root, "Drive"), preset: "starter", workspaceType: "local" });
      await expect(store.list()).rejects.toMatchObject({ status: 409, code: "wiki_workspace_overlap" });
    } finally { drive.reconnect(); await recheckUnreachableFolders(); }
  });

  test("only wikis.md itself reports an unreadable registry", async () => {
    const { store } = await fixture();
    await store.create({ name: "Knowledge" });
    await writeFile(store.path, "---\nwikis: [unfinished\n---\n");
    await expect(store.list()).rejects.toMatchObject({ status: 500, code: "wiki_registry_unreadable" });
    await writeFile(store.path, "---\nwikis:\n  - name: No folder\n---\n");
    await expect(store.list()).rejects.toMatchObject({ status: 500, code: "wiki_registry_unreadable" });
    await rm(store.path); await mkdir(store.path);
    await expect(store.list()).rejects.toMatchObject({ status: 500, code: "wiki_registry_unreadable" });
  });

  test("indexes properties, body and property links, resolves aliases, and searches full content", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Index" });
    const source = "---\ntype: process\nowner: '[[People/Ada.md]]'\npractice: venture\nreviewed: 2026-10-07\n---\n# Financing\n\nSee [[Partner]] and [Ada](../People/Ada.md).\n\nLiquidation preferences.\n";
    await store.write(wiki.id, "Processes/Financing.md", source, "");
    await store.write(wiki.id, "People/Ada.md", "---\naliases: [Partner]\ntype: person\n---\n# Ada\n", "");
    await store.write(wiki.id, "People/Other.md", "# Ada\n", "");
    const snapshot = await store.snapshot(wiki.id), page = snapshot.pages.find((item) => item.path === "Processes/Financing.md");
    expect(page?.properties.reviewed).toBe("2026-10-07");
    expect(page?.links).toHaveLength(3);
    expect(page?.links.every((link) => link.resolved && link.target === "People/Ada.md")).toBe(true);
    expect(page?.links.find((link) => link.property === "owner")).toBeDefined();
    expect((await store.search(wiki.id, "Liquidation", "process")).map((item) => item.path)).toEqual(["Processes/Financing.md"]);
    expect((await store.search(wiki.id, 'preferences" OR *', "process"))).toEqual([]);
    expect((await store.read(wiki.id, "Processes/Financing.md")).content).toBe(source);
    const imported = "\uFEFF---\r\ntype: deal\r\nstage: closing\r\n...\r\n# Imported deal\r\n";
    await store.write(wiki.id, "Imported.md", imported, "");
    expect((await store.snapshot(wiki.id)).pages.find((item) => item.path === "Imported.md")?.properties.stage).toBe("closing");
    expect((await store.read(wiki.id, "Imported.md")).content).toBe(imported);
  });

  test("serialized compare-and-save rejects stale edits and simultaneous creations", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Concurrency" });
    const initial = await store.write(wiki.id, "Concurrent.md", "# Original\n", "");
    const writes = await Promise.allSettled([
      store.write(wiki.id, "Concurrent.md", "# First\n", initial.revision),
      store.write(wiki.id, "Concurrent.md", "# Second\n", initial.revision),
    ]);
    expect(writes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(writes.filter((item) => item.status === "rejected")).toHaveLength(1);
    await expect(store.write(wiki.id, "Concurrent.md", "# Overwrite\n", "")).rejects.toMatchObject({ status: 409 });
    await expect(store.remove(wiki.id, "Concurrent.md", initial.revision)).rejects.toMatchObject({ status: 409 });
    const creates = await Promise.allSettled([store.write(wiki.id, "New.md", "A", ""), store.write(wiki.id, "New.md", "B", "")]);
    expect(creates.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  });

  test("retired view definitions remain ordinary editable metadata without a snapshot projection", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Views" });
    const source = "---\nviews:\n  - name: Deals\n    type: kanban\n    filter: { type: deal, practice: venture }\n    columns: [lead, closing, completed]\n    groupBy: stage\n---\n# My deal board\n";
    await store.write(wiki.id, "Views/Deals.md", source, "");
    const first = await store.snapshot(wiki.id);
    expect(first).not.toHaveProperty("views");
    expect((await store.read(wiki.id, "Views/Deals.md")).content).toBe(source);
    expect(first.pages.find(page => page.path === "Views/Deals.md")?.properties.views).toEqual([{ name: "Deals", type: "kanban", filter: { type: "deal", practice: "venture" }, columns: ["lead", "closing", "completed"], groupBy: "stage" }]);
    await writeFile(join(wiki.root, "Views/Deals.md"), source.replace("practice: venture", "practice: litigation"));
    const next = await store.snapshot(wiki.id);
    expect(next.pages.find(page => page.path === "Views/Deals.md")?.revision).not.toBe(first.pages.find(page => page.path === "Views/Deals.md")?.revision);
    expect((await store.read(wiki.id, "Views/Deals.md")).content).toBe(source.replace("practice: venture", "practice: litigation"));
  });

  test("records external edits and deletions, recovers deleted pages, and keeps history across restarts", async () => {
    const { store, config } = await fixture(), wiki = await store.create({ name: "History" });
    await store.write(wiki.id, "History.md", "# First\n", "");
    await writeFile(join(wiki.root, "History.md"), "# External edit\n");
    const external = await store.snapshot(wiki.id);
    expect(external.pages.find((page) => page.path === "History.md")?.title).toBe("External edit");
    await rm(join(wiki.root, "History.md"));
    expect((await store.snapshot(wiki.id)).pages.some((page) => page.path === "History.md")).toBe(false);
    const history = await store.history(wiki.id, "History.md");
    expect(history.map((revision) => revision.action)).toEqual(["delete", "write", "write"]);
    expect((await store.history(wiki.id)).some((revision) => revision.path === "History.md" && revision.action === "delete")).toBe(true);
    const first = history[history.length - 1];
    const restored = await store.restore(wiki.id, "History.md", first.id, "");
    expect(restored.content).toBe("# First\n");
    await store.close();
    const reopened = new WikiStore(config);
    stores.push(reopened);
    expect((await reopened.snapshot(wiki.id)).pages.find((page) => page.path === "History.md")?.title).toBe("First");
    expect((await reopened.history(wiki.id, "History.md"))[0].action).toBe("restore");
    const other = await reopened.create({ name: "Other" });
    await expect(reopened.restore(other.id, "History.md", first.id, "")).rejects.toMatchObject({ status: 404 });
  });

  test("rejects traversal, hidden paths and symlink escapes for pages and assets", async () => {
    const { root, store } = await fixture(), wiki = await store.create({ name: "Safety" });
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "Secret.md"), "secret");
    await symlink(outside, join(wiki.root, "Escape"), "dir");
    await symlink(join(outside, "Secret.md"), join(wiki.root, "Linked.md"));
    for (const path of ["../Secret.md", "/etc/passwd", "Folder/../../Secret.md", ".opencode/config.md", "Folder\\Secret.md"]) {
      await expect(store.readAsset(wiki.id, path)).rejects.toMatchObject({ status: 400 });
      await expect(store.write(wiki.id, path, "bad", "")).rejects.toMatchObject({ status: 400 });
    }
    await expect(store.read(wiki.id, "Escape/Secret.md")).rejects.toMatchObject({ status: 403 });
    await expect(store.write(wiki.id, "Escape/New.md", "bad", "")).rejects.toMatchObject({ status: 403 });
    await expect(store.read(wiki.id, "Linked.md")).rejects.toMatchObject({ status: 403 });
    expect((await store.snapshot(wiki.id)).warnings.join(" ")).toContain("symbolic links");
    expect(await readFile(join(outside, "Secret.md"), "utf8")).toBe("secret");
  });

  test("asset bytes round-trip with compare-and-save and malformed YAML stays editable", async () => {
    const { store } = await fixture(), wiki = await store.create({ name: "Assets" });
    const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
    await store.writeAsset(wiki.id, "Attachments/scan.png", bytes, "");
    expect(await store.readAsset(wiki.id, "Attachments/scan.png")).toEqual(bytes);
    await expect(store.writeAsset(wiki.id, "Attachments/scan.png", Buffer.from("overwrite"), "")).rejects.toMatchObject({ status: 409 });
    expect((await store.snapshot(wiki.id)).assets.find((asset) => asset.path === "Attachments/scan.png")?.size).toBe(bytes.length);
    const invalid = "---\ntype: [broken\n---\n# Still editable\n";
    await store.write(wiki.id, "Broken.md", invalid, "");
    expect((await store.read(wiki.id, "Broken.md")).content).toBe(invalid);
    expect((await store.snapshot(wiki.id)).warnings.some((warning) => warning.startsWith("Broken.md:"))).toBe(true);
  });
});

test("deleted wikis restore their files, history, identity and settings after restart", async () => {
  const { store, config } = await fixture();
  const wiki = await store.create({ name: "Restore me", template: "firm" });
  await store.write(wiki.id, "Note.md", "# Retained content", "");
  await store.writeAsset(wiki.id, "scan.pdf", Buffer.from([0, 1, 255]), "");
  await store.update(wiki.id, { allowInProjects: false });
  await store.archive(wiki.id);
  expect(await store.list()).toEqual([]);
  expect(config.workspaces.some(item => item.id === wiki.workspaceId)).toBe(false);
  await expect(store.read(wiki.id, "Note.md")).rejects.toMatchObject({ status: 404 });
  expect(await store.deleted()).toMatchObject([{ wiki: { id: wiki.id, allowInProjects: false } }]);
  await expect(store.create({ name: "Duplicate", root: wiki.root, attach: true })).rejects.toMatchObject({ status: 409 });
  const other = await store.create({ name: "Unrelated" });
  await store.forget(other.id);
  await store.close();
  const reopened = new WikiStore(config); stores.push(reopened);
  const restored = await reopened.restoreWiki(wiki.id);
  expect(restored.workspaceId).toBe(wiki.workspaceId);
  expect(restored.root).toBe(wiki.root);
  expect(restored.allowInProjects).toBe(false);
  expect((await reopened.read(wiki.id, "Note.md")).content).toBe("# Retained content");
  expect(await readFile(join(wiki.root, "scan.pdf"))).toEqual(Buffer.from([0, 1, 255]));
  expect((await reopened.history(wiki.id, "Note.md")).length).toBeGreaterThan(0);
  expect(await reopened.deleted()).toEqual([]);
});

test("full text search ranks titles, finds deep body passages, phrases, prefixes and Unicode without raw FTS injection", async () => {
  const { store } = await fixture(), wiki = await store.create({ name: "Search", template: "blank" });
  await store.write(wiki.id, "A.md", "# Notes\n\n" + "Background information. ".repeat(200) + "\nA fiduciary duty arises in this relationship. Übertragung prüfen.\n", "");
  await store.write(wiki.id, "B.md", "# Fiduciary duties\n\nPractical guidance for trustees.\n", "");
  await store.write(wiki.id, "C.md", "# Another note\n\nA duty about fiduciary responsibilities.\n", "");
  const ranked = await store.search(wiki.id, "fiduciar");
  expect(ranked[0].path).toBe("B.md");
  expect(ranked.find(page => page.path === "A.md")?.excerpt).toContain("fiduciary duty");
  expect(ranked.find(page => page.path === "A.md")?.excerpt.length).toBeLessThan(600);
  expect((await store.search(wiki.id, '"fiduciary duty"')).map(page => page.path)).toEqual(["A.md"]);
  expect((await store.search(wiki.id, "Übertragung")).map(page => page.path)).toEqual(["A.md"]);
  expect(await store.search(wiki.id, '" OR * NEAR( --')).toEqual([]);
  expect(await store.search(wiki.id, "!!!")).toEqual([]);
});

test("search stops at 500 ranked pages, cuts excerpts only for them and returns the snapshot's resolved pages", async () => {
  const { store } = await fixture(), wiki = await store.create({ name: "Large search", template: "blank" });
  // The pages arrive in the folder, as from a synced or copied wiki: saving 620 pages one by one through
  // the store took this test over its time limit on a slow runner, and saving is not what it checks.
  await mkdir(join(wiki.root, "Pages"), { recursive: true });
  for (let i = 0; i < 620; i++) await writeFile(join(wiki.root, `Pages/P${String(i).padStart(3, "0")}.md`), `# Page ${i}\n\nAudit clause ${i}. See [[Pages/P000]].\n`);
  const hits = await store.search(wiki.id, "audit");
  expect(hits).toHaveLength(500);
  expect(hits.every(hit => hit.excerpt.includes("Audit clause"))).toBe(true);
  const snapshot = await store.snapshot(wiki.id), page = snapshot.pages.find(item => item.path === hits[0].path)!;
  expect({ ...hits[0], score: undefined, excerpt: undefined }).toEqual({ ...page, score: undefined, excerpt: undefined });
  expect(hits[0].links[0]).toMatchObject({ target: "Pages/P000.md", resolved: true });
  expect((await store.search(wiki.id, "")).length).toBe(snapshot.pages.length);
});

test("search excerpts are cut around the first match, also deep inside a large page", async () => {
  const { searchExcerpt } = await import("./store.js");
  const long = "Opening words. " + "filler text here ".repeat(100000) + "the governing law of England applies " + "tail words ".repeat(100);
  const excerpt = searchExcerpt(['"governing law"'])(long);
  expect(excerpt).toContain("governing law of England");
  expect(excerpt.startsWith(" … ")).toBe(true);
  expect(excerpt.endsWith(" … ")).toBe(true);
  expect(excerpt.length).toBeLessThan(600);
  expect(searchExcerpt(["gover"])("# Title\n\nGoverning rules.")).toBe("# Title\n\nGoverning rules.");
  expect(searchExcerpt(["zzz"])("No match here.")).toBe("No match here.");
});

test("the wiki list reuses a snapshot until the wiki changes", async () => {
  const { store } = await fixture(), wiki = await store.create({ name: "Listed", template: "blank" });
  await store.write(wiki.id, "A.md", "# A\n", "");
  // File watcher events of the write above can arrive a little later and count as a change.
  let first = await store.listedSnapshot(wiki.id);
  for (let i = 0; i < 20; i++) { await new Promise(resolve => setTimeout(resolve, 50)); const next = await store.listedSnapshot(wiki.id); if (next === first) break; first = next; }
  expect(await store.listedSnapshot(wiki.id)).toBe(first);
  await store.write(wiki.id, "B.md", "# B\n", "");
  const second = await store.listedSnapshot(wiki.id);
  expect(second).not.toBe(first);
  expect(second.wiki.pageCount).toBe(first.wiki.pageCount + 1);
});

test("forgetting and reattaching a default local wiki retains its engine workspace", async () => {
  const f = await fixture(); f.config.projectsDirectory = join(f.root, "homes");
  const wiki = await f.store.create({ name: "Default local", template: "blank" });
  const before = f.config.workspaces.find(workspace => workspace.id === wiki.workspaceId)!;
  await writeFile(join(before.path, "retained.txt"), "Local engine output");
  await f.store.forget(wiki.id);
  const restored = await f.store.create({ name: "Reattached", root: wiki.root, attach: true });
  expect(restored.id).toBe(wiki.id); expect(restored.workspaceId).toBe(wiki.workspaceId);
  expect(f.config.workspaces.find(workspace => workspace.id === restored.workspaceId)?.path).toBe(before.path);
  expect(await readFile(join(before.path, "retained.txt"), "utf8")).toBe("Local engine output");
});

describe("A wiki's folders", () => {
  test.skipIf(process.platform !== "darwin" && process.platform !== "win32")("a wiki can link LegalStorage directly but cannot reuse its OS mirror", async () => {
    const { root, store } = await fixture();
    const mount = process.platform === "win32"
      ? join(root, "legalstorage-explorer", "a".repeat(64), "LegalStorage")
      : join(root, "Library", "CloudStorage", "LegalWork-LegalStorage");
    await mkdir(mount, { recursive: true });
    const alias = join(root, "Shortcut");
    await symlink(mount, alias, process.platform === "win32" ? "junction" : "dir");
    const error = { code: "legal_storage_native_folder" };
    await expect(store.create({ name: "Test", root: join(alias, "Missing"), template: "blank" })).rejects.toMatchObject(error);
    await expect(realpath(join(mount, "Missing"))).rejects.toMatchObject({ code: "ENOENT" });
    const wiki = await store.create({ name: "Allowed", template: "blank" });
    await expect(store.update(wiki.id, { folders: [{ kind: "local", name: "Client", path: alias }] })).rejects.toMatchObject(error);
    const saved = await store.update(wiki.id, { folders: [{ kind: "storage", rootId: "firm", name: "Client", path: "Client" }] });
    expect(saved.folders).toMatchObject([{ kind: "storage", rootId: "firm", path: "Client" }]);
  });

  test("are kept as chosen, each once, by their real path here; a folder in the wiki is refused; the agent's file tools may use them", async () => {
    const { root, config, store } = await fixture();
    const wiki = await store.create({ name: "Research", root: join(root, "content"), template: "blank" });
    const sources = join(root, "Quellen");
    await mkdir(join(sources, "Urteile"), { recursive: true });
    const saved = await store.update(wiki.id, { folders: [
      { kind: "local", name: "Quellen", path: join(sources, "Urteile", "..") },
      { kind: "local", name: "Quellen", path: sources },
      { kind: "storage", name: "Mandate", rootId: "team:abc", path: "/Mandate/Acme/" },
    ] });
    expect(saved.folders?.map(({ id: _id, ...folder }) => folder)).toEqual([
      { kind: "local", name: "Quellen", path: sources },
      { kind: "storage", name: "Mandate", rootId: "team:abc", path: "Mandate/Acme" },
    ]);
    // Kept by id when saved again; gone when left out.
    const kept = await store.update(wiki.id, { folders: [saved.folders![1]] });
    expect(kept.folders).toEqual([saved.folders![1]]);
    expect((await store.get(wiki.id)).folders).toEqual([saved.folders![1]]);
    await expect(store.update(wiki.id, { folders: [{ kind: "local", name: "Seiten", path: wiki.root }] })).rejects.toMatchObject({ code: "wiki_folder_in_wiki" });
    // A folder the wiki has stays while its drive is away, so the other settings still save.
    const away = join(root, "Laufwerk");
    await mkdir(away);
    const [onDrive] = (await store.update(wiki.id, { folders: [{ kind: "local", name: "Laufwerk", path: away }] })).folders!;
    await rm(away, { recursive: true });
    expect((await store.update(wiki.id, { folders: [onDrive], requireAgentApproval: false })).folders).toEqual([onDrive]);
    await expect(store.update(wiki.id, { folders: [{ kind: "local", name: "Fehlt", path: join(root, "Fehlt") }] })).rejects.toMatchObject({ code: "wiki_folder_missing" });

    await store.update(wiki.id, { folders: [{ kind: "local", name: "Quellen", path: sources }] });
    // What the engine's folder rules open to the wiki's chats (legalwork-runtime-config.ts), and to no other workspace.
    const { wikiWorkspaceFolders } = await import("./folders.js");
    expect(await wikiWorkspaceFolders(config, wiki.workspaceId)).toEqual([sources]);
    expect(await wikiWorkspaceFolders(config, "another-project")).toEqual([]);
    const { assertWikiNativeFileAccess } = await import("./native-project-guard.js");
    await expect(assertWikiNativeFileAccess(wiki.root, "write", { filePath: join(sources, "Urteile", "Notiz.md") }, wiki.root, wiki.root, [sources])).resolves.toBeUndefined();
    await expect(assertWikiNativeFileAccess(wiki.root, "read", { filePath: join(root, "anderes.txt") }, wiki.root, wiki.root, [sources])).rejects.toMatchObject({ code: "wiki_native_project_access" });
  });
});
