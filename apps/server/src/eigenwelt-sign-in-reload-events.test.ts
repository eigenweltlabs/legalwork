import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeLegalworkRuntimeConfigFile } from "./legalwork-runtime-config.js";
import { startServer } from "./server.js";
import type { ReloadEvent, ServerConfig } from "./types.js";

/**
 * A sign-in to a firm with its own connection (`client_mcp`) rewrites the
 * project's generated engine configuration. The server's file watcher reported
 * that write as a changed "opencode.json", and the window answered with a
 * second engine reload on top of the one the sign-in already does.
 */

const priorEnv = { ...process.env };
let temporary: string;
let config: ServerConfig;
let app: Awaited<ReturnType<typeof startServer>>;
let engine: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "legalwork-sign-in-events-"));
  for (const key of [
    "LEGALWORK_TOKEN_STORE",
    "LEGALWORK_RUNTIME_DB",
    "LEGALWORK_ENV_STORE",
    "LEGALWORK_DATA_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ])
    process.env[key] = join(temporary, key);
  process.env.EIGENWELT_PLATFORM_URL = "http://127.0.0.1:9";
  engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
  await mkdir(join(temporary, "ws_a"), { recursive: true });
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "client-token",
    hostToken: "owner-token",
    configPath: join(temporary, "config.json"),
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [{ id: "ws_a", name: "ws_a", path: join(temporary, "ws_a"), preset: "default", workspaceType: "local" }],
    authorizedRoots: [temporary],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
    opencodeBaseUrl: `http://127.0.0.1:${engine.port}`,
    engineConfigurationMode: "native-project",
  };
  app = await startServer(config);
  // The desktop app publishes each project's configuration at start.
  await writeLegalworkRuntimeConfigFile(config, "ws_a");
});

afterAll(async () => {
  await app?.stop();
  engine?.stop(true);
  await rm(temporary, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
  Object.assign(process.env, priorEnv);
});

const call = (method: string, path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${app.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      "x-legalwork-host-token": config.hostToken,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const events = async (since: number): Promise<{ items: ReloadEvent[]; cursor: number }> =>
  (await call("GET", `/workspace/ws_a/events?since=${since}`)).json();

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a sign-in does not report the server's own configuration write as a change to reload for", async () => {
  // Let the watcher settle on the configuration published at start.
  await pause(1_500);
  const { cursor } = await events(0);

  const signIn = await call("PUT", "/workspace/ws_a/eigenwelt/connection", {
    entitlements: { plan: "plus", subscriptionStatus: "active", features: ["premium_models", "client_mcp"] },
    account: { userId: "member", orgId: "firm", orgName: "Test firm", userName: "Test member", userEmail: null },
    platformURL: "http://127.0.0.1:9",
    platformToken: "access",
    accessTokenExpiresAt: Date.now() + 3_600_000,
    baseURL: "https://paid.gateway.test/v1",
    apiKey: "sk-firm-key",
    models: [{ id: "Eigenwelt Europe" }],
  });
  expect(signIn.status).toBe(200);

  // The watcher reports a change about 1.5 s after the write.
  await pause(3_000);
  expect((await events(cursor)).items).toEqual([]);

  // The watcher is still at work: a configuration file the member edits is reported.
  await writeFile(join(temporary, "ws_a", "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json" }));
  let reported: ReloadEvent[] = [];
  for (let attempt = 0; attempt < 50 && reported.length === 0; attempt += 1) {
    await pause(100);
    reported = (await events(cursor)).items;
  }
  expect(reported.map((event) => event.reason)).toEqual(["config"]);
}, 20_000);
