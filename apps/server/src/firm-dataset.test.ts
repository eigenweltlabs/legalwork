import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { acknowledgeFirmDataset, newFirmDataset, resetFirmDatasetCacheForTests } from "./firm-dataset.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  resetFirmDatasetCacheForTests();
});

const account = { userId: "user_1", userName: null, userEmail: "anna@kanzlei.test", orgId: "org_1", orgName: "Kanzlei Berg" };

/** A firm's data service that names its dataset, or, as an older one, has no such route. */
async function dataService(answer: () => { datasetId: string | null } | null): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume();
    const body = req.url === "/api/sync/dataset" ? answer() : null;
    if (!body) { res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "not_found" })); return; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("data service failed to bind");
  return `http://127.0.0.1:${address.port}`;
}

async function profile(url: string): Promise<ServerConfig> {
  const root = await mkdtemp(join(tmpdir(), "legalwork-firm-dataset-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "owt_test_token", hostToken: "owt_host_token",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], workspaces: [], authorizedRoots: [root], readOnly: false,
    startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  } as ServerConfig;
  await writeEigenweltConnection(config, {
    account, platformToken: "platform-access", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() + 600_000,
    dataAccess: { url, token: "data-access", expiresAt: Date.now() + 600_000 },
  });
  return config;
}

const first = "0b6f4f43-3a52-4d6f-9d38-1f7a2f1a0a01";
const second = "6d1c1a43-7c1e-4e57-8f0a-2b8e3c4d5e02";

test("tells each kind of sync once when the firm's data is another copy, and keeps the first one silently", async () => {
  let datasetId: string | null = first;
  const config = await profile(await dataService(() => ({ datasetId })));
  // The first ID seen is just kept: there is nothing to compare it with.
  expect(await newFirmDataset(config, "backOffice")).toBeNull();
  expect(await newFirmDataset(config, "backOffice")).toBeNull();

  datasetId = second;
  resetFirmDatasetCacheForTests();
  const changed = await newFirmDataset(config, "backOffice");
  expect(changed).toEqual({ orgId: "org_1", datasetId: second });
  // Until that sync acknowledges it, it is told again; other kinds keep their own.
  expect(await newFirmDataset(config, "backOffice")).toEqual(changed);
  await acknowledgeFirmDataset(config, "backOffice", changed!);
  expect(await newFirmDataset(config, "backOffice")).toBeNull();

  // Eigenwelt's own copy names none: nothing changes.
  datasetId = null;
  resetFirmDatasetCacheForTests();
  expect(await newFirmDataset(config, "backOffice")).toBeNull();
});

test("an older server without the route names no dataset", async () => {
  const config = await profile(await dataService(() => null));
  expect(await newFirmDataset(config, "projects")).toBeNull();
});

test("asks again, past what it heard a moment ago, before anything is forgotten", async () => {
  let datasetId = first;
  const config = await profile(await dataService(() => ({ datasetId })));
  expect(await newFirmDataset(config, "calendar")).toBeNull();
  datasetId = second;
  // Within the moment it keeps what it heard; asked fresh, it sees the new database.
  expect(await newFirmDataset(config, "calendar")).toBeNull();
  expect(await newFirmDataset(config, "calendar", true)).toEqual({ orgId: "org_1", datasetId: second });
});
