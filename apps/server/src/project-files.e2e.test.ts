import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type StartedServer } from "./server.js";
import type { ServerConfig } from "./types.js";
import { projectFileLinkSchema } from "@legalwork/types/project-files";
import { serverSentEvents, syncPokeOf } from "@legalwork/types/sync-events";
import { StoredViewSchema } from "./views/schema.js";
import { ViewRepository, workspaceViewFiles } from "./views/repository.js";

const roots: string[] = [];
const servers: StartedServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function serve(readOnly = false) {
  const root = await mkdtemp(join(tmpdir(), "project-files-api-")); roots.push(root);
  const source = join(root, "source"), target = join(root, "target");
  await mkdir(source); await mkdir(target); await mkdir(join(target, "Folder"));
  await writeFile(join(source, "contract.md"), "Original");
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "test_project_files", hostToken: "test_project_host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"],
    workspaces: [{ id: "source", name: "Source", path: source, preset: "starter", workspaceType: "local" }, { id: "target", name: "Target", path: target, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [root], readOnly, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const server = await startServer(config); servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const request = (route: string, body?: object, token = config.token) => fetch(`${base}/workspace/target/files/${route}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { source, target, request, base, token: config.token };
}
const sourceRef = { projectId: "source", workspaceId: "source", path: "contract.md", name: "contract.md" };

test("saving the first project note notifies the desktop and makes the note listable", async () => {
  const { request, base, token } = await serve();
  const controller = new AbortController();
  const stream = await fetch(`${base}/sync/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
  });
  expect(stream.status).toBe(200);
  const reader = stream.body?.getReader();
  if (!reader) throw new Error("Expected a sync event stream");
  try {
    expect((await request("list?path=Notes")).status).toBe(404);
    const path = "Notes/Meeting notes.md";
    // The project note tool saves via this same file endpoint.
    const saved = await request("content", { path, content: "# Meeting notes\n\nFollow up next week." });
    expect(saved.status).toBe(200);
    let notified = false;
    const feed = serverSentEvents(data => { notified ||= syncPokeOf(data)?.projectNotes === true; });
    const decoder = new TextDecoder();
    while (!notified) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The sync stream closed before notifying the desktop");
      feed(decoder.decode(chunk.value, { stream: true }));
    }
    const listing = await request("list?path=Notes");
    expect(await listing.json()).toMatchObject({ entries: [{ kind: "file", path }] });
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }
});

test("dashboard imports and same-project copies have independent IDs, safe source links and no overwrites", async () => {
  const { source, target, request, base } = await serve();
  const original = StoredViewSchema.parse({ version: 1, id: crypto.randomUUID(), updatedAt: 100, title: "Overview", mode: "dashboard", catalog: "legalwork-1", program: 'page = @Stack(Text("Overview"))', queries: {}, datasets: {
    matters: { rows: [{ title: "Original matter" }], total: 1, revision: "source-1", asOf: 100, truncated: false, sources: [{ path: "Matter.md", revision: "matter-1" }], sourceOwner: { kind: "workspace", id: "source" }, sourceServerUrl: base },
  } });
  const bytes = Buffer.from(JSON.stringify(original));
  await writeFile(join(source, "Overview.view.json"), bytes);
  const body = { source: { ...sourceRef, path: "Overview.view.json" }, dataBase64: bytes.toString("base64") };
  for (const path of ["Folder/Overview.view.json", "Folder/Overview (2).view.json"]) {
    const response = await request("import", { ...body, path });
    expect(response.status).toBe(201); await response.arrayBuffer();
  }
  expect((await request("import", { ...body, path: "Folder/Overview.view.json" })).status).toBe(409);
  expect((await request("import", { ...body, path: "Folder/Overview.json" })).status).toBe(400);
  const copied = await request("copy", { path: "Folder/Overview.view.json", targetPath: "Folder/Copy.view.json" });
  expect(copied.status).toBe(201); await copied.arrayBuffer();
  const repo = new ViewRepository({ kind: "workspace", id: "target" }, workspaceViewFiles(target));
  const list = await repo.list();
  expect(list.issues).toEqual([]); expect(list.items).toHaveLength(3);
  expect(new Set([original.id, ...list.items.map(item => item.id)]).size).toBe(4);
  for (const item of list.items) expect(await repo.read(item.id)).toMatchObject({
    program: '# legalwork-openui:1\nroot = page\npage = Stack([Text("Overview")])', datasets: original.datasets,
  });
  const broken = Buffer.from(JSON.stringify({ ...original, program: 'page = Missing("Overview")' }));
  expect((await request("import", { path: "Broken.view.json", dataBase64: broken.toString("base64") })).status).toBe(400);
  await expect(readFile(join(target, "Broken.view.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(source, "Overview.view.json"))).toEqual(bytes);
});

test("external dashboard imports never rebind unknown source links or execute foreign live queries", async () => {
  const { target, request } = await serve();
  const original = StoredViewSchema.parse({ version: 1, id: crypto.randomUUID(), updatedAt: 100, title: "External", mode: "dashboard", catalog: "legalwork-1", program: 'root = Text("External")', queries: {}, datasets: { rows: { rows: [], total: 0, revision: "r1", asOf: 100, truncated: false } } });
  const imported = await request("import", { path: "External.view.json", dataBase64: Buffer.from(JSON.stringify(original)).toString("base64") });
  expect(imported.status).toBe(201); await imported.arrayBuffer();
  expect(StoredViewSchema.parse(JSON.parse(await readFile(join(target, "External.view.json"), "utf8"))).datasets?.rows.sourceServerUrl).toBe("");
  const live = { ...original, queries: { missing: { fields: ["title"] } } };
  const rejected = await request("import", { path: "Live.view.json", dataBase64: Buffer.from(JSON.stringify(live)).toString("base64") });
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ code: "invalid_view_import" });
  await expect(readFile(join(target, "Live.view.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("file-session batch writes serialize revision checks for concurrent editors", async () => {
  const { target, request, base, token } = await serve();
  await writeFile(join(target, "shared.md"), "Before");
  const session = (await (await request("sessions", { write: true })).json()).session;
  const batch = (operation: string, body: object) => fetch(`${base}/files/sessions/${session.id}/${operation}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).then(response => response.json());
  const before = (await batch("read-batch", { paths: ["shared.md"] })).items[0];
  expect(before.ok).toBe(true);
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => batch("write-batch", { writes: [{ path: "shared.md", contentBase64: Buffer.from(`After ${index}`).toString("base64"), ifMatchRevision: before.revision }] })));
  const items = results.flatMap(result => result.items);
  expect(items.filter(item => item.ok)).toHaveLength(1);
  expect(items.filter(item => item.code === "conflict")).toHaveLength(7);
});

test("concurrent no-overwrite moves to one destination preserve the other source files", async () => {
  const { target, request, base, token } = await serve();
  const session = (await (await request("sessions", { write: true })).json()).session;
  const names = Array.from({ length: 8 }, (_, index) => `source-${index}.md`);
  await Promise.all(names.map(name => writeFile(join(target, name), name)));
  const results = await Promise.all(names.map(from => fetch(`${base}/files/sessions/${session.id}/ops`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ operations: [{ type: "rename", from, to: "Folder/same.md", overwrite: false }] }),
  }).then(response => response.json())));
  expect(results.flatMap(result => result.items).filter(item => item.ok)).toHaveLength(1);
  expect(results.flatMap(result => result.items).filter(item => item.code === "file_exists")).toHaveLength(7);
  const winner = await readFile(join(target, "Folder/same.md"), "utf8");
  for (const name of names.filter(name => name !== winner)) expect(await readFile(join(target, name), "utf8")).toBe(name);
});

test("cross-project API links persist, deduplicate and rename independently of original bytes", async () => {
  const { source, request } = await serve();
  expect((await request("links", undefined, "wrong-token")).status).toBe(401);
  const body = { name: "Reference", folder: "Folder", source: sourceRef };
  for (let i = 0; i < 2; i++) { const response = await request("links", body); expect(response.status).toBe(200); await response.arrayBuffer(); }
  const links = await (await request("links")).json();
  expect(links.links).toHaveLength(1);
  const link = projectFileLinkSchema.parse(links.links[0]);
  const renamed = await request("links", { ...link, name: "Renamed reference" });
  expect(renamed.status).toBe(200); await renamed.arrayBuffer();
  expect((await (await request("links")).json()).links[0].name).toBe("Renamed reference");
  const removed = await request("links", { id: link.id, remove: true });
  expect(removed.status).toBe(200); await removed.arrayBuffer();
  expect((await (await request("links")).json()).links).toEqual([]);
  expect(await readFile(join(source, "contract.md"), "utf8")).toBe("Original");
});

test("cross-project API copies saved bytes once, rejects traversal and never overwrites", async () => {
  const { source, target, request } = await serve();
  const body = { source: sourceRef, path: "Folder/copy.md", dataBase64: Buffer.from("Saved bytes").toString("base64") };
  const copied = await request("import", body); expect(copied.status).toBe(201); await copied.arrayBuffer();
  const collision = await request("import", { ...body, dataBase64: Buffer.from("Replacement").toString("base64") }); expect(collision.status).toBe(409); await collision.arrayBuffer();
  for (const path of ["../escape.md", "/absolute.md", "Folder/../escape.md"]) {
    const invalid = await request("import", { ...body, path }); expect(invalid.status).toBe(400); await invalid.arrayBuffer();
  }
  await writeFile(join(source, "contract.md"), "Later source edit");
  expect(await readFile(join(target, body.path), "utf8")).toBe("Saved bytes");
});

test("read-only servers reject both new file operations", async () => {
  const { request } = await serve(true);
  for (const route of ["links", "import"]) { const response = await request(route, { source: sourceRef, folder: "", name: "Reference", path: "copy.md", dataBase64: "" }); expect(response.status).toBe(403); await response.arrayBuffer(); }
});

test("renaming a folder relocates its linked-file entries and descendants without changing sources", async () => {
  const { source, target, request, base, token } = await serve();
  await mkdir(join(target, "Folder/Nested"));
  await mkdir(join(target, "Folder-other"));
  for (const folder of ["Folder", "Folder/Nested", "Folder-other"]) {
    const response = await request("links", { name: folder.replaceAll("/", "-"), folder, source: sourceRef });
    expect(response.status).toBe(200); await response.arrayBuffer();
  }
  const before = (await (await request("links")).json()).links;
  const session = (await (await request("sessions", { write: true })).json()).session;
  const response = await fetch(`${base}/files/sessions/${session.id}/ops`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ operations: [{ type: "rename", from: "Folder", to: "Renamed", overwrite: false }] }),
  });
  expect((await response.json()).items[0].ok).toBe(true);
  const after = (await (await request("links")).json()).links;
  expect(after).toEqual(before.map((link: { folder: string }) => ({ ...link, folder: link.folder === "Folder" || link.folder.startsWith("Folder/") ? `Renamed${link.folder.slice("Folder".length)}` : link.folder })));
  expect(await readFile(join(source, "contract.md"), "utf8")).toBe("Original");
  expect((await (await request("list?path=Renamed")).json()).entries.map((entry: { name: string }) => entry.name)).toContain("Nested");
});

test("a failed folder rename preserves both the folder and its link locations", async () => {
  const { target, request, base, token } = await serve();
  await mkdir(join(target, "Taken"));
  await writeFile(join(target, "Folder/kept.md"), "keep");
  await (await request("links", { name: "Linked", folder: "Folder", source: sourceRef })).arrayBuffer();
  const before = (await (await request("links")).json()).links;
  const session = (await (await request("sessions", { write: true })).json()).session;
  const response = await fetch(`${base}/files/sessions/${session.id}/ops`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ operations: [{ type: "rename", from: "Folder", to: "Taken", overwrite: false }] }),
  });
  expect((await response.json()).items[0].code).toBe("file_exists");
  expect((await (await request("links")).json()).links).toEqual(before);
  expect(await readFile(join(target, "Folder/kept.md"), "utf8")).toBe("keep");
});

test("link creation racing a folder rename cannot leave a link in the old location", async () => {
  const { request, base, token } = await serve();
  const session = (await (await request("sessions", { write: true })).json()).session;
  const [moved, linked] = await Promise.all([
    fetch(`${base}/files/sessions/${session.id}/ops`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operations: [{ type: "rename", from: "Folder", to: "Renamed", overwrite: false }] }),
    }).then(response => response.json()),
    request("links", { name: "Linked", folder: "Folder", source: sourceRef }),
  ]);
  expect(moved.items[0].ok).toBe(true);
  expect([200, 404]).toContain(linked.status); await linked.arrayBuffer();
  const links = (await (await request("links")).json()).links;
  expect(links).toHaveLength(linked.status === 200 ? 1 : 0);
  for (const link of links) expect(link.folder).toBe("Renamed");
});
