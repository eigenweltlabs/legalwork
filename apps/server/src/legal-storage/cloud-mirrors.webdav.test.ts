import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { withStorage } from "../file-storage/service.js";
import type { StoredStorage } from "../file-storage/store.js";
import type { ServerConfig } from "../types.js";
import { registerCloudConnections, resolveCloudMirror, setCloudMirrorDemand, syncCloudMirrors } from "./cloud-mirrors.js";
import { stopMirrors } from "./mirrors.js";

/**
 * A cloud mirror against a real WebDAV server, when one runs at
 * LEGALWORK_TEST_WEBDAV (default http://127.0.0.1:8099/, an rclone serve with
 * a `Matters` folder). It works in a folder of its own and removes it.
 */
const endpoint = process.env.LEGALWORK_TEST_WEBDAV ?? "http://127.0.0.1:8099";
const reachable = await fetch(`${endpoint}/Matters/`, { method: "PROPFIND", headers: { Depth: "0" } }).then((response) => response.status === 207, () => false);
const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-cloud-webdav-")));
const config: ServerConfig = {
  host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), token: "t", hostToken: "h", approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"],
  workspaces: [], authorizedRoots: [], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
};
const connection: StoredStorage = {
  id: "webdav-e2e", workspaceId: "ws", name: "WebDAV", updatedAt: 0, readOnly: false, enabled: true, secrets: {},
  config: { kind: "webdav", endpoint, username: "" },
};
const folder = `Matters/legalwork-mirror-e2e-${randomUUID().slice(0, 8)}`;
afterAll(async () => {
  stopMirrors(config);
  if (reachable) await withStorage(connection, async (adapter) => adapter.deleteFolder?.(folder, true)).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}
const remoteText = (path: string) => withStorage(connection, async (adapter) => (await adapter.read(path)).data.toString()).catch(() => null);

test.skipIf(!reachable)("a WebDAV folder is mirrored both ways", async () => {
  registerCloudConnections(config, async () => connection);
  await withStorage(connection, async (adapter) => {
    await adapter.mkdir(folder);
    await adapter.write(`${folder}/Letter.txt`, Buffer.from("Dear Sir"), "text/plain", { createOnly: true });
  });
  const ref = { connectionId: connection.id, path: folder };
  setCloudMirrorDemand(config, [ref]);
  await syncCloudMirrors(config);
  const resolved = await resolveCloudMirror(config, ref);
  if (!("localPath" in resolved)) throw new Error(`No mirror: ${resolved.state} ${"error" in resolved ? resolved.error : ""}`);
  expect(resolved.state).toBe("ready");
  const here = resolved.localPath;
  expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Dear Sir");

  await write(join(here, "Letter.txt"), "Dear Madam");
  await write(join(here, "Court", "Claim.txt"), "Claim");
  await syncCloudMirrors(config);
  expect(await remoteText(`${folder}/Letter.txt`)).toBe("Dear Madam");
  expect(await remoteText(`${folder}/Court/Claim.txt`)).toBe("Claim");

  await withStorage(connection, async (adapter) => adapter.deleteFile?.(`${folder}/Court/Claim.txt`));
  await rm(join(here, "Letter.txt"));
  await syncCloudMirrors(config);
  expect(await stat(join(here, "Court", "Claim.txt")).then(() => true, () => false)).toBe(false);
  expect(await remoteText(`${folder}/Letter.txt`)).toBeNull();
}, 60_000);
