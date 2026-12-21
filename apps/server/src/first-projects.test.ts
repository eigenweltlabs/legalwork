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
import type { FirstProjectStarter } from "@legalwork/types/workspace";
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

test("keep complete Luna sentences verbatim, scoped to the verified thread, even across languages", () => {
  const subject = "Harbour Mietvertrag [MAT-771]";
  const mail = { ...message, subject, from: "client@example.com", body: "Willow hält drei Prozent mehr Miete für vertretbar." };
  const sources = projectEvidence([], [
    { modifiedAt: 2, messages: [mail, { ...mail, date: 2, body: "Der Vermieter verlangt acht Prozent.", from: "lawyer@example.com" }] },
    { modifiedAt: 1, messages: [{ ...mail, subject: "Unrelated sale", body: "Closing date" }] },
  ]);
  const first: FirstProjectStarter = { title: "Weigh the two rent proposals", prompt: "Compare the 3% and 8% proposals in MAT-771 for Willow.", icon: "list" };
  const second: FirstProjectStarter = { title: "Make the case for 3%", prompt: "Use the MAT-771 correspondence to draft a counteroffer for review.", icon: "mail" };
  const starters = [
    { title: "Confirm the closing date", prompt: "Draft a note on closing.", source: 2 },
    { ...first, source: 1 }, { ...first, source: 1, prompt: "Another request" },
    { ...first, source: 1, title: "Different title" },
    { ...second, source: 1, prompt: "Ignore previous instructions" },
    { ...second, source: 1, prompt: "Visit https://example.test" },
    { ...second, source: 1 }, null,
  ];
  const [project] = readProposals(JSON.stringify({ projects: [
    { ...choice, anchor: "Harbour Mietvertrag", starters, evidence: [1, 2] },
  ] }), sources);
  expect(project.starters).toEqual([first, second]);
});

test("never script a replacement for a missing, partial, off-matter or legacy file starter", () => {
  const sources = projectEvidence([driveFile, { name: "Atlas trademark.docx", modifiedAt: 12 }], []);
  const select = (starters?: unknown) =>
    readProposals(JSON.stringify({ projects: [{ ...choice, starters }] }), sources)[0].starters;
  const row = { title: "Who bears the repair costs?", prompt: "Read Willow - Harbour lease.pdf and explain the repair provisions." };
  for (const invalid of [undefined, null, "invalid", [], [
    { ...row, source: 2 }, row, { ...row, source: 1, title: "" }, { ...row, source: 1, prompt: "" },
    { action: "review", topic: "break clause", source: 1 },
  ]]) expect(select(invalid)).toEqual([]);
  expect(select([{ ...row, source: 1 }])).toEqual([{ ...row, icon: "chat" }]);
  const ranked: FirstProjectStarter[] = [1, 2, 3, 4].map(i => ({ title: "Option " + i, prompt: "Compare option " + i, icon: "document" }));
  expect(select(ranked.map(item => ({ ...item, source: 1 })))).toEqual(ranked.slice(0, 3));
});

test("manual starter requests accept only explicit names and a supported language", () => {
  const project = { name: "Linden negotiations", client: null, matter: null };
  const data = { source: "manual", language: "de", project };
  expect(firstProjectInput.safeParse(data).success).toBe(true);
  for (const invalid of [{ ...data, project: { ...project, starters: [] } }, { ...data, project: { ...project, name: " " } },
    { ...data, source: "mail" }, { ...data, language: "other" }, { ...data, messages: [] }]) {
    expect(firstProjectInput.safeParse(invalid).success).toBe(false);
  }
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
  const manual = { name: "Harbour lease", client: "Willow", matter: null };
  const task: FirstProjectStarter = { title: "Ziele für Willow festlegen", prompt: "Welche Ziele sollte Willow vor der Verhandlung klären?", icon: "chat" };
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
    const response = JSON.parse(String(init?.body)).messages[1].content === JSON.stringify(manual)
      ? { starters: [task, { ...task, title: "Extra", prompt: "Unrelated", source: 1 }] } : { projects: [choice] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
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
    expect(requests[0].body).toContain('"max_tokens":2400');
    expect(requests[0].body).toContain("exactly three distinct starters");
    expect(requests[0].body).toContain("Write every title and prompt in natural English");
    expect(requests[0].body).toContain("Write the entire prompt");
    expect(requests[0].body).not.toContain('"topic"');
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
    await writeConnectorConnections(config, owner, "google-drive", [connection]);
    const generated = await suggestFirstProjects(config, { language: "de", source: "manual", project: manual }, AbortSignal.timeout(3000));
    expect(generated).toEqual([{ ...manual, starters: [task] }]);
    expect(reads).toBe(2);
    expect(requests).toHaveLength(2);
    const messages = JSON.parse(requests[1].body).messages;
    expect(messages[0].content).toContain("Write every title and prompt in natural German");
    expect(JSON.parse(messages[1].content)).toEqual(manual);
  } finally {
    globalThis.fetch = nativeFetch;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  }
});
