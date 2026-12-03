import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseEigenweltDataAccess } from "./eigenwelt-auth.js";
import { readEigenweltConnection, writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { eigenweltDataTarget, validateEigenweltDataUrl } from "./eigenwelt-endpoints.js";
import { intakeRequest, onAccessOutdated, requireIntakeClient } from "./eigenwelt-intake.js";
import { ensureFreshPlatformToken, onDataTargetChange } from "./eigenwelt-refresh.js";
import type { ServerConfig } from "./types.js";

/**
 * A firm can keep its synced data at its own data service. Sign-in and every
 * refresh then name it with a data token; LegalWork syncs the firm's data
 * there and keeps using the platform for everything else.
 */

const previousPlatformUrl = process.env.EIGENWELT_PLATFORM_URL;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  if (previousPlatformUrl === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = previousPlatformUrl;
});

const account = { userId: "user_1", userName: null, userEmail: "anna@kanzlei.test", orgId: "org_1", orgName: "Kanzlei Berg" };

async function profile(): Promise<ServerConfig> {
  const root = await mkdtemp(join(tmpdir(), "legalwork-data-service-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return {
    configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "owt_test_token", hostToken: "owt_host_token",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"],
    workspaces: [{ id: "ws_1", name: "Workspace", path: root, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli",
    logFormat: "pretty", logRequests: false,
  };
}

async function platform(body: () => Record<string, unknown>): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume();
    if (req.url !== "/api/desktop/refresh") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("platform failed to bind");
  return `http://127.0.0.1:${address.port}`;
}

describe("the firm's own data service", () => {
  test("accepts only an HTTPS data service address, or one on this machine", () => {
    expect(validateEigenweltDataUrl("https://data.kanzlei.example/")).toBe("https://data.kanzlei.example");
    expect(validateEigenweltDataUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    for (const bad of ["http://data.kanzlei.example", "https://u:p@data.kanzlei.example", "https://data.kanzlei.example/?x=1", "not a url"]) {
      expect(() => validateEigenweltDataUrl(bad)).toThrow();
    }
    expect(parseEigenweltDataAccess({ url: "http://evil.example", token: "t", expiresAt: 1 })).toBeNull();
    expect(parseEigenweltDataAccess({ url: "https://data.kanzlei.example", token: "", expiresAt: 1 })).toBeNull();
    expect(parseEigenweltDataAccess({ url: "https://data.kanzlei.example", token: "t", expiresAt: 5 }))
      .toEqual({ url: "https://data.kanzlei.example", token: "t", expiresAt: 5 });
  });

  test("syncs firm data at the data service with its data token, and never sends it the platform token", async () => {
    const config = await profile();
    await writeEigenweltConnection(config, {
      account, platformToken: "platform-access", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() + 600_000,
      dataAccess: { url: "https://data.kanzlei.example", token: "data-access", expiresAt: Date.now() + 600_000 },
    });
    const connection = await readEigenweltConnection(config);
    expect(eigenweltDataTarget(connection)).toEqual({ url: "https://data.kanzlei.example", token: "data-access" });
    expect(requireIntakeClient(connection)).toEqual({ platformURL: "https://data.kanzlei.example", platformToken: "data-access" });
  });

  test("a firm whose data Eigenwelt hosts keeps syncing with the platform", async () => {
    const config = await profile();
    await writeEigenweltConnection(config, { account, platformToken: "platform-access", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() + 600_000 });
    const connection = await readEigenweltConnection(config);
    expect(connection.dataAccess).toBeNull();
    expect(eigenweltDataTarget(connection)?.token).toBe("platform-access");
  });

  test("refresh brings a new data token, and its absence sends the firm back to the platform", async () => {
    const config = await profile();
    let data: Record<string, unknown> | undefined = { url: "https://data.kanzlei.example", token: "data-2", expiresAt: Date.now() + 900_000 };
    process.env.EIGENWELT_PLATFORM_URL = await platform(() => ({
      platformToken: "platform-2", refreshToken: `refresh-${Math.random()}`, accessTokenExpiresAt: Date.now() + 900_000, account,
      ...(data ? { data } : {}),
    }));
    await writeEigenweltConnection(config, { account, platformToken: "platform-1", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() - 1_000 });
    expect(await ensureFreshPlatformToken(config)).toBe("platform-2");
    expect((await readEigenweltConnection(config)).dataAccess?.token).toBe("data-2");

    data = undefined;
    await ensureFreshPlatformToken(config, { force: true });
    expect((await readEigenweltConnection(config)).dataAccess).toBeNull();
  });

  test("a data token about to run out is renewed, though the platform token is still good", async () => {
    const config = await profile();
    process.env.EIGENWELT_PLATFORM_URL = await platform(() => ({
      platformToken: "platform-2", refreshToken: `refresh-${Math.random()}`, accessTokenExpiresAt: Date.now() + 3_600_000, account,
      data: { url: "https://data.kanzlei.example", token: "data-2", expiresAt: Date.now() + 900_000 },
    }));
    await writeEigenweltConnection(config, {
      account, platformToken: "platform-1", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() + 3_600_000,
      dataAccess: { url: "https://data.kanzlei.example", token: "data-1", expiresAt: Date.now() + 30_000 },
    });
    expect(await ensureFreshPlatformToken(config)).toBe("platform-2");
    expect((await readEigenweltConnection(config)).dataAccess?.token).toBe("data-2");
    // Both good for a while: nothing to do.
    expect(await ensureFreshPlatformToken(config)).toBe("platform-2");
  });

  test("a refresh says when it names another place for the firm's data, not when only the token is new", async () => {
    const config = await profile();
    let data: Record<string, unknown> | undefined = { url: "https://data.kanzlei.example", token: "data-1", expiresAt: Date.now() + 900_000 };
    process.env.EIGENWELT_PLATFORM_URL = await platform(() => ({
      platformToken: `platform-${Math.random()}`, refreshToken: `refresh-${Math.random()}`, accessTokenExpiresAt: Date.now() + 900_000, account,
      ...(data ? { data } : {}),
    }));
    await writeEigenweltConnection(config, { account, platformToken: "platform-1", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() - 1_000 });
    const moves: string[] = [];
    cleanups.push(onDataTargetChange((changed) => { moves.push(changed.configPath ?? ""); }));

    await ensureFreshPlatformToken(config);
    expect(moves).toEqual([config.configPath ?? ""]);
    data = { ...data, token: "data-2" };
    await ensureFreshPlatformToken(config, { force: true });
    expect(moves).toHaveLength(1);
    data = undefined;
    await ensureFreshPlatformToken(config, { force: true });
    expect(moves).toHaveLength(2);
  });

  test("signing out or in as another firm drops the data service", async () => {
    const config = await profile();
    await writeEigenweltConnection(config, {
      account, platformToken: "platform-access", refreshToken: "refresh-1", accessTokenExpiresAt: Date.now() + 600_000,
      dataAccess: { url: "https://data.kanzlei.example", token: "data-access", expiresAt: Date.now() + 600_000 },
    });
    await writeEigenweltConnection(config, { account: { ...account, orgId: "org_2", orgName: "Andere Kanzlei" }, platformToken: "other", refreshToken: "refresh-2" });
    expect((await readEigenweltConnection(config)).dataAccess).toBeNull();
  });

  test("an answer that the firm's data moved, or a refused token, asks for current access at once", async () => {
    const server: Server = createServer((req, res) => {
      req.resume();
      if (req.url === "/api/intake/tasks") { res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "unauthorized" })); return; }
      res.writeHead(409, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "data_service_required", dataURL: "https://data.kanzlei.example" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("platform failed to bind");
    let outdated = 0;
    onAccessOutdated(() => { outdated += 1; });
    cleanups.push(() => onAccessOutdated(null));

    const client = { platformURL: `http://127.0.0.1:${address.port}`, platformToken: "platform-access" };
    await expect(intakeRequest(client, "GET", "/api/sync/events")).rejects.toMatchObject({ status: 409, code: "data_service_required" });
    expect(outdated).toBe(1);
    // A data token revoked after a role change.
    await expect(intakeRequest(client, "GET", "/api/intake/tasks")).rejects.toMatchObject({ status: 401 });
    expect(outdated).toBe(2);
  });
});
