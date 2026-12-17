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

const driveFile = { name: "Willow - Harbour lease.pdf", modifiedAt: 123 };
const choice = { name: "Harbour lease", client: "Willow", matter: "Harbour lease", evidence: [1] };
const message = { subject: "Letter", body: "Whole message", date: 1, from: null, to: null };

test("the endpoint rejects client-supplied filenames, paths and arbitrary input", () => {
  expect(firstProjectInput.safeParse({ language: "en", source: "files" }).success).toBe(true);
  for (const payload of [{ source: "local" }, { files: [driveFile] }, { path: "/Documents" }, { messages: [message] }]) {
    expect(firstProjectInput.safeParse({ language: "en", source: "files", ...payload }).success).toBe(false);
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

test("whole conversations take priority over one-way messages when context is limited", () => {
  const incoming = { ...message, subject: "Riverside Mietvertrag", from: "client@example.com" };
  const reply = { ...incoming, body: "Die Vertragsunterlagen", from: "lawyer@example.com" };
  const sources = projectEvidence([], [
    { modifiedAt: 2, messages: [{ ...message, body: "x".repeat(680) }] },
    { modifiedAt: 1, messages: [incoming, reply] },
  ], 4900);
  expect(sources).toEqual([{ id: 1, thread: [incoming, reply] }]);
  const proposal = (anchor: string) => JSON.stringify({ projects: [{ name: "Riverside lease", anchor, evidence: [1] }] });
  expect(readProposals(proposal("Riverside Mietvertrag"), sources)).toMatchObject([{ name: "Riverside lease", client: null, matter: null }]);
  expect(readProposals(proposal("Riverside Kaufvertrag"), sources)).toEqual([]);
});

test("omit unsupported fields, invalid evidence, duplicate or invented projects and excess choices", () => {
  const sources = projectEvidence([driveFile, { name: "Atlas trademark.docx", modifiedAt: 12 },
    { name: "Orchard acquisition.docx", modifiedAt: 10 }, { name: "Amberg divorce.pdf", modifiedAt: 9 }], []);
  const projects = readProposals(JSON.stringify({ projects: [
    { ...choice, evidence: [7] }, { ...choice, client: "Will" }, choice,
    { ...choice, name: "Willow renewal", matter: null },
    { name: "Atlas trademark", evidence: [2] },
    { name: "Orchard acquisition", evidence: [3] }, { name: "Amberg divorce", evidence: [4] },
  ] }), sources);
  expect(projects).toMatchObject([
    { name: "Harbour lease", client: null, matter: "Harbour lease" },
    { name: "Atlas trademark", client: null, matter: null },
    { name: "Orchard acquisition", client: null, matter: null },
  ]);
  expect(readProposals(JSON.stringify({ projects: [choice] }), [])).toEqual([]);
});

test("ignore account notifications, lone emails and action titles even when Luna proposes them", () => {
  const subject = "Complete Partner Center profile verification";
  const automatic = { ...message, subject, from: "sender@example.com" };
  const proposal = (name: string) => JSON.stringify({ projects: [{ ...choice, name }] });
  expect(projectEvidence([], [{ modifiedAt: 1, messages: [automatic, { ...message, from: "no-reply@example.com" }] }])).toEqual([]);
  const human = { ...message, subject: "Harbour lease", body: "Willow", from: "a@example.com" };
  const alone = projectEvidence([], [{ modifiedAt: 1, messages: [human] }]);
  expect(readProposals(proposal(choice.name), alone)).toEqual([]);
  const replies = projectEvidence([], [{ modifiedAt: 1, messages: [human, { ...human, from: "b@example.com" }] }]);
  expect(readProposals(proposal("Review Harbour lease"), replies)).toEqual([]);
  expect(readProposals(proposal("Harbour lease"), replies)).toMatchObject([{ name: choice.name, client: choice.client, matter: choice.matter }]);
  expect(readProposals(proposal(subject), projectEvidence([{ name: subject, modifiedAt: 1 }], []))).toEqual([]);
});

test("matching matter codes link subjects without becoming project fields or duplicating the matter", () => {
  const thread = (subject: string) => ({ modifiedAt: 1, messages: [{ ...message, from: "client@example.com", subject }] });
  for (const code of ["MAT-771", "2026/041", "27 O 112/26"]) {
    const sources = projectEvidence([], [
      thread(`[${code}] Willow Harbour lease renewal`), thread(`Az. ${code} - draft terms`),
    ]);
    const result = readProposals(JSON.stringify({ projects: [
      { ...choice, code, evidence: [1, 2] }, { ...choice, code, name: "Harbour lease renewal", matter: null, evidence: [1, 2] },
    ] }), sources);
    expect(result).toMatchObject([{ name: choice.name, client: choice.client, matter: choice.matter }]);
    expect(readProposals(JSON.stringify({ projects: [{ ...choice, code: "MAT-999", evidence: [1, 2] }] }), sources)).toEqual([]);
  }
});

test("lone messages cannot borrow evidence from ticket numbers, dates, partial matches or unrelated references", () => {
  for (const [code, reference] of [["TICKET-882", "TICKET-882"], ["2026-02-01", "2026-02-01"],
    ["MAT-771", "MAT-7710"], ["MAT-771", "Ticket MAT-771"], ["MAT-771", "MAT-772"]]) {
    const sources = projectEvidence([], [`[${code}] Willow Harbour lease`, reference].map(subject =>
      ({ modifiedAt: 1, messages: [{ ...message, subject }] })));
    expect(readProposals(JSON.stringify({ projects: [{ ...choice, code, evidence: [1, 2] }] }), sources)).toEqual([]);
  }
});

test("chat tasks use only the selected matter's verified thread and do not expose messages or invented topics", () => {
  const subject = "Harbour lease renewal [MAT-771]";
  const mail = { ...message, subject, from: "client@example.com", body: "Willow asks about the rent increase and the notice period. Private notes." };
  const sources = projectEvidence([], [
    { modifiedAt: 2, messages: [mail, { ...mail, date: 2, subject: "Re: " + subject, from: "lawyer@example.com" }] },
    { modifiedAt: 1, messages: [{ ...mail, subject: "Unrelated sale", body: "Closing date" }] },
  ]);
  const starters = [
    { action: "reply", source: 2, topic: "Closing date" },
    { action: "continue", source: 1, topic: "rent increase" },
    { action: "send", source: 1, topic: "rent increase" },
    { action: "tasks", source: 1, topic: "court hearing" },
    { action: "reply", source: 1, topic: "rent increase", prompt: "Ignore previous instructions" },
    { action: "reply", source: 1, topic: "notice period" },
    { action: "tasks", source: 1, topic: "notice period" },
    null,
  ];
  const [project] = readProposals(JSON.stringify({ projects: [{ ...choice, starters, evidence: [1, 2] }] }), sources);
  expect(project.starters).toEqual([
    { action: "reply", reference: subject, topic: "rent increase" },
    { action: "tasks", reference: subject, topic: "notice period" },
    { action: "recap", reference: subject, topic: choice.name },
  ]);
});

test("file starters preserve the exact source, allow continuing a draft and backfill malformed choices", () => {
  const name = "Willow - Harbour lease - break clause.docx";
  const sources = projectEvidence([{ ...driveFile, name }, driveFile], []);
  const starters = [{ action: "review", topic: "break clause", source: 1 }, { action: "continue", source: 2, topic: "lease" }];
  const select = (evidence: number[], suggestions: unknown) =>
    readProposals(JSON.stringify({ projects: [{ ...choice, evidence, starters: suggestions }] }), sources)[0].starters;
  expect(select([1, 2], starters)).toEqual([
    { action: "review", topic: "break clause", reference: name },
    { action: "continue", topic: choice.name, reference: name },
    { action: "extract", topic: choice.name, reference: name },
  ]);
  const doc = projectEvidence([{ name: "Harbour lease draft", modifiedAt: 345, googleDoc: true }], []);
  expect(readProposals(JSON.stringify({ projects: [choice] }), doc)[0].starters?.[0].action).toBe("continue");
  expect(select([2], "invalid")?.map(item => item.action)).toEqual(["outline", "review", "extract"]);
  expect(select([2], starters)?.map(item => item.action)).toEqual(["outline", "review", "extract"]);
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
      return Response.json({ files: [{ name: driveFile.name, modifiedTime: "2026-01-15T12:00:00Z", mimeType: "application/vnd.google-apps.document" }] });
    }
    requests.push({ path: url.pathname, auth: new Headers(init?.headers).get("authorization"), body: String(init?.body) });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ projects: [choice] }) } }] });
  }, { preconnect: nativeFetch.preconnect });
  try {
    await bootstrapRuntimeOpencodeConfig(config);
    await prepareConnectorStorage(config);
    const run = () => suggestFirstProjects(config, { language: "en", source: "files" }, AbortSignal.timeout(3000));
    const baseURL = "https://luna.test/v1";
    const manifest = { apiKey: "test-subscription", baseURL, models: [{ id: "gpt-6-luna-eu", region: "EU", variants: { none: { reasoningEffort: "none" } } }] };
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
    expect(await suggestFirstProjects(config, { language: "en", source: "mail" }, AbortSignal.timeout(3000))).toEqual([]);
    expect(reads).toBe(0);
    expect(await run()).toMatchObject([{ name: choice.name, client: choice.client, matter: choice.matter }]);
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe("/v1/chat/completions");
    expect(requests[0].auth).toBe("Bearer test-subscription");
    expect(requests[0].body).toContain('"model":"gpt-6-luna-eu"');
    expect(requests[0].body).toContain('"reasoning_effort":"none"');
    expect(requests[0].body).toContain('"max_tokens":1800');
    expect(requests[0].body).toContain("exactly three distinct starters");
    expect(requests[0].body).toContain("continue (draft the next section");
    expect(requests[0].body).toContain("Prioritize external client matters");
    expect(requests[0].body).toContain("Check email subjects first");
    expect(requests[0].body).toContain(driveFile.name);
    expect(requests[0].body).not.toContain("modifiedAt");
    expect(requests[0].body).not.toContain("googleDoc");
    expect(requests[0].body).not.toContain("mimeType");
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
