import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEigenweltEntitlements } from "./eigenwelt-auth.js";
import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { writeCachedEigenweltPaidManifest } from "./eigenwelt-paid-manifest.js";
import { firstProjectInput, projectEvidence, readProposals, suggestFirstProjects } from "./first-projects.js";
import { bootstrapRuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import { prepareConnectorStorage, writeConnectorConnections } from "./connectors/store.js";
import type { ServerConfig } from "./types.js";

const actions = ["Review the lease provisions", "Prepare a closing checklist", "Draft a client update"];
const driveFile = { name: "Willow - Harbour lease.pdf", modifiedAt: 123 };
const choice = { name: "Harbour lease", client: "Willow", matter: "Harbour lease", evidence: [1], actions };
const message = { subject: "Letter", body: "Whole message", date: 1, from: null, to: null };

test("the endpoint rejects client-supplied filenames, paths and arbitrary input", () => {
  expect(firstProjectInput.safeParse({ language: "en" }).success).toBe(true);
  for (const payload of [{ files: [driveFile] }, { path: "/Documents" }, { messages: [message] }]) {
    expect(firstProjectInput.safeParse({ language: "en", ...payload }).success).toBe(false);
  }
});

test("combine sources newest first, cap both at 25, and omit oversized conversations in full", () => {
  const files = Array.from({ length: 30 }, (_, modifiedAt) => ({ name: modifiedAt + ".pdf", modifiedAt }));
  const threads = files.map(({ modifiedAt }) => ({ modifiedAt, messages: [{ ...message, date: modifiedAt }] }));
  const sources = projectEvidence([...files, ...files], threads);
  expect(sources).toHaveLength(50);
  expect(sources[0].file).toBe("29.pdf");
  expect(sources[25].thread?.[0].date).toBe(29);
  expect(sources[49].thread?.[0].date).toBe(5);
  const large = { modifiedAt: 50, messages: [message, { ...message, body: "x".repeat(9000) }] };
  expect(projectEvidence([], [threads[0], large], 5000)).toEqual([{ id: 1, thread: threads[0].messages }]);
});

test("omit unsupported fields, invalid evidence, duplicate or invented projects and excess choices", () => {
  const sources = projectEvidence([driveFile], []);
  const projects = readProposals(JSON.stringify({ projects: [
    { ...choice, evidence: [7] }, { ...choice, client: "Will" }, choice,
    { ...choice, name: "Unknown", client: "", matter: null },
    { name: "Willow renewal", evidence: [1], actions },
    { ...choice, name: "Harbour closing", matter: "" }, { ...choice, name: "Willow agreement" },
  ] }), sources);
  expect(projects).toEqual([
    { name: "Harbour lease", client: null, matter: "Harbour lease", actions },
    { name: "Willow renewal", client: null, matter: null, actions },
    { name: "Harbour closing", client: "Willow", matter: null, actions },
  ]);
  expect(readProposals(JSON.stringify({ projects: [choice] }), [])).toEqual([]);
});

test("only active cloud connections supply filenames to Luna and disconnects cancel inference", async () => {
  const root = await mkdtemp(join(tmpdir(), "lw-first-projects-"));
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "fixture", hostToken: "fixture-host", configPath: join(root, "server.json"),
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces: [], authorizedRoots: [root],
    readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const nativeFetch = globalThis.fetch;
  const previous = new Map(["EIGENWELT_PLATFORM_URL", "LEGALWORK_RUNTIME_DB", "LEGALWORK_STORAGE_STORE"].map(key => [key, process.env[key]]));
  const broker = "https://first-projects.test";
  process.env.EIGENWELT_PLATFORM_URL = broker;
  process.env.LEGALWORK_RUNTIME_DB = join(root, "runtime.sqlite");
  process.env.LEGALWORK_STORAGE_STORE = join(root, "file-storage.json");
  const owner = JSON.stringify([broker, "org", "test"]);
  const connection = { id: "drive", nangoConnectionId: "test-grant", createdAt: null, needsReconnect: false };
  const requests: { path: string; auth: string | null; body: string }[] = [];
  let reads = 0, disconnect = false;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/connectors") return Response.json({ configured: true, providers: [{ id: "google-drive" }] });
    if (url.pathname.endsWith("/status")) return Response.json({ connection: { ...connection, id: connection.nangoConnectionId } });
    if (url.pathname.endsWith("/token")) return Response.json({ accessToken: "test-drive", expiresAt: new Date(Date.now() + 3600000).toISOString() });
    if (url.pathname === "/drive/v3/files") {
      reads++;
      if (disconnect) await writeConnectorConnections(config, owner, "google-drive", []);
      return Response.json({ files: [{ name: driveFile.name, modifiedTime: "2026-01-15T12:00:00Z" }] });
    }
    requests.push({ path: url.pathname, auth: new Headers(init?.headers).get("authorization"), body: String(init?.body) });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ projects: [choice] }) } }] });
  }, { preconnect: nativeFetch.preconnect });
  try {
    await bootstrapRuntimeOpencodeConfig(config);
    await prepareConnectorStorage(config);
    const run = () => suggestFirstProjects(config, { language: "en" }, AbortSignal.timeout(3000));
    const baseURL = "https://luna.test/v1";
    const manifest = { apiKey: "test-subscription", baseURL, models: [{ id: "gpt-6-luna-eu", region: "EU" }] };
    await writeCachedEigenweltPaidManifest(config, manifest);
    expect(await run()).toEqual([]);
    await writeEigenweltConnection(config, {
      entitlements: parseEigenweltEntitlements({ plan: "plus", subscriptionStatus: "active", features: ["premium_models"], seats: 1 }),
      account: { userId: "test", userName: null, userEmail: "test@example.com", orgId: "org", orgName: "Example" },
      platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    });
    expect(await run()).toEqual([]);
    expect(reads).toBe(0);
    await writeConnectorConnections(config, owner, "google-drive", [connection]);
    await writeCachedEigenweltPaidManifest(config, { ...manifest, models: [{ id: "other" }] });
    expect(await run()).toEqual([]);
    expect(requests).toHaveLength(0);
    await writeCachedEigenweltPaidManifest(config, manifest);
    expect(await run()).toEqual([{ name: choice.name, client: choice.client, matter: choice.matter, actions }]);
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe("/v1/chat/completions");
    expect(requests[0].auth).toBe("Bearer test-subscription");
    expect(requests[0].body).toContain('"model":"gpt-6-luna-eu"');
    expect(requests[0].body).toContain(driveFile.name);
    expect(requests[0].body).not.toContain("modifiedAt");
    expect(requests[0].body).not.toContain(root);
    disconnect = true;
    expect(await run()).toEqual([]);
    expect(reads).toBe(2);
    expect(requests).toHaveLength(1);
  } finally {
    globalThis.fetch = nativeFetch;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  }
});
