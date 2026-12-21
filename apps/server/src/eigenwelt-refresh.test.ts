import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createServer, type RequestListener, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pkg from "../package.json" with { type: "json" };
import { parseEigenweltEntitlements } from "./eigenwelt-auth.js";
import { readEigenweltConnection, writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import {
  ensureFreshPlatformToken, onReconnected, readFreshEntitlementsView, reconnectNow, reconnectWaitingProfiles,
  revokeEigenweltConnection,
} from "./eigenwelt-refresh.js";
import { wakeSyncEvents } from "./eigenwelt-sync-events.js";
import { notePlatformAnswer } from "./platform-answer-timeout.js";
import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { readCachedEigenweltPaidManifest, writeCachedEigenweltPaidManifest } from "./eigenwelt-paid-manifest.js";
import type { ServerConfig } from "./types.js";

/**
 * Offline, or with the platform down, a signed-in firm stays signed in on its
 * last known plan, so the app keeps its models instead of showing the sign-in
 * screen. Only the platform rejecting the refresh token signs the device out.
 */

const previousPlatformUrl = process.env.EIGENWELT_PLATFORM_URL;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  if (previousPlatformUrl === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = previousPlatformUrl;
});

async function signedInFirm(): Promise<ServerConfig> {
  const root = await mkdtemp(join(tmpdir(), "legalwork-eigenwelt-refresh-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // Its own runtime DB through the config, not the process environment: a server another
  // test left running must not read this account and refresh it against another platform.
  const config: ServerConfig = {
    configPath: join(root, "server.json"),
    host: "127.0.0.1",
    port: 0,
    token: "owt_test_token",
    hostToken: "owt_host_token",
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [{ id: "ws_1", name: "Workspace", path: root, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [root],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  await writeEigenweltConnection(config, {
    entitlements: parseEigenweltEntitlements({
      plan: "plus",
      subscriptionStatus: "active",
      features: ["premium_models"],
      seats: 1,
      usage: { window: "month", allowanceCents: 3000, remainingCents: 3000 },
    }),
    account: { userId: "user_1", userName: null, userEmail: "anna@kanzlei.de", orgId: "org_1", orgName: "Kanzlei Berg" },
    platformToken: "access-token",
    refreshToken: "refresh-token",
    // Expired, so the next read tries to refresh.
    accessTokenExpiresAt: Date.now() - 1_000,
  });
  return config;
}

/** A platform whose refresh endpoint always answers with `status`. */
async function platformAnswering(status: number): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume();
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "refused" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("platform failed to bind");
  return `http://127.0.0.1:${address.port}`;
}

describe("the Eigenwelt account when the platform cannot be reached", () => {
  test("offline, the firm stays signed in on its last plan", async () => {
    const config = await signedInFirm();
    // Nothing listens here: the refresh fails like it does without a network.
    process.env.EIGENWELT_PLATFORM_URL = "http://127.0.0.1:1";
    const view = await readFreshEntitlementsView(config);
    expect(view.connected).toBe(true);
    expect(view.reconnecting).toBe(true);
    expect(view.account?.orgName).toBe("Kanzlei Berg");
    expect(view.entitlements?.features).toContain("premium_models");
  });

  test("a platform error keeps the firm signed in too", async () => {
    const config = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = await platformAnswering(503);
    const view = await readFreshEntitlementsView(config);
    expect(view.connected).toBe(true);
    expect(view.reconnecting).toBe(true);
    expect(view.entitlements?.subscriptionStatus).toBe("active");
  });

  test("only a rejected refresh token signs the device out", async () => {
    const config = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = await platformAnswering(401);
    const view = await readFreshEntitlementsView(config);
    expect(view.connected).toBe(false);
    expect(view.account).toBeNull();
  });
});

/** Regression tests use real HTTP and SQLite, including a fresh runtime process. */
describe("interrupted and delayed refresh recovery", () => {
  async function serve(handler: RequestListener): Promise<string> {
    const server = createServer((req, res) => {
      // Other server fixtures can still be fetching their model lists. Only
      // refresh/revoke requests belong to this test's scripted auth exchange.
      if (req.method !== "POST" || (req.url !== "/api/desktop/refresh" && req.url !== "/api/desktop/revoke")) {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no server address");
    return `http://127.0.0.1:${address.port}`;
  }
  const rotated = () => ({ platformToken: "rotated-access", refreshToken: "rotated-refresh",
    accessTokenExpiresAt: Date.now() + 900_000 });

  test("a refresh and a sign-out name the LegalWork version", async () => {
    const config = await signedInFirm();
    const sent: Array<[string | undefined, string | undefined]> = [];
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume();
      sent.push([req.url, req.headers["user-agent"]]);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(rotated()));
    });
    expect(await ensureFreshPlatformToken(config)).toBe("rotated-access");
    await revokeEigenweltConnection(config);
    expect(sent).toEqual([
      ["/api/desktop/refresh", `LegalWork/${pkg.version}`],
      ["/api/desktop/revoke", `LegalWork/${pkg.version}`],
    ]);
  });

  test("a stopped caller stops waiting for a slow refresh, which goes on for the others", async () => {
    const config = await signedInFirm();
    let received = () => {}, answer = () => {};
    const arrived = new Promise<void>((resolve) => { received = resolve; });
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume();
      answer = () => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(rotated()));
      received();
    });
    const waiting = ensureFreshPlatformToken(config);
    await arrived;
    // A sync round the sign-out stopped: it ends now, not when the platform answers.
    const stop = new AbortController();
    const stopped = ensureFreshPlatformToken(config, { signal: stop.signal });
    stop.abort();
    await expect(stopped).rejects.toThrow();
    answer();
    expect(await waiting).toBe("rotated-access");
    expect((await readEigenweltConnection(config)).platformToken).toBe("rotated-access");
  });

  test("recovers a lost response using the persisted request ID after a runtime restart", async () => {
    const config = await signedInFirm();
    const requestIds: string[] = [];
    let recovering = false;
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      let raw = "";
      req.on("data", chunk => { raw += chunk; });
      req.on("end", () => {
        const body: unknown = JSON.parse(raw);
        if (!body || typeof body !== "object" || !("requestId" in body) || typeof body.requestId !== "string") {
          res.writeHead(400).end(); return;
        }
        requestIds.push(body.requestId);
        if (!recovering) {
          // A socket closed before any response can be retried transparently by fetch.
          // Deliver a partial response to model a lost rotation result deterministically.
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "4096" });
          res.write('{"platformToken":');
          setTimeout(() => res.destroy(), 10);
        }
        else if (body.requestId === requestIds[0]) res.writeHead(200).end(JSON.stringify(rotated()));
        else res.writeHead(401).end();
      });
    });
    const unrelated = await fetch(`${process.env.EIGENWELT_PLATFORM_URL}/api/public/models`);
    expect(unrelated.status).toBe(404);
    expect(requestIds).toEqual([]);
    const first = await readFreshEntitlementsView(config);
    expect(first.connected).toBe(true);
    expect(first.reconnecting).toBe(true);
    const pending = await readEigenweltConnection(config);
    expect(pending.refreshRequestId).toBe(requestIds[0]);
    expect("refreshRequestId" in first).toBe(false);
    const module = pathToFileURL(join(import.meta.dir, "eigenwelt-refresh.ts")).href;
    recovering = true;
    const child = Bun.spawn([process.execPath, "-e", `import { readFreshEntitlementsView } from ${JSON.stringify(module)};
      console.log(JSON.stringify(await readFreshEntitlementsView(${JSON.stringify(config)})));`],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const errors = await new Response(child.stderr).text();
    expect({ output: JSON.parse(output), errors }).toMatchObject({ output: { connected: true }, errors: "" });
    if (!pending.refreshRequestId) throw new Error("request ID not persisted");
    expect(requestIds.length).toBeGreaterThanOrEqual(2);
    expect([...new Set(requestIds)]).toEqual([pending.refreshRequestId]);
    const recovered = await readEigenweltConnection(config);
    expect(recovered.refreshToken).toBe("rotated-refresh");
    expect(recovered.refreshRequestId).toBeNull();
    expect(recovered.refreshError).toBeNull();
    expect(recovered.entitlements?.subscriptionStatus).toBe("active");
  });

  test("a failed local save retains the request ID and retries the same rotation", async () => {
    const config = await signedInFirm();
    if (!config.configPath) throw new Error("test config path missing");
    const sqlite = new Database(join(dirname(config.configPath), "runtime.sqlite"));
    cleanups.push(() => sqlite.close());
    sqlite.run(`CREATE TRIGGER fail_refresh_save BEFORE UPDATE ON eigenwelt_connections
      WHEN NEW.refresh_token = 'rotated-refresh' BEGIN SELECT RAISE(ABORT, 'simulated save failure'); END`);
    const ids: string[] = [];
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      let raw = ""; req.on("data", chunk => { raw += chunk; });
      req.on("end", () => {
        const body: unknown = JSON.parse(raw);
        if (body && typeof body === "object" && "requestId" in body && typeof body.requestId === "string") ids.push(body.requestId);
        res.writeHead(200).end(JSON.stringify(rotated()));
      });
    });
    const first = await readFreshEntitlementsView(config);
    expect(first.connected).toBe(true);
    expect(first.reconnecting).toBe(true);
    expect((await readEigenweltConnection(config)).refreshToken).toBe("refresh-token");
    sqlite.run("DROP TRIGGER fail_refresh_save");
    expect((await readFreshEntitlementsView(config)).reconnecting).toBeUndefined();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect((await readEigenweltConnection(config)).refreshToken).toBe("rotated-refresh");
  });

  test("an old rejection preserves a newer successful sign-in", async () => {
    const config = await signedInFirm();
    let release: () => void = () => { throw new Error("request not started"); };
    let started: () => void = () => {};
    const received = new Promise<void>(resolve => { started = resolve; });
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); release = () => res.writeHead(401).end("unauthorized"); started();
    });
    const pending = readFreshEntitlementsView(config);
    await received;
    await writeEigenweltConnection(config, {
      platformToken: "new-sign-in-access", refreshToken: "new-sign-in-refresh",
      accessTokenExpiresAt: Date.now() + 900_000,
    });
    release();
    expect((await pending).connected).toBe(true);
    expect((await readEigenweltConnection(config)).refreshToken).toBe("new-sign-in-refresh");
  });

  test("an old successful response cannot restore a signed-out account or manifest", async () => {
    const config = await signedInFirm();
    await writeCachedEigenweltPaidManifest(config, { baseURL: "https://models.eigenweltlabs.com", apiKey: "paid-key", models: [] });
    let release: () => void = () => { throw new Error("request not started"); };
    let started: () => void = () => {};
    const received = new Promise<void>(resolve => { started = resolve; });
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume();
      if (req.url === "/api/desktop/revoke") { res.writeHead(204).end(); return; }
      release = () => res.writeHead(200).end(JSON.stringify({ ...rotated(), models: [{ id: "stale-model", name: "Stale" }] }));
      started();
    });
    const pending = readFreshEntitlementsView(config);
    await received;
    await revokeEigenweltConnection(config);
    release();
    expect((await pending).connected).toBe(false);
    expect((await readEigenweltConnection(config)).refreshToken).toBeNull();
    expect(await readCachedEigenweltPaidManifest(config)).toBeNull();
  });

  test("a newer sign-in can refresh while an old request is still in flight", async () => {
    const config = await signedInFirm();
    let release: () => void = () => { throw new Error("request not started"); };
    let started: () => void = () => {};
    const received = new Promise<void>(resolve => { started = resolve; });
    let calls = 0;
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); calls++;
      if (calls === 1) { release = () => res.writeHead(401).end(); started(); }
      else res.writeHead(200).end(JSON.stringify(rotated()));
    });
    const old = ensureFreshPlatformToken(config);
    await received;
    await writeEigenweltConnection(config, { platformToken: "new-access", refreshToken: "new-refresh", accessTokenExpiresAt: 1 });
    expect(await ensureFreshPlatformToken(config)).toBe("rotated-access");
    release();
    expect(await old).toBe("rotated-access");
    expect(calls).toBe(2);
  });

  test("local sign-out happens before a slow remote revoke and cannot erase a later sign-in", async () => {
    const config = await signedInFirm();
    let release: () => void = () => { throw new Error("request not started"); };
    let started: () => void = () => {};
    const received = new Promise<void>(resolve => { started = resolve; });
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); release = () => res.writeHead(204).end(); started();
    });
    const signout = revokeEigenweltConnection(config);
    await received;
    expect((await readEigenweltConnection(config)).refreshToken).toBeNull();
    await writeEigenweltConnection(config, { platformToken: "new-access", refreshToken: "new-refresh" });
    release(); await signout;
    expect((await readEigenweltConnection(config)).refreshToken).toBe("new-refresh");
  });

  test("concurrent callers share one request, while different runtime databases refresh independently", async () => {
    const first = await signedInFirm();
    const second = await signedInFirm();
    let calls = 0;
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); calls++;
      setTimeout(() => res.writeHead(200).end(JSON.stringify(rotated())), 30);
    });
    await Promise.all(Array.from({ length: 5 }, () => ensureFreshPlatformToken(first)));
    expect(calls).toBe(1);
    await writeEigenweltConnection(first, { accessTokenExpiresAt: 1 });
    await Promise.all([ensureFreshPlatformToken(first), ensureFreshPlatformToken(second)]);
    expect(calls).toBe(3);
    expect((await readEigenweltConnection(second)).refreshToken).toBe("rotated-refresh");
  });

  test("a pending forced refresh retries even while the previous access token is still valid", async () => {
    const config = await signedInFirm();
    await writeEigenweltConnection(config, { accessTokenExpiresAt: Date.now() + 900_000 });
    let calls = 0;
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); calls++;
      res.writeHead(calls === 1 ? 503 : 200).end(JSON.stringify(rotated()));
    });
    expect((await readFreshEntitlementsView(config, { force: true })).reconnecting).toBe(true);
    // After the platform error the next attempt waits (see "refresh back-off").
    const later = Date.now() + 10_001;
    const clock = spyOn(Date, "now").mockImplementation(() => later);
    try { expect((await readFreshEntitlementsView(config)).reconnecting).toBeUndefined(); }
    finally { clock.mockRestore(); }
    expect(calls).toBe(2);
  });

  test("an invalid successful response preserves the pending retry and paid account", async () => {
    const config = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); res.writeHead(200).end(JSON.stringify({ refreshToken: "incomplete" }));
    });
    const view = await readFreshEntitlementsView(config);
    expect(view.connected).toBe(true);
    expect(view.reconnecting).toBe(true);
    expect((await readEigenweltConnection(config)).refreshRequestId).toBeTruthy();
  });

  test("an untrusted optional URL cannot discard valid rotated credentials", async () => {
    const config = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); res.writeHead(200).end(JSON.stringify({ ...rotated(), platformURL: "https://attacker.example" }));
    });
    expect((await readFreshEntitlementsView(config)).connected).toBe(true);
    expect((await readEigenweltConnection(config)).refreshToken).toBe("rotated-refresh");
  });

  test("a hanging response body times out, retaining a recoverable request", async () => {
    const config = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = await serve((req, res) => {
      req.resume(); res.writeHead(200); res.write('{"platformToken":');
    });
    const timeout = AbortSignal.timeout;
    const mock = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(30));
    try {
      const view = await readFreshEntitlementsView(config);
      expect(view.connected).toBe(true);
      expect(view.reconnecting).toBe(true);
      expect((await readEigenweltConnection(config)).refreshRequestId).toBeTruthy();
    } finally { mock.mockRestore(); }
  });
});

describe("refresh back-off while the platform cannot be reached", () => {
  async function counting(status: () => number): Promise<{ url: string; calls: () => number }> {
    let calls = 0;
    const server: Server = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST" || req.url !== "/api/desktop/refresh") { res.writeHead(404).end(); return; }
      calls++;
      const code = status();
      res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(code === 200
        ? { platformToken: "rotated-access", refreshToken: "rotated-refresh", accessTokenExpiresAt: Date.now() + 900_000 }
        : { code: "unavailable" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("platform failed to bind");
    return { url: `http://127.0.0.1:${address.port}`, calls: () => calls };
  }

  test("every caller waits after a failure, 10 s doubling to 60 s: at most 3 attempts in the first minute", async () => {
    const config = await signedInFirm();
    const platform = await counting(() => 503);
    process.env.EIGENWELT_PLATFORM_URL = platform.url;
    const start = Date.now();
    let now = start;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const attemptsAt: number[] = [];
      // Every platform-bound route asks for a fresh token; the Account screen even forces one.
      for (let second = 0; second <= 75; second++) {
        now = start + second * 1_000;
        const before = platform.calls();
        await Promise.all([ensureFreshPlatformToken(config), readFreshEntitlementsView(config, { force: true })]);
        if (platform.calls() > before) attemptsAt.push(second);
      }
      expect(attemptsAt).toEqual([0, 10, 30, 70]);
      expect(attemptsAt.filter((second) => second < 60)).toHaveLength(3);
      const view = await readFreshEntitlementsView(config);
      expect(view.connected).toBe(true);
      expect(view.account?.orgName).toBe("Kanzlei Berg");
      expect((await readEigenweltConnection(config)).refreshToken).toBe("refresh-token");
    } finally { clock.mockRestore(); }
  });

  test("a success ends the waiting, and a rejection still signs out at once", async () => {
    const config = await signedInFirm();
    let status = 503;
    const platform = await counting(() => status);
    process.env.EIGENWELT_PLATFORM_URL = platform.url;
    const start = Date.now();
    let now = start;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      await ensureFreshPlatformToken(config);
      status = 200;
      now = start + 10_001;
      expect(await ensureFreshPlatformToken(config)).toBe("rotated-access");
      await writeEigenweltConnection(config, { accessTokenExpiresAt: now - 1 });
      status = 401;
      await ensureFreshPlatformToken(config);
      expect(platform.calls()).toBe(3);
      expect((await readFreshEntitlementsView(config)).connected).toBe(false);
    } finally { clock.mockRestore(); }
  });

  test("an unreachable platform shows as offline, not as a platform error", async () => {
    const offline = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = "http://127.0.0.1:1";
    expect(await readFreshEntitlementsView(offline)).toMatchObject({ connected: true, reconnecting: true, offline: true });
    const failing = await signedInFirm();
    process.env.EIGENWELT_PLATFORM_URL = (await counting(() => 503)).url;
    const view = await readFreshEntitlementsView(failing);
    expect(view.reconnecting).toBe(true);
    expect(view.offline).toBeUndefined();
  });
});

describe("reconnecting at once when the network is back", () => {
  /** A platform that is unreachable (the connection is dropped), answers 503, or works. */
  async function platform(dropAfterMs = 0): Promise<{ url: string; calls: () => number; set: (mode: "down" | "error" | "up") => void }> {
    let calls = 0;
    let mode: "down" | "error" | "up" = "down";
    const server: Server = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST" || req.url !== "/api/desktop/refresh") { res.writeHead(404).end(); return; }
      calls++;
      if (mode === "down") { setTimeout(() => req.socket.destroy(), dropAfterMs); return; }
      const ok = mode === "up";
      res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" }).end(JSON.stringify(ok
        ? { platformToken: "rotated-access", refreshToken: "rotated-refresh", accessTokenExpiresAt: Date.now() + 900_000 }
        : { code: "unavailable" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("platform failed to bind");
    return { url: `http://127.0.0.1:${address.port}`, calls: () => calls, set: (next) => { mode = next; } };
  }

  async function offlineFirm() {
    const config = await signedInFirm();
    const p = await platform();
    process.env.EIGENWELT_PLATFORM_URL = p.url;
    expect(await readFreshEntitlementsView(config)).toMatchObject({ connected: true, offline: true });
    expect(p.calls()).toBe(1);
    return { config, platform: p };
  }

  test("nothing happens while connected: no extra request", async () => {
    const config = await signedInFirm();
    const p = await platform();
    p.set("up");
    process.env.EIGENWELT_PLATFORM_URL = p.url;
    await ensureFreshPlatformToken(config);
    expect(p.calls()).toBe(1);
    expect(reconnectNow(config, "network")).toBeNull();
    expect(reconnectNow(config, "user")).toBeNull();
    expect(p.calls()).toBe(1);
  });

  test("the operating system reports the network: the waiting profile reconnects now and catches up", async () => {
    const { config, platform: p } = await offlineFirm();
    const caughtUp: string[] = [];
    cleanups.push(onReconnected((changed) => caughtUp.push(changed.configPath ?? "")));
    p.set("up");
    // Well inside the 10 s wait. (The desktop calls `reconnectWaitingProfiles`, which does this for every waiting profile.)
    void reconnectNow(config, "network");
    for (let waited = 0; !caughtUp.includes(config.configPath ?? "") && waited < 3_000; waited += 20) await Bun.sleep(20);
    expect(caughtUp).toContain(config.configPath ?? "");
    const view = await readFreshEntitlementsView(config);
    expect(view.offline).toBeUndefined();
    expect(view.reconnecting).toBeUndefined();
    expect((await readEigenweltConnection(config)).platformToken).toBe("rotated-access");
  });

  test("an answer from the same platform ends the wait; another host's answer or a platform error does not", async () => {
    const { config, platform: p } = await offlineFirm();
    // The firm's own data service in the office answers: says nothing about the internet.
    notePlatformAnswer("https://daten.kanzlei.test/api/tasks");
    await Bun.sleep(100);
    expect(p.calls()).toBe(1);
    p.set("up");
    notePlatformAnswer(`${p.url}/api/hub/items`);
    for (let waited = 0; p.calls() < 2 && waited < 3_000; waited += 20) await Bun.sleep(20);
    await Bun.sleep(100);
    expect(p.calls()).toBe(2);
    expect((await readFreshEntitlementsView(config)).offline).toBeUndefined();

    // A platform that answers with errors is not asked again on every other answer.
    const failing = await signedInFirm();
    const q = await platform();
    q.set("error");
    process.env.EIGENWELT_PLATFORM_URL = q.url;
    expect((await readFreshEntitlementsView(failing)).reconnecting).toBe(true);
    notePlatformAnswer(`${q.url}/api/hub/items`);
    await Bun.sleep(100);
    expect(q.calls()).toBe(1);
  });

  test("the user asks (account opened, Try again, message sent): one attempt now, no second refresh", async () => {
    const { config, platform: p } = await offlineFirm();
    p.set("up");
    const view = await readFreshEntitlementsView(config, { force: true, reconnect: "user" });
    expect(view).toMatchObject({ connected: true });
    expect(view.offline).toBeUndefined();
    expect(p.calls()).toBe(2);
  });

  test("clicking cannot bring back the storm: at most one attempt per 5 s, and the schedule still doubles", async () => {
    const { config, platform: p } = await offlineFirm();
    const start = Date.now();
    let now = start;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const attemptsAt: number[] = [];
      // A click every 250 ms for 20 s, and the app's own reads in between.
      for (let tick = 1; tick <= 80; tick++) {
        now = start + tick * 250;
        const before = p.calls();
        await (reconnectNow(config, "user") ?? readFreshEntitlementsView(config, { force: true }));
        if (p.calls() > before) attemptsAt.push((now - start) / 1000);
      }
      expect(attemptsAt).toEqual([0.25, 5.25, 10.25, 15.25]);
      // Still offline, still signed in.
      expect(await readFreshEntitlementsView(config)).toMatchObject({ connected: true, offline: true });
      // Back online: the next allowed attempt succeeds and clears any attempt put off to later.
      p.set("up");
      now = start + 25_000;
      await reconnectNow(config, "user");
      expect((await readFreshEntitlementsView(config)).offline).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  test("without any signal the scheduled back-off stays: at most 3 attempts in the first minute", async () => {
    const { config, platform: p } = await offlineFirm();
    const start = Date.now();
    let now = start;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (let second = 1; second <= 59; second++) {
        now = start + second * 1_000;
        await readFreshEntitlementsView(config, { force: true });
      }
      expect(p.calls()).toBe(3);
    } finally { clock.mockRestore(); }
  });

  test("an open chat stream survives the network-back triggers, a forced refresh and the reconnect", async () => {
    const { config, platform: p } = await offlineFirm();
    // Stands in for a running chat answer: a response streamed in small pieces, as the engine's event stream is.
    let closedByClient = false;
    const chat: Server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const tick = setInterval(() => res.write("data: {\"delta\":\"x\"}\n\n"), 20);
      req.on("close", () => { clearInterval(tick); closedByClient = true; });
    });
    await new Promise<void>((resolve) => chat.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => { chat.closeAllConnections(); return new Promise<void>((resolve) => chat.close(() => resolve())); });
    const address = chat.address();
    if (!address || typeof address === "string") throw new Error("chat failed to bind");
    const response = await fetch(`http://127.0.0.1:${address.port}/event`);
    const reader = response.body!.getReader();
    let chunks = 0;
    let failed: unknown = null;
    const reading = (async () => {
      try { for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) chunks++; }
      catch (error) { failed = error; }
    })();
    await Bun.sleep(100);

    p.set("up");
    reconnectWaitingProfiles("network");
    void reconnectNow(config, "network");
    notePlatformAnswer(`${p.url}/api/hub/items`);
    wakeSyncEvents(config);
    await readFreshEntitlementsView(config, { force: true, reconnect: "user" });
    await readFreshEntitlementsView(config, { force: true });
    const before = chunks;
    await Bun.sleep(200);

    expect((await readFreshEntitlementsView(config)).offline).toBeUndefined();
    expect(failed).toBeNull();
    expect(closedByClient).toBe(false);
    expect(chunks).toBeGreaterThan(before);
    await reader.cancel();
    await reading;
  });

  test("a request that meets an attempt started just before the network came back gets its own attempt", async () => {
    const config = await signedInFirm();
    // Each failing attempt takes 150 ms here, like a connection that is still being set up.
    const p = await platform(150);
    process.env.EIGENWELT_PLATFORM_URL = p.url;
    await readFreshEntitlementsView(config);
    const start = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => start + 10_001 + (performance.now() % 1));
    try {
      // The scheduled attempt starts while the network is still down...
      const scheduled = ensureFreshPlatformToken(config);
      for (let waited = 0; p.calls() < 2 && waited < 2_000; waited += 5) await Bun.sleep(5);
      // ...the network comes back and the signal arrives while it is running.
      p.set("up");
      const signal = reconnectNow(config, "network");
      expect(signal).not.toBeNull();
      await scheduled;
      await signal;
      expect(p.calls()).toBe(3);
      expect((await readFreshEntitlementsView(config)).offline).toBeUndefined();
    } finally { clock.mockRestore(); }
  });
});

