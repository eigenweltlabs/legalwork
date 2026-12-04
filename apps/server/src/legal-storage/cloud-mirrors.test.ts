import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ApiError } from "../errors.js";
import { conflict, entry, pageEntries, type StorageAdapter } from "../file-storage/common.js";
import { adapterBindings } from "../file-storage/service.js";
import type { StoredStorage } from "../file-storage/store.js";
import type { ServerConfig } from "../types.js";
import { cloudMirrorPending, cloudMirrorRoot, registerCloudConnections, resolveCloudMirror, setCloudMirrorDemand, syncCloudMirrors } from "./cloud-mirrors.js";
import { stopMirrors } from "./mirrors.js";

/** A provider in memory: files with eTags (or, `etags: false`, none: written last-writer-wins). */
function fakeProvider(options: { etags: boolean }) {
  const files = new Map<string, { data: Buffer; etag: number; mtime: number }>();
  const folders = new Set<string>([""]);
  let clock = 1_000;
  const counts = { downloads: 0, uploads: 0 };
  const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const versionOf = (path: string) => {
    const file = files.get(path);
    if (!file) throw new ApiError(404, "storage_not_found", "Not found.");
    return options.etags ? `etag-${file.etag}` : `sha256:${sha(file.data)}`;
  };
  const parentOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const put = (path: string, data: string | Buffer) => {
    if (!folders.has(parentOf(path))) throw new ApiError(409, "storage_conflict", "No such folder.");
    files.set(path, { data: Buffer.from(data), etag: clock, mtime: clock += 1_000 });
  };
  const write = async (path: string, data: Buffer, condition: { version?: string; createOnly?: boolean }) => {
    if (condition.createOnly && files.has(path)) conflict();
    if (condition.version !== undefined) {
      if (!options.etags) throw new ApiError(409, "storage_version_unavailable", "No conditional writes here.");
      if (!files.has(path) || versionOf(path) !== condition.version) conflict();
    }
    counts.uploads += 1;
    put(path, data);
  };
  const adapter: StorageAdapter = {
    async list(path, cursor) {
      if (!folders.has(path)) throw new ApiError(404, "storage_not_found", "Not found.");
      const children = [
        ...[...folders].filter((folder) => folder && parentOf(folder) === path).map((folder) => entry(folder, "folder")),
        ...[...files].filter(([file]) => parentOf(file) === path).map(([file, info]) => ({
          ...entry(file, "file", info.data.length, new Date(info.mtime).toISOString()), ...(options.etags ? { version: versionOf(file) } : {}),
        })),
      ];
      return pageEntries(children, cursor);
    },
    async stat(path) {
      const file = files.get(path);
      return file ? { size: file.data.length, version: options.etags ? versionOf(path) : "" } : null;
    },
    async read(path) {
      const file = files.get(path);
      if (!file) throw new ApiError(404, "storage_not_found", "Not found.");
      return { data: file.data, size: file.data.length, version: versionOf(path) };
    },
    async download(path, destination) {
      const file = files.get(path);
      if (!file) throw new ApiError(404, "storage_not_found", "Not found.");
      if (destination) {
        counts.downloads += 1;
        await writeFile(destination, file.data, { flag: "wx" });
      }
      return { size: file.data.length, sha256: sha(file.data), version: versionOf(path) };
    },
    write: (path, data, _type, condition) => write(path, data, condition),
    upload: async (path, source, _type, condition) => write(path, await readFile(source), condition),
    async mkdir(path) {
      if (folders.has(path)) conflict();
      folders.add(path);
    },
    async deleteFile(path, condition) {
      if (!files.has(path)) throw new ApiError(404, "storage_not_found", "Not found.");
      if (condition?.version !== undefined && condition.version !== versionOf(path)) conflict();
      files.delete(path);
    },
    async deleteFolder(path, recursive) {
      const inside = [...files.keys(), ...folders].some((item) => item.startsWith(`${path}/`));
      if (inside && !recursive) conflict();
      for (const item of [...files.keys()]) if (item.startsWith(`${path}/`)) files.delete(item);
      for (const item of [...folders]) if (item === path || item.startsWith(`${path}/`)) folders.delete(item);
    },
  };
  return { adapter, files, folders, put, counts, text: (path: string) => files.get(path)?.data.toString() ?? null, mkdir: (path: string) => folders.add(path) };
}

let root = "";
let config: ServerConfig;
let provider: ReturnType<typeof fakeProvider>;

function connect(etags: boolean, readOnly = false) {
  provider = fakeProvider({ etags });
  const connection: StoredStorage = {
    id: "conn-1", workspaceId: "ws", name: "Team drive", updatedAt: 0, readOnly, enabled: true, secrets: {},
    config: { kind: "webdav", endpoint: "https://drive.invalid", username: "" },
  };
  adapterBindings.set(connection, async () => provider.adapter);
  registerCloudConnections(config, async () => connection);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-cloud-mirrors-")));
  config = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), token: "t", hostToken: "h", approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"],
    workspaces: [], authorizedRoots: [], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
});

afterEach(async () => {
  stopMirrors(config);
  await rm(root, { recursive: true, force: true });
});

/** A file written a while ago: settled, so sync takes it. */
async function write(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}
const exists = (path: string) => stat(path).then(() => true, () => false);
const ref = (path: string) => ({ connectionId: "conn-1", path });
const localPath = async (path: string) => {
  const resolved = await resolveCloudMirror(config, ref(path));
  if (!("localPath" in resolved)) throw new Error(`No mirror: ${resolved.state}`);
  return resolved.localPath;
};
const mirrored = async (paths: string[]) => {
  setCloudMirrorDemand(config, paths.map(ref));
  await syncCloudMirrors(config);
};

for (const etags of [true, false]) {
  test(`a cloud folder ${etags ? "with eTags" : "without conditional writes"}: down in one round, edits up, both changed kept apart, deletions both ways`, async () => {
    connect(etags);
    provider.mkdir("Matters");
    provider.mkdir("Matters/Court");
    provider.put("Matters/Letter.txt", "Dear Sir");
    provider.put("Matters/Court/Claim.txt", "Claim");

    expect(await resolveCloudMirror(config, ref("/Matters/"))).toMatchObject({ state: "syncing", readOnly: false });
    await mirrored(["Matters"]);
    const here = await localPath("Matters");
    expect(here.startsWith(cloudMirrorRoot(config))).toBe(true);
    expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Dear Sir");
    expect(await readFile(join(here, "Court", "Claim.txt"), "utf8")).toBe("Claim");
    // Settled in that one round: nothing comes down again.
    expect(cloudMirrorPending(config, ref("Matters"))).toBe(0);
    const downloads = provider.counts.downloads;
    await syncCloudMirrors(config);
    expect(provider.counts.downloads).toBe(downloads);

    // Edited here: up, on the version last agreed; written, it is known again without coming down.
    await write(join(here, "Letter.txt"), "Dear Madam");
    await write(join(here, "New", "Note.txt"), "Note");
    await syncCloudMirrors(config);
    expect(provider.text("Matters/Letter.txt")).toBe("Dear Madam");
    expect(provider.text("Matters/New/Note.txt")).toBe("Note");
    const uploads = provider.counts.uploads;
    await syncCloudMirrors(config);
    expect(provider.counts.uploads).toBe(uploads);

    // Both changed: the provider's keeps the name, ours is kept beside it and goes up too.
    provider.put("Matters/Letter.txt", "Theirs");
    await write(join(here, "Letter.txt"), "Ours");
    await syncCloudMirrors(config);
    expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Theirs");
    const copy = (await readdir(here)).find((name) => name.startsWith("Letter ("));
    expect(copy && provider.text(`Matters/${copy}`)).toBe("Ours");

    // Deleted here: deleted there. Deleted there: gone here.
    await rm(join(here, "New", "Note.txt"));
    provider.files.delete("Matters/Court/Claim.txt");
    await syncCloudMirrors(config);
    expect(provider.files.has("Matters/New/Note.txt")).toBe(false);
    expect(await exists(join(here, "Court", "Claim.txt"))).toBe(false);
  });
}

test("a folder inside a mirrored one of the same connection is its subfolder; one no project connects pushes, then moves aside", async () => {
  connect(true);
  provider.mkdir("Matters");
  provider.mkdir("Matters/Acme");
  provider.put("Matters/Acme/Brief.txt", "Brief");

  await mirrored(["Matters/Acme"]);
  const alone = await localPath("Matters/Acme");
  await write(join(alone, "Reply.txt"), "Reply");
  await mirrored(["Matters/Acme", "Matters"]);
  await syncCloudMirrors(config);
  expect(provider.text("Matters/Acme/Reply.txt")).toBe("Reply");
  expect(await exists(alone)).toBe(false);
  const inside = await localPath("Matters/Acme");
  expect(inside).toBe(join(await localPath("Matters"), "Acme"));
  expect((await readdir(inside)).sort()).toEqual(["Brief.txt", "Reply.txt"]);

  await mirrored([]);
  const left = await readdir(cloudMirrorRoot(config));
  expect(left).toEqual([".retired"]);
  expect(await readdir(join(cloudMirrorRoot(config), ".retired"))).toHaveLength(2);
});

test("a read-only connection's mirror sends nothing", async () => {
  connect(true, true);
  provider.mkdir("Matters");
  provider.put("Matters/Letter.txt", "Dear Sir");
  await mirrored(["Matters"]);
  const here = await localPath("Matters");
  expect(await resolveCloudMirror(config, ref("Matters"))).toMatchObject({ state: "ready", readOnly: true });
  await write(join(here, "Letter.txt"), "Changed here");
  await syncCloudMirrors(config);
  expect(provider.text("Matters/Letter.txt")).toBe("Dear Sir");
  expect(provider.counts.uploads).toBe(0);
  expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Dear Sir");
});

test("a folder that is not there says so", async () => {
  connect(true);
  const gone = `Gone ${randomUUID()}`;
  await mirrored([gone]);
  expect(await resolveCloudMirror(config, ref(gone))).toMatchObject({ state: "missing", error: expect.stringContaining("Not found") });
});
