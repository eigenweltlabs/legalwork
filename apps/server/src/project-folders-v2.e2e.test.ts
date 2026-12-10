import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DmsFolder } from "@legalwork/types/legal-storage";

import { ApiError } from "./errors.js";
import * as legalStorageClient from "./legal-storage/client.js";
import * as legalStorageMirrors from "./legal-storage/mirrors.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

test("a project's folders over HTTP: notes stay in its own folder, a Legal storage folder the user may only read takes no writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-folders-v2-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  // A folder of a colleague's in Legal storage this user may only read, mirrored here.
  const folderId = crypto.randomUUID(), mirror = join(root, "Legal storage", folderId);
  const folder: DmsFolder = { id: folderId, parentId: null, name: "Muster", ownerUserId: "user_carl", permission: "viewer", access: "members", orgRole: "editor",
    members: [{ userId: "user_anna", role: "viewer" }], record: null, shared: true, createdAt: "", updatedAt: "" };
  const notUsed = async (): Promise<never> => {
    throw new ApiError(500, "not_used", "not used");
  };
  const spies = [
    spyOn(legalStorageClient, "legalStorage").mockImplementation(async () => ({
      list: async () => ({ path: [], folders: [folder], files: [] }),
      folder: async () => ({ folder, path: [{ id: folderId, name: "Muster", limited: false }], inherited: [] }),
      createFolder: notUsed, patchFolder: notUsed, share: notUsed, deleteFolder: notUsed, restoreFolder: notUsed, tree: notUsed, access: notUsed,
      file: notUsed, upload: notUsed, download: notUsed, patchFile: notUsed, deleteFile: notUsed, restoreFile: notUsed, restoreRevision: notUsed, trash: notUsed,
    })),
    spyOn(legalStorageMirrors, "resolveMirror").mockImplementation(async () => {
      await mkdir(mirror, { recursive: true });
      return { state: "ready", localPath: mirror, readOnly: true };
    }),
    spyOn(legalStorageMirrors, "setMirrorDemand").mockImplementation(() => true),
    spyOn(legalStorageMirrors, "syncMirrors").mockImplementation(async () => {}),
  ];
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"),
    projectsDirectory: join(root, "projects"), token: "folders-owner", hostToken: "folders-host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], workspaces: [],
    authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli",
    logFormat: "pretty", logRequests: false,
  };
  const server = await startServer(config);
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method, headers: { authorization: "Bearer folders-owner", "x-legalwork-host-token": "folders-host", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const created = await request("/workspaces/local", { name: "Akte", folders: [{ kind: "legal-storage", folderId }] });
    expect(created.status).toBe(201);
    const { activeId } = await created.json();
    const home = config.workspaces.find((workspace) => workspace.id === activeId)?.path ?? "";
    const folders = await (await request(`/workspace/${activeId}/project/folders/v2`)).json();
    expect(folders).toMatchObject({ layout: 2, folders: [{ kind: "legal-storage", name: "Muster", state: "ready", readOnly: true, location: ["Muster"], storagePath: "Muster" }] });

    // Its notes are in its own folder, by their relative path and by their place there.
    expect((await request(`/workspace/${activeId}/files/content`, { path: "Notes/Termin-ee006b29.md", content: "# Termin\n" })).status).toBe(200);
    expect(await readFile(join(home, "Notes", "Termin-ee006b29.md"), "utf8")).toBe("# Termin\n");
    expect((await request(`/workspace/${activeId}/files/content`, { path: join(home, "Notes", "Frist-ee006b30.md"), content: "# Frist\n" })).status).toBe(200);
    const listed = await (await request(`/workspace/${activeId}/files/list?path=Notes`)).json();
    expect(listed.entries.map((entry: { name: string }) => entry.name).sort()).toEqual(["Frist-ee006b30.md", "Termin-ee006b29.md"]);
    expect((await (await request(`/workspace/${activeId}/files/content?path=${encodeURIComponent("Notes/Termin-ee006b29.md")}`)).json()).content).toBe("# Termin\n");

    // Its main folder is that mirror: nothing is written there, by relative path or absolute.
    const refused = await request(`/workspace/${activeId}/files/content`, { path: "Entwurf.md", content: "draft" });
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("folder_read_only");
    expect((await request(`/workspace/${activeId}/files/content`, { path: join(mirror, "Entwurf.md"), content: "draft" })).status).toBe(403);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await server.stop?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
