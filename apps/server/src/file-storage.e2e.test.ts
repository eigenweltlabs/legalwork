import { workdayChatReader } from "./time-capture/workday-chat.test-support.js";
import { nativePluginTools } from "./opencode-plugins/native-plugin-test-support.js";
const LegalWorkStorageTools = (context = {}) => nativePluginTools({ ...LegalWorkStorageToolsDefinition,
  setup: ctx => LegalWorkStorageToolsDefinition.setup(new Proxy(ctx, { get(target, property, receiver) {
    if (property === "model") return { list: async () => ({ data: [
      { providerID: "fixture", id: "pdf", capabilities: { input: ["text", "pdf"] } },
      { providerID: "fixture", id: "text", capabilities: { input: ["text"] } },
    ] }) };
    return Reflect.get(target, property, receiver);
  } })),
}, context);
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import LegalWorkStorageToolsDefinition from "./opencode-plugins/legalwork-storage-tools.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { S3Client, CreateBucketCommand } from "@aws-sdk/client-s3";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { Storage } from "@google-cloud/storage";
import {
  STORAGE_MAX_FILE_BYTES,
  storageInputSchema,
  type StorageInput,
  type StoragePage,
  storageTransferEventSchema,
  type StorageTransferEvent,
} from "@legalwork/types/file-storage";
import { serverSentEvents } from "@legalwork/types/sync-events";
import { captureProfile } from "./time-capture/profile.js";
import { projectSyncStore } from "./project-sync-store.js";
import { backOfficeAccess } from "./back-office/access.js";
import { dayInZone } from "./calendar/dates.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";
import { withStorage } from "./file-storage/service.js";
import { StorageStore, mergeStorageSecrets } from "./file-storage/store.js";
import { StorageOAuth } from "./file-storage/oauth/session.js";
import { oauthVaultPath } from "./file-storage/oauth/vault.js";
import { connectorRuntimeCapability } from "./connectors/capability.js";
import { storagePath, providerError } from "./file-storage/common.js";
import { webdavFixture } from "./file-storage/testing/webdav.js";
import { zipSync, strToU8 } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { ensureWikiAgentToken, grantWikiAgentSession, revokeWikiAgentSession } from "./wiki/agent-access.js";

let temporary: string;
let rootPath: string;
let config: ServerConfig;
let server: Awaited<ReturnType<typeof startServer>>;
let base: string;
const viewerToken = "owt_retired_viewer";
const priorEnv = { ...process.env };
const idSchema = z.object({ connection: z.object({ id: z.string() }) });
const fileSchema = z.object({ dataBase64: z.string(), version: z.string(), writable: z.boolean() });
// The drives on this computer (LegalWork storage, network drives, sync folders) differ per machine: these tests are about connections.
const rootSchema = z.object({ roots: z.array(z.object({ id: z.string(), name: z.string(), writable: z.boolean(), kind: z.string().optional() })) })
  .transform(({ roots }) => ({ roots: roots.filter((root) => !["firm", "disk", "projects"].includes(root.kind ?? "")) }));
const offlineInput = () =>
  storageInputSchema.parse({ name: "Firm WebDAV", config: { kind: "webdav", endpoint: "http://127.0.0.1:1" } });

async function api(
  method: string,
  suffix: string,
  body?: unknown,
  scope: "owner" | "collaborator" | "viewer" | "none" = "owner",
  workspaceId = "storage-test",
  extraHeaders: Record<string, string> = {},
) {
  const response = await fetch(`${base}/workspace/${workspaceId}/storage${suffix}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(scope !== "none" ? { authorization: `Bearer ${scope === "viewer" ? viewerToken : config.token}` } : {}),
      ...(scope === "owner" ? { "x-legalwork-host-token": config.hostToken } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return response;
}
async function connect(input: StorageInput) {
  const response = await api("POST", "", input);
  expect(response.status).toBe(201);
  return idSchema.parse(await response.json()).connection.id;
}

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "legalwork-storage-tests-"));
  rootPath = join(temporary, "share");
  await mkdir(rootPath, { recursive: true });
  for (const key of [
    "LEGALWORK_STORAGE_STORE",
    "LEGALWORK_TOKEN_STORE",
    "LEGALWORK_RUNTIME_DB",
    "LEGALWORK_ENV_STORE",
    "LEGALWORK_DATA_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ])
    process.env[key] = join(temporary, key);
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "storage-test-client",
    hostToken: "storage-test-owner",
    configPath: join(temporary, "config.json"),
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [
      { id: "storage-test", name: "Storage", path: temporary, preset: "default", workspaceType: "local" },
      { id: "other-workspace", name: "Other", path: rootPath, preset: "default", workspaceType: "local" },
    ],
    authorizedRoots: [temporary],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  server = await startServer(config);
  base = `http://127.0.0.1:${server.port}`;
  process.env.LEGALWORK_SERVER_URL = base;
  process.env.LEGALWORK_SERVER_TOKEN = config.token;
});
afterAll(async () => {
  await server?.stop();
  await rm(temporary, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
  Object.assign(process.env, priorEnv);
});

test("time tracking records explicit storage writes without counting reads or failed overwrites", async () => {
  const dav = webdavFixture();
  const id = await connect(storageInputSchema.parse({ name: "Test file account", config: { kind: "webdav", endpoint: dav.endpoint + "/first" } }));
  try {
    const name = "Time-tracking-fixture.txt", bytes = (text: string) => Buffer.from(text).toString("base64");
    expect((await api("POST", "/" + id + "/file", { path: name, dataBase64: bytes("private contents") })).status).toBe(201);
    const first = fileSchema.parse(await (await api("GET", "/" + id + "/file?path=" + name)).json());
    expect((await api("PUT", "/" + id + "/file", { path: name, version: first.version, dataBase64: bytes("private edit") })).status).toBe(200);
    expect((await api("PUT", "/" + id + "/file", { path: name, version: first.version, dataBase64: bytes("failed edit") })).status).toBe(409);
    const owner = await captureProfile(config, await backOfficeAccess(config));
    const date = dayInZone(new Date().toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone);
    const readDay = await workdayChatReader(config, owner.profileId, server.port);
    await readDay(date);
    const journal = JSON.parse(await readFile(join(owner.path + ".day-log", date + ".json"), "utf8"));
    expect(journal.observations.filter((row: { proposal: { narrative: string } }) => row.proposal.narrative === name)
      .map((row: { proposal: { changeSummary: string } }) => row.proposal.changeSummary).sort()).toEqual(["Saved " + name, "Uploaded " + name]);
    expect(JSON.stringify(journal)).not.toContain("private contents");
  } finally {
    await api("DELETE", "/" + id);
    await dav.server.stop(true);
  }
});

test("storage_read_file reads Office and PDF sources without a viewer or sandbox and preserves pagination", async () => {
  const dav = webdavFixture();
  const docx = Buffer.from(zipSync({ "word/document.xml": strToU8('<w:document><w:body><w:p><w:t>Client: Alder Ltd.</w:t></w:p><w:tbl><w:tr><w:tc><w:p><w:t>Matter: acquisition.</w:t></w:p></w:tc></w:tr></w:tbl></w:body></w:document>') }));
  dav.files.set("first/source.docx", docx);
  dav.files.set("first/broken.docx", Buffer.from("invalid zip"));
  dav.files.set("first/deck.pptx", Buffer.from(zipSync({ "ppt/slides/slide1.xml": strToU8('<a:p><a:t>Board approval</a:t></a:p>') })));
  dav.files.set("first/sheet.xlsx", Buffer.from(zipSync({ "xl/worksheets/sheet1.xml": strToU8('<worksheet><row><c t="inlineStr"><is><t>Budget</t></is></c><c><v>45000</v></c></row></worksheet>') })));
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText("Client consent is required before assigning this engagement to another firm.", { font, size: 12 });
  dav.files.set("first/source.pdf", Buffer.from(await pdf.save()));
  const id = await connect(storageInputSchema.parse({ name: "Source reading", readOnly: true, config: { kind: "webdav", endpoint: `${dav.endpoint}/first` } }));
  const plugin = await LegalWorkStorageTools();
  await plugin.runtime.hook("session", "model.request", { sessionID: "source-reading", agent: "build", kind: "primary", model: { providerID: "fixture", id: "text" } });
  const read = (path: string, args: Record<string, unknown> = {}) => plugin.tool.storage_read_file.execute({ connection_id: id, path, ...args }, { directory: temporary, sessionID: "source-reading" }).then(parseToolJson);
  try {
    const first = await read("source.docx", { max_chars: 24 });
    expect(first).toMatchObject({ complete: true, extraction: "native", writable: false, next_offset: 24 });
    const rest = await read("source.docx", { offset: first.next_offset });
    expect(first.text + rest.text).toContain("Client: Alder Ltd.");
    expect(first.text + rest.text).toContain("Matter: acquisition.");
    expect(first.text.length + rest.text.length).toBe(first.total_chars);
    expect(rest).not.toHaveProperty("next_offset");
    expect(rest.source_hash).toBe(first.source_hash);
    const pdfFirst = await read("source.pdf", { max_chars: 24 });
    const pdfRest = await read("source.pdf", { offset: pdfFirst.next_offset });
    expect(pdfFirst.attached).toBe(false);
    expect(pdfFirst.text + pdfRest.text).toContain("[Page 1]\nClient consent");
    expect(pdfFirst.next_offset).toBe(24);
    expect(pdfRest).not.toHaveProperty("next_offset");
    await plugin.runtime.hook("session", "model.request", { sessionID: "source-reading", agent: "build", kind: "primary", model: { providerID: "fixture", id: "pdf" } });
    const visual = await plugin.tool.storage_read_file.executeResult({ connection_id: id, path: "source.pdf", attach: true }, { directory: temporary, sessionID: "source-reading" });
    const attachment = typeof visual.content === "string" ? undefined : visual.content?.find(part => part.type === "file");
    expect(attachment?.mime).toBe("application/pdf");
    expect(attachment?.uri).toBe(`data:application/pdf;base64,${dav.files.get("first/source.pdf")!.toString("base64")}`);
    expect(visual.output).toMatchObject({ extraction: "pdf", path: "source.pdf", writable: false });
    expect((await read("deck.pptx")).text).toContain("Board approval");
    expect((await read("sheet.xlsx")).text).toContain("Budget\t45000");
    expect(await read("broken.docx")).toMatchObject({ ok: false, code: "storage_document_read_failed" });
    const download = await read("source.docx", { format: "download" });
    expect(download).not.toHaveProperty("text");
    expect(await readFile(join(temporary, download.local_path))).toEqual(docx);
    expect(dav.files.get("first/source.docx")).toEqual(docx);
  } finally { await api("DELETE", `/${id}`); dav.server.stop(true); }
});

describe("storage API access and validation", () => {
  test("session-scoped storage tools create a folder and move files without a general client credential", async () => {
    const dav = webdavFixture();
    const ids: string[] = [];
    const sessionID = "storage-transfer-agent";
    const previousToken = process.env.LEGALWORK_SERVER_TOKEN;
    const previousAgentToken = process.env.LEGALWORK_WIKI_AGENT_TOKEN;
    try {
      for (const folder of ["first", "second", "readonly"])
        ids.push(await connect(storageInputSchema.parse({ name: folder, readOnly: folder === "readonly", config: { kind: "webdav", endpoint: `${dav.endpoint}/${folder}` } })));
      const [first, second, reference] = ids;
      const agentToken = await ensureWikiAgentToken(config);
      await grantWikiAgentSession(config, { sessionId: sessionID, directory: temporary, scope: "owner" });
      process.env.LEGALWORK_WIKI_AGENT_TOKEN = agentToken;
      process.env.LEGALWORK_SERVER_TOKEN = "not-a-general-client-credential";
      const plugin = await LegalWorkStorageTools();
      const context = { directory: temporary, sessionID };
      const transfer = (input: Record<string, unknown>) => plugin.tool.storage_transfer.execute(input, context).then(parseToolJson);
      expect(parseToolJson(await plugin.tool.storage_create_folder.execute({ connection_id: first, parent_path: "", name: "Archive" }, context))).toMatchObject({ path: "Archive", result: { ok: true } });
      expect(dav.folders.has("first/Archive")).toBe(true);
      expect(parseToolJson(await plugin.tool.storage_create_folder.execute({ connection_id: first, path: "Legacy folder" }, context))).toMatchObject({ result: { ok: true } });
      expect(dav.folders.has("first/Legacy folder")).toBe(true);
      await expect(plugin.tool.storage_create_folder.execute({ connection_id: first, path: "Archive", name: "Wrong folder" }, context)).rejects.toThrow("Use parent_path and name together");
      expect(dav.folders.has("first/Wrong folder")).toBe(false);
      expect((await api("POST", `/${first}/folders`, { path: "Ignored-name regression", name: "Wrong folder" })).status).toBe(400);
      expect(dav.folders.has("first/Ignored-name regression")).toBe(false);
      const file = { connection_id: first, path: "note.txt", kind: "file", destination_connection_id: first, destination_path: "Archive", mode: "move" };
      expect(await transfer(file)).toMatchObject({ result: { ok: true, path: "Archive/note.txt" } });
      expect(dav.files.has("first/note.txt")).toBe(false);
      expect(dav.files.get("first/Archive/note.txt")?.toString()).toBe("note");
      expect(await transfer({ ...file, path: "matter", kind: "folder", destination_connection_id: second, destination_path: "" })).toMatchObject({ result: { ok: true, path: "matter" } });
      expect(dav.files.get("second/matter/nested/b.txt")?.toString()).toBe("beta");
      expect(dav.folders.has("second/matter/empty")).toBe(true);
      expect(dav.folders.has("first/matter")).toBe(false);
      expect(await transfer({ ...file, connection_id: reference, path: "reference.txt" })).toMatchObject({ ok: false, code: "storage_read_only" });
      expect(await transfer({ ...file, path: "Archive/note.txt", destination_connection_id: reference, destination_path: "" })).toMatchObject({ ok: false, code: "storage_read_only" });
      expect(dav.files.has("first/Archive/note.txt")).toBe(true);
      expect(dav.files.has("readonly/reference.txt")).toBe(true);
      const crossWorkspace = await api("POST", `/${first}/transfer`, {}, "none", "other-workspace", {
        "x-legalwork-wiki-agent-token": agentToken,
        "x-legalwork-wiki-agent-session": sessionID,
        "x-legalwork-wiki-agent-directory": encodeURIComponent(temporary),
      });
      expect(crossWorkspace.status).toBe(403);
      expect(await crossWorkspace.json()).toMatchObject({ code: "wiki_agent_workspace_denied" });
      await grantWikiAgentSession(config, { sessionId: sessionID, directory: temporary, scope: "viewer" });
      expect(await transfer({ ...file, path: "Archive/note.txt", destination_path: "" })).toMatchObject({ ok: false, code: "forbidden" });
      expect(dav.files.has("first/Archive/note.txt")).toBe(true);
      expect(dav.files.has("first/note.txt")).toBe(false);
    } finally {
      revokeWikiAgentSession(config, sessionID);
      if (previousToken === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = previousToken;
      if (previousAgentToken === undefined) delete process.env.LEGALWORK_WIKI_AGENT_TOKEN; else process.env.LEGALWORK_WIKI_AGENT_TOKEN = previousAgentToken;
      for (const id of ids) await api("DELETE", `/${id}`);
      await dav.server.stop(true);
    }
  });
  test("streams folder progress before the transfer finishes, and reports the final path", async () => {
    const dav = webdavFixture(20);
    const ids: string[] = [];
    try {
      for (const folder of ["first", "second"])
        ids.push(await connect(storageInputSchema.parse({ name: folder, config: { kind: "webdav", endpoint: `${dav.endpoint}/${folder}` } })));
      const body = { path: "matter", kind: "folder", destinationId: ids[1], destinationPath: "", mode: "move" };
      expect((await api("POST", `/${ids[0]}/transfer`, body, "viewer", "storage-test", { Accept: "text/event-stream" })).status).toBe(401);
      const response = await api("POST", `/${ids[0]}/transfer`, body, "owner", "storage-test", { Accept: "text/event-stream" });
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      if (!response.body) throw new Error("Missing stream");
      const events: StorageTransferEvent[] = [];
      let sawPartialCopy = false;
      const feed = serverSentEvents((data) => {
        const event = storageTransferEventSchema.parse(parseToolJson(data));
        events.push(event);
        if (event.type === "progress" && event.progress.phase === "transferring" && event.progress.completedFiles === 1) {
          sawPartialCopy = true;
          expect(dav.files.has("first/matter/a.txt")).toBe(true);
          expect(dav.folders.has("second/matter")).toBe(true);
        }
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (let part = await reader.read(); !part.done; part = await reader.read()) feed(decoder.decode(part.value, { stream: true }));
      expect(sawPartialCopy).toBe(true);
      expect(events.at(-1)).toEqual({ type: "result", path: "matter" });
      expect(events.some((event) => event.type === "progress" && event.progress.phase === "completed" && event.progress.completedFiles === 2)).toBe(true);
      expect(dav.folders.has("first/matter")).toBe(false);
    } finally {
      for (const id of ids) await api("DELETE", `/${id}`);
      await dav.server.stop(true);
    }
  });
  test("moves files and nested folders through real WebDAV connections and enforces transfer access", async () => {
    const dav = webdavFixture();
    const ids: string[] = [];
    try {
      for (const [name, folder, readOnly] of [["First", "first", false], ["Second", "second", false], ["Reference", "readonly", true]]) {
        ids.push(await connect(storageInputSchema.parse({ name, config: { kind: "webdav", endpoint: `${dav.endpoint}/${folder}` }, readOnly })));
      }
      const [first, second, reference] = ids;
      const body = { path: "matter", kind: "folder", destinationId: second, destinationPath: "", mode: "move" };
      expect((await api("POST", `/${first}/transfer`, body, "viewer")).status).toBe(401);
      expect((await api("POST", `/${first}/transfer`, { ...body, path: "../outside" })).status).toBe(400);
      expect((await api("POST", `/${first}/transfer`, { ...body, destinationId: first, destinationPath: "matter/nested" })).status).toBe(400);
      expect((await api("POST", `/${first}/transfer`, { ...body, destinationId: reference })).status).toBe(403);
      expect((await api("POST", `/${first}/transfer`, body)).status).toBe(200);
      expect(dav.files.get("second/matter/nested/b.txt")?.toString()).toBe("beta");
      expect(dav.folders.has("second/matter/empty")).toBe(true);
      expect(dav.folders.has("first/matter")).toBe(false);
      expect((await api("POST", `/${first}/transfer`, { path: "note.txt", kind: "file", destinationId: first, destinationPath: "archive", mode: "move" })).status).toBe(200);
      expect(dav.files.get("first/archive/note.txt")?.toString()).toBe("note");
      expect(dav.files.has("first/note.txt")).toBe(false);
      const copy = { path: "reference.txt", kind: "file", destinationId: second, destinationPath: "", mode: "copy" };
      expect((await api("POST", `/${reference}/transfer`, { ...copy, mode: "move" })).status).toBe(403);
      expect((await api("POST", `/${reference}/transfer`, copy)).status).toBe(200);
      expect(dav.files.get("second/reference.txt")?.toString()).toBe("reference");
      expect(dav.files.has("readonly/reference.txt")).toBe(true);
      expect((await api("POST", `/${reference}/transfer`, copy)).status).toBe(409);
      expect((await api("POST", `/${first}/transfer`, { ...body, destinationId: "missing" })).status).toBe(404);
      expect((await api("POST", `/${reference}/transfer`, { ...copy, destinationId: first }, "collaborator", "other-workspace")).status).toBe(200);
      expect(dav.files.get("first/reference.txt")?.toString()).toBe("reference");
    } finally {
      for (const id of ids) await api("DELETE", `/${id}`);
      await dav.server.stop(true);
    }
  });
  test("requires authentication and owner access for managing connections", async () => {
    expect((await api("POST", "/missing/filename-search", { query: "file" }, "none")).status).toBe(401);
    expect((await api("GET", "/roots", undefined, "none")).status).toBe(401);
    expect((await api("POST", "", offlineInput(), "collaborator")).status).toBe(401);
    expect((await api("GET", "", undefined, "viewer")).status).toBe(401);
  });
  test("keeps roots lazy even if a provider is offline, and lists them in every project", async () => {
    const input = storageInputSchema.parse({
      name: "Offline WebDAV",
      config: { kind: "webdav", endpoint: "http://127.0.0.1:1" },
      secrets: { password: "never-return-this-secret" },
    });
    const id = await connect(input);
    const roots = async (scope: "owner" | "collaborator", workspaceId: string) =>
      rootSchema.parse(await (await api("GET", "/roots", undefined, scope, workspaceId)).json()).roots.map((root) => root.id);
    expect(await roots("owner", "storage-test")).toContain(id);
    expect(await roots("owner", "other-workspace")).toContain(id);
    expect(await (await api("GET", "", undefined, "owner", "other-workspace")).text()).toContain(id);
    // Collaborator-scope clients such as the Office add-in, and agents in their chats, see it everywhere too.
    expect(await roots("collaborator", "other-workspace")).toContain(id);
    const agentToken = await ensureWikiAgentToken(config);
    const agentRoots = async (scope: "owner" | "collaborator") => {
      await grantWikiAgentSession(config, { sessionId: "global-storage-agent", directory: rootPath, scope });
      const response = await api("GET", "/roots", undefined, "none", "other-workspace", {
        "x-legalwork-wiki-agent-token": agentToken,
        "x-legalwork-wiki-agent-session": "global-storage-agent",
        "x-legalwork-wiki-agent-directory": encodeURIComponent(rootPath),
        "x-legalwork-connector-token": connectorRuntimeCapability(config),
      });
      return rootSchema.parse(await response.json()).roots.map((root) => root.id);
    };
    try {
      expect(await agentRoots("owner")).toContain(id);
      expect(await agentRoots("collaborator")).toContain(id);
    } finally {
      revokeWikiAgentSession(config, "global-storage-agent");
    }
    expect((await api("PUT", `/${id}`, { ...input, name: "Renamed WebDAV", secrets: {} }, "owner", "other-workspace")).status).toBe(200);
    expect(await new StorageStore(config).get(id)).toMatchObject({ name: "Renamed WebDAV", workspaceId: "storage-test", secrets: { password: "never-return-this-secret" } });
    const list = await (await api("GET", "")).text();
    expect(list).not.toContain("never-return-this-secret");
    expect(list).toContain("configuredSecrets");
    const tested = await api(
      "POST",
      `/test?connectionId=${id}`,
      storageInputSchema.parse({ name: "Offline WebDAV", config: { kind: "webdav", endpoint: "http://127.0.0.1:1" } }),
    );
    expect(tested.status).toBe(502);
    expect(await tested.text()).not.toContain("never-return-this-secret");
    expect((await api("DELETE", `/${id}`, undefined, "owner", "other-workspace")).status).toBe(200);
    expect(await roots("owner", "storage-test")).not.toContain(id);
  });
  test("shows connections saved per project everywhere, keeping their sign-ins and telling equal names apart", async () => {
    const store = new StorageStore(config);
    const before = await readFile(store.path, "utf8").catch(() => "[]");
    const record = (id: string, workspaceId: string, name: string, updatedAt: number, endpoint = "http://127.0.0.1:1") => ({
      ...storageInputSchema.parse({ name, config: { kind: "webdav", endpoint }, secrets: { password: `${name}-${updatedAt}` } }),
      id, workspaceId, updatedAt,
    });
    const [home, other, copied, signedIn] = ["0b6f2f3c-8a35-4f5c-9a4c-1f9d7f0a1b01", "0b6f2f3c-8a35-4f5c-9a4c-1f9d7f0a1b02", "0b6f2f3c-8a35-4f5c-9a4c-1f9d7f0a1b03", "0b6f2f3c-8a35-4f5c-9a4c-1f9d7f0a1b04"];
    const dropbox = { ...storageInputSchema.parse({ name: "Dropbox", config: { kind: "oauth", provider: "dropbox" } }), id: signedIn, workspaceId: "other-workspace", updatedAt: 1 };
    await writeFile(store.path, JSON.stringify([
      record(home, "storage-test", "Tresorit Wagner", 1),
      record(other, "other-workspace", "tresorit wagner", 2),
      record(copied, "other-workspace", "Copied", 3, "http://127.0.0.1:2"),
      record(copied, "storage-test", "Copied", 4),
      dropbox,
    ]));
    const oauth = new StorageOAuth(oauthVaultPath(config));
    await oauth.vault.set(oauth.key("other-workspace", signedIn, dropbox), { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000 });
    try {
      for (const workspaceId of ["storage-test", "other-workspace"]) {
        const roots = rootSchema.parse(await (await api("GET", "/roots", undefined, "owner", workspaceId)).json()).roots;
        expect(roots.filter((root) => [home, other, copied, signedIn].includes(root.id)).map(({ id, name }) => ({ id, name }))).toEqual([
          { id: home, name: "Tresorit Wagner" },
          { id: other, name: "tresorit wagner (2)" },
          { id: copied, name: "Copied" },
          { id: signedIn, name: "Dropbox" },
        ]);
        expect(await (await api("GET", `/${signedIn}/oauth`, undefined, "owner", workspaceId)).json()).toMatchObject({ connected: true });
      }
      // The newest copy of a duplicated id wins and replaces the others on the next write.
      expect((await store.get(copied)).secrets.password).toBe("Copied-4");
      expect((await api("DELETE", `/${other}`, undefined, "owner", "storage-test")).status).toBe(200);
      const saved = z.array(z.object({ id: z.string(), workspaceId: z.string() })).parse(JSON.parse(await readFile(store.path, "utf8")));
      expect(saved).toEqual([{ id: home, workspaceId: "storage-test" }, { id: copied, workspaceId: "storage-test" }, { id: signedIn, workspaceId: "other-workspace" }].map((item) => expect.objectContaining(item)));
      const long = "L".repeat(100);
      await writeFile(store.path, JSON.stringify([record(home, "storage-test", long, 1), record(other, "other-workspace", long, 2)]));
      expect((await store.get(other)).name).toBe(`${"L".repeat(96)} (2)`);
    } finally {
      await oauth.disconnect(oauth.key("other-workspace", signedIn, dropbox));
      await writeFile(store.path, before);
    }
  });
  test("persists credentials with restricted permissions; merges and clears secrets", async () => {
    const input = storageInputSchema.parse({
      name: "Credentials",
      config: { kind: "s3", bucket: "test", region: "eu-central-1", accessKeyId: "test" },
      secrets: { secretAccessKey: "private", requestHeaders: "X-Api-Key: private-header-value" },
    });
    const id = await connect(input);
    const store = new StorageStore(config);
    const previous = await store.get(id);
    expect(mergeStorageSecrets({ ...input, secrets: {} }, previous).secrets.secretAccessKey).toBe("private");
    expect(mergeStorageSecrets({ ...input, secrets: { secretAccessKey: "" } }, previous).secrets.secretAccessKey).toBe(
      "",
    );
    expect(previous.secrets.requestHeaders).toBe("X-Api-Key: private-header-value");
    expect(mergeStorageSecrets({ ...input, secrets: {} }, previous).secrets.requestHeaders).toBe(
      previous.secrets.requestHeaders,
    );
    expect(mergeStorageSecrets({ ...input, secrets: { requestHeaders: "" } }, previous).secrets.requestHeaders).toBe(
      "",
    );
    const settings = await (await api("GET", "")).text();
    expect(settings).not.toContain("private-header-value");
    expect(settings).toContain('"requestHeaders"');
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect((await new StorageStore(config).get(id)).secrets.secretAccessKey).toBe("private");
    await api("DELETE", `/${id}`);
  });
  test("allows reading a WebDAV file with a weak ETag without offering unsafe edits", async () => {
    const dav = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.method === "PROPFIND")
          return new Response(
            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/note.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>4</d:getcontentlength><d:getetag>W/"weak"</d:getetag><d:getcontenttype>text/plain</d:getcontenttype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        return request.headers.has("if-match")
          ? new Response(null, { status: 412 })
          : new Response("read", { headers: { etag: 'W/"weak"' } });
      },
    });
    let id: string | undefined;
    try {
      id = await connect(
        storageInputSchema.parse({
          name: "Weak ETag server",
          config: { kind: "webdav", endpoint: `http://127.0.0.1:${dav.port}` },
        }),
      );
      const result = await api("GET", `/${id}/file?path=note.txt`);
      expect(result.status).toBe(200);
      const file = fileSchema.parse(await result.json());
      expect(Buffer.from(file.dataBase64, "base64").toString()).toBe("read");
      expect(file.writable).toBe(false);
      expect(
        (await api("PUT", `/${id}/file`, { path: "note.txt", dataBase64: "eA==", version: file.version })).status,
      ).toBe(409);
    } finally {
      if (id) await api("DELETE", `/${id}`);
      await dav.stop(true);
    }
  });
  test("rejects stale WebDAV edits even when the provider reuses a strong ETag", async () => {
    let content = "draft one";
    let writes = 0;
    const dav = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "PROPFIND")
          return new Response(
            `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/note.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${content.length}</d:getcontentlength><d:getetag>"fixed"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207 },
          );
        expect(request.headers.get("if-match")).toBe('"fixed"');
        if (request.method === "PUT") {
          content = await request.text();
          writes++;
          return new Response(null, { status: 204 });
        }
        return new Response(content, { headers: { etag: '"fixed"' } });
      },
    });
    let id: string | undefined;
    try {
      id = await connect(
        storageInputSchema.parse({
          name: "Coarse ETag fixture",
          config: { kind: "webdav", endpoint: `http://127.0.0.1:${dav.port}` },
        }),
      );
      const original = fileSchema.parse(await (await api("GET", `/${id}/file?path=note.txt`)).json());
      const body = {
        path: "note.txt",
        dataBase64: Buffer.from("draft two").toString("base64"),
        version: original.version,
      };
      expect((await api("PUT", `/${id}/file`, body)).status).toBe(200);
      expect(
        (await api("PUT", `/${id}/file`, { ...body, dataBase64: Buffer.from("old draft").toString("base64") })).status,
      ).toBe(409);
      expect(writes).toBe(1);
      expect(content).toBe("draft two");
    } finally {
      if (id) await api("DELETE", `/${id}`);
      await dav.stop(true);
    }
  });
  test("rejects local folder connections and ignores legacy records without breaking other storage", async () => {
    const input = offlineInput();
    const id = await connect(input);
    expect((await api("POST", `/${id}/rename`, { path: "file", name: "new", kind: "file" }, "viewer")).status).toBe(401);
    expect((await api("DELETE", `/${id}/file?path=file`, undefined, "viewer")).status).toBe(401);
    expect((await api("DELETE", `/${id}/folders?path=folder&recursive=true`, undefined, "viewer")).status).toBe(401);
    const local = { name: "Removed local folder", config: { kind: "local", rootPath } };
    expect(storageInputSchema.safeParse(local).success).toBe(false);
    expect((await api("POST", "", local)).status).toBe(400);
    expect((await api("POST", "/test", local)).status).toBe(400);
    expect((await api("PUT", `/${id}`, local)).status).toBe(400);
    const store = new StorageStore(config);
    const entries = z.array(z.unknown()).parse(parseToolJson(await readFile(store.path, "utf8")));
    const legacyId = "8d59f1d1-f435-4515-b0f1-06f50eeef487";
    await writeFile(
      store.path,
      JSON.stringify([
        ...entries,
        {
          ...local,
          id: legacyId,
          workspaceId: "storage-test",
          updatedAt: Date.now(),
          secrets: {},
          enabled: true,
          readOnly: false,
        },
      ]),
    );
    expect((await store.list()).map((item) => item.id)).toEqual([id]);
    expect(rootSchema.parse(await (await api("GET", "/roots")).json()).roots.map((item) => item.id)).toEqual([id]);
    expect((await api("GET", `/${legacyId}/children`)).status).toBe(404);
    expect((await api("GET", `/${legacyId}/file?path=anything.txt`)).status).toBe(404);
    await api("PUT", `/${id}`, input);
    expect(await readFile(store.path, "utf8")).not.toContain(legacyId);
    await api("DELETE", `/${id}`);
  });
  test("rejects oversized WebDAV metadata before downloading the file", async () => {
    let downloads = 0;
    const dav = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.method === "PROPFIND")
          return new Response(
            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/large.bin</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${STORAGE_MAX_FILE_BYTES + 1}</d:getcontentlength><d:getetag>"large"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        downloads++;
        return new Response(null, { status: 500 });
      },
    });
    let id: string | undefined;
    try {
      id = await connect(
        storageInputSchema.parse({
          name: "Oversized response fixture",
          config: { kind: "webdav", endpoint: `http://127.0.0.1:${dav.port}` },
        }),
      );
      expect((await api("GET", `/${id}/file?path=large.bin`)).status).toBe(413);
      expect(downloads).toBe(0);
    } finally {
      if (id) await api("DELETE", `/${id}`);
      await dav.stop(true);
    }
  });
  test("enforces read-only permissions, rejects retired viewers, and handles disabled connections and removal", async () => {
    const input = offlineInput();
    const id = await connect(input);
    expect((await api("POST", `/${id}/folders`, { path: "forbidden" }, "viewer")).status).toBe(401);
    expect((await api("GET", "/roots", undefined, "viewer")).status).toBe(401);
    await api("PUT", `/${id}`, { ...input, readOnly: true });
    expect((await api("POST", `/${id}/folders`, { path: "forbidden" })).status).toBe(403);
    expect((await api("POST", `/${id}/rename`, { path: "file", name: "new", kind: "file" })).status).toBe(403);
    expect((await api("DELETE", `/${id}/file?path=file`)).status).toBe(403);
    expect((await api("DELETE", `/${id}/folders?path=folder&recursive=true`)).status).toBe(403);
    config.readOnly = true;
    expect((await api("POST", "", input)).status).toBe(403);
    config.readOnly = false;
    await api("PUT", `/${id}`, { ...input, enabled: false });
    expect(rootSchema.parse(await (await api("GET", "/roots")).json()).roots.some((root) => root.id === id)).toBe(
      false,
    );
    expect((await api("POST", `/${id}/filename-search`, { query: "file" })).status).toBe(409);
    expect((await api("GET", `/${id}/children`)).status).toBe(409);
    expect((await api("POST", `/${id}/rename`, { path: "file", name: "new", kind: "folder" })).status).toBe(409);
    expect((await api("DELETE", `/${id}/file?path=file`)).status).toBe(409);
    expect((await api("DELETE", `/${id}/folders?path=folder&recursive=true`)).status).toBe(409);
    await api("DELETE", `/${id}`);
    expect((await api("GET", `/${id}/children`)).status).toBe(404);
  });
  test("local copies honor manual workspace approval, including read-only connections", async () => {
    const id = await connect({ ...offlineInput(), readOnly: true });
    await writeFile(join(temporary, "approval-source.txt"), "kept locally");
    config.approval.mode = "manual";
    try {
      const pending = api("POST", `/${id}/local-copy`, {
        localPath: "approval-source.txt",
        targetPath: "approval-destination.txt",
      });
      const headers = { "x-legalwork-host-token": config.hostToken, "content-type": "application/json" };
      let approvalId: string | undefined;
      for (let attempt = 0; attempt < 30 && !approvalId; attempt++) {
        const result = z
          .object({ items: z.array(z.object({ id: z.string() })) })
          .parse(await (await fetch(`${base}/approvals`, { headers })).json());
        approvalId = result.items[0]?.id;
        if (!approvalId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(approvalId).toBeDefined();
      await fetch(`${base}/approvals/${approvalId}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reply: "deny" }),
      });
      expect((await pending).status).toBe(403);
      await expect(readFile(join(temporary, "approval-destination.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      config.approval.mode = "auto";
      expect(
        (
          await api("POST", `/${id}/local-copy`, {
            localPath: "approval-source.txt",
            targetPath: "approval-destination.txt",
          })
        ).status,
      ).toBe(201);
      expect(await readFile(join(temporary, "approval-destination.txt"), "utf8")).toBe("kept locally");
    } finally {
      config.approval.mode = "auto";
      await api("DELETE", `/${id}`);
    }
  });
  test("rejects traversal, malformed credentials and oversized uploads before provider access", async () => {
    const id = await connect(offlineInput());
    for (const path of ["../outside", "/absolute", "a/../b", "a\\b", "a//b", "a\nDELE x"]) {
      expect((await api("POST", `/${id}/filename-search`, { query: "file", path })).status).toBe(400);
      expect(() => storagePath(path)).toThrow();
      expect((await api("GET", `/${id}/children?${new URLSearchParams({ path })}`)).status).toBe(400);
    }
    expect((await api("POST", `/${id}/file`, { path: "broken.txt", dataBase64: "%%%" })).status).toBe(400);
    expect((await api("PUT", `/${id}/file`, { path: "broken.txt", dataBase64: "eA==" })).status).toBe(400);
    const rejected = await api("POST", "", {
      name: "Bad",
      config: { kind: "webdav", endpoint: "http://user:secret@localhost" },
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain("user:secret");
    expect(providerError(new Error("https://secret-token@server")).message).not.toContain("secret-token");
    expect(
      (
        await api("POST", `/${id}/file`, {
          path: "large-upload.bin",
          dataBase64: Buffer.alloc(STORAGE_MAX_FILE_BYTES + 1).toString("base64"),
        })
      ).status,
    ).toBe(413);
    await api("DELETE", `/${id}`);
  });
});

async function roundTrip(input: StorageInput) {
  const id = await connect(input);
  const folder = `test-${input.config.kind}-${Date.now()}`;
  const checked = await api("POST", `/test?connectionId=${id}`, { ...input, secrets: {} });
  expect(await checked.text()).toContain('"ok":true');
  expect((await api("POST", `/${id}/folders`, { path: folder })).status).toBe(201);
  const path = `${folder}/Müller #1${input.config.kind === "smb" ? "" : "?"}.txt`;
  const initial = Buffer.from("Initial contract text");
  const uploaded = await api("POST", `/${id}/file`, {
    path,
    dataBase64: initial.toString("base64"),
    contentType: "text/plain",
  });
  expect(await uploaded.text()).toContain('"ok":true');
  expect((await api("POST", `/${id}/file`, { path, dataBase64: "eA==" })).status).toBe(409);
  const first = fileSchema.parse(await (await api("GET", `/${id}/file?${new URLSearchParams({ path })}`)).json());
  expect(Buffer.from(first.dataBase64, "base64").toString()).toBe(initial.toString());
  expect(first.writable).toBe(true);
  const updated = await api("PUT", `/${id}/file`, {
    path,
    dataBase64: Buffer.from("Updated by a partner").toString("base64"),
    version: first.version,
  });
  expect(await updated.text()).toContain('"ok":true');
  const conflict = await api("PUT", `/${id}/file`, { path, dataBase64: "eA==", version: first.version });
  expect(conflict.status).toBe(409);
  const read = fileSchema.parse(await (await api("GET", `/${id}/file?${new URLSearchParams({ path })}`)).json());
  expect(Buffer.from(read.dataBase64, "base64").toString()).toBe("Updated by a partner");
  const saves = await Promise.all(
    ["First writer", "Second writer"].map((text) =>
      api("PUT", `/${id}/file`, { path, version: read.version, dataBase64: Buffer.from(text).toString("base64") }),
    ),
  );
  expect(saves.map((result) => result.status).sort()).toEqual([200, 409]);
  const listing = await withStorage(input, async (adapter) => {
    await adapter.mkdir(`${folder}/nested`);
    await adapter.write(`${folder}/nested/hidden.txt`, Buffer.from("hidden"), "text/plain", { createOnly: true });
    // A folder-only page exercises continuation tokens even with zero files.
    for (let index = 0; index < 105; index++) {
      const path = `${folder}/page-${String(index).padStart(3, "0")}`;
      // fake-gcs-server paginates files but returns all common prefixes together.
      if (input.config.kind === "gcs")
        await adapter.write(path, Buffer.from("page"), "text/plain", { createOnly: true });
      else await adapter.mkdir(path);
    }
    let cursor: string | undefined;
    const pages: StoragePage[] = [];
    do {
      const page: StoragePage = await adapter.list(folder, cursor);
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor);
    return { pages, nested: await adapter.list(`${folder}/nested`) };
  });
  for (const page of listing.pages) {
    expect(page.entries.every((item) => !item.path.endsWith("hidden.txt"))).toBe(true);
    expect(page.entries.length).toBeLessThanOrEqual(100);
  }
  expect(
    new Set(listing.pages.flatMap((page) => page.entries.map((item) => item.path))).size,
    JSON.stringify({
      folder,
      pages: listing.pages.map((page) => ({
        length: page.entries.length,
        nextCursor: page.nextCursor,
        names: page.entries.map((item) => item.name),
      })),
    }),
  ).toBe(107);
  expect(listing.nested.entries.map((item) => item.name)).toEqual(["hidden.txt"]);
  // Filename lookup must reach unopened descendants, even on prefix-only S3.
  const filenameResults = await api("POST", `/${id}/filename-search`, { query: "IDDEN", path: folder }, "collaborator");
  expect(filenameResults.status).toBe(200);
  const filenamePage = await filenameResults.json();
  expect(filenamePage.entries.map((item: { path: string }) => item.path)).toEqual([`${folder}/nested/hidden.txt`]);
  let filenameCursor = filenamePage.nextCursor;
  let checkedFiles = filenamePage.scanned;
  while (filenameCursor) {
    const next = await api(
      "POST",
      `/${id}/filename-search`,
      { query: "IDDEN", path: folder, cursor: filenameCursor },
      "collaborator",
    );
    expect(next.status).toBe(200);
    const page = await next.json();
    expect(page.entries).toEqual([]);
    checkedFiles += page.scanned;
    filenameCursor = page.nextCursor;
  }
  expect(checkedFiles).toBe(input.config.kind === "gcs" ? 107 : 2);
  const { tool: filenameTools } = await LegalWorkStorageTools();
  const filenameToolResults = parseToolJson(
    await filenameTools.storage_search_filenames.execute(
      { connection_ids: [id, "missing-connection"], query: "IDDEN", path: folder },
      { directory: temporary },
    ),
  );
  expect(filenameToolResults.results[0].page.entries).toEqual(filenamePage.entries);
  expect(filenameToolResults.results[1].ok).toBe(false);
  const capabilities = await (await api("GET", `/${id}/capabilities`)).json();
  expect(capabilities.write).toBe(true);
  if (["s3", "azure", "gcs"].includes(input.config.kind)) {
    expect(capabilities.search.modes).toContain("path_prefix");
    const searchQuery = new URLSearchParams({ mode: "path_prefix", path: folder, query: "nested/" });
    const found = await (await api("GET", `/${id}/search?${searchQuery}`)).json();
    expect(found.entries.map((item: { path: string }) => item.path)).toEqual([`${folder}/nested/hidden.txt`]);
    expect(
      (await api("GET", `/${id}/search?${new URLSearchParams({ mode: "path_prefix", query: "../escape" })}`)).status,
    ).toBe(400);
    let cursor: string | undefined;
    const paths: string[] = [];
    do {
      const page = await (
        await api(
          "GET",
          `/${id}/search?${new URLSearchParams({ mode: "path_prefix", query: `${folder}/`, ...(cursor ? { cursor } : {}) })}`,
        )
      ).json();
      expect(page.entries.length).toBeLessThanOrEqual(100);
      paths.push(...page.entries.map((item: { path: string }) => item.path));
      cursor = page.nextCursor;
    } while (cursor);
    expect(paths).toContain(`${folder}/nested/hidden.txt`);
    if (input.config.kind === "gcs") {
      const names = await (
        await api("GET", `/${id}/search?${new URLSearchParams({ mode: "name", path: folder, query: "hidden" })}`)
      ).json();
      expect(names.entries.map((item: { path: string }) => item.path)).toEqual([`${folder}/nested/hidden.txt`]);
      const literal = await (
        await api("GET", `/${id}/search?${new URLSearchParams({ mode: "name", path: folder, query: "#1?" })}`)
      ).json();
      expect(literal.entries.map((item: { path: string }) => item.path)).toEqual([path]);
      const noMatch = await (
        await api("GET", `/${id}/search?${new URLSearchParams({ mode: "name", path: folder, query: "no-such-file" })}`)
      ).json();
      expect(noMatch.entries).toEqual([]);
    }
  } else if (input.config.kind === "smb") {
    expect(capabilities.search).toMatchObject({ modes: ["name"], scope: "folder", pagination: true });
    const { tool } = await LegalWorkStorageTools();
    const search = async (query: string, cursor?: string) =>
      parseToolJson(
        await tool.storage_search.execute(
          {
            connection_ids: [id],
            mode: "name",
            path: folder,
            query,
            ...(cursor ? { cursors: { [id]: cursor } } : {}),
          },
          { directory: temporary },
        ),
      ).results[0];
    const first = await search("page-");
    expect(first.page.scope).toBe("folder");
    expect(first.page.path).toBe(folder);
    expect(first.page.entries).toHaveLength(100);
    const rest = await search("page-", first.page.nextCursor);
    expect(rest.page.entries).toHaveLength(5);
    expect((await search("hidden")).page.entries).toEqual([]);
    expect((await search("MÜLLER")).page.entries.map((item: { path: string }) => item.path)).toEqual([path]);
    expect((await search("does-not-exist")).page.entries).toEqual([]);
    expect((await search("*")).code).toBe("invalid_storage_search");
    expect((await api("GET", `/${id}/search?mode=content&query=contract`)).status).toBe(400);
  } else {
    expect(capabilities.search.modes).toEqual([]);
    expect((await api("GET", `/${id}/search?mode=content&query=contract`)).status).toBe(400);
  }
  // Real transfers exceed the old inline limit and preserve working copies on conflict.
  const large = Buffer.alloc(51 * 1024 * 1024, 0x5a);
  const largePath = `${folder}/large.bin`;
  const upload = await fetch(
    `${base}/workspace/storage-test/storage/${id}/content?${new URLSearchParams({ path: largePath })}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/octet-stream" },
      body: large,
    },
  );
  expect(await upload.text()).toContain('"ok":true');
  const copy = await (await api("POST", `/${id}/checkout`, { path: largePath })).json();
  expect(copy.size).toBe(large.length);
  expect(await readFile(join(temporary, copy.localPath))).toEqual(large);
  await writeFile(join(temporary, copy.localPath), "local edit");
  const localName = `${folder}-local.bin`;
  expect((await api("POST", `/${id}/local-copy`, { localPath: copy.localPath, targetPath: localName })).status).toBe(
    201,
  );
  expect(await readFile(join(temporary, localName), "utf8")).toBe("local edit");
  expect((await api("POST", `/${id}/local-copy`, { localPath: copy.localPath, targetPath: localName })).status).toBe(
    409,
  );
  expect((await withStorage(input, (adapter) => adapter.download(largePath))).size).toBe(large.length);
  const publish = { path: largePath, localPath: copy.localPath, version: copy.version, mode: "replace" };
  expect((await api("POST", `/${id}/from-workspace`, publish)).status).toBe(200);
  expect((await api("POST", `/${id}/from-workspace`, publish)).status).toBe(409);
  expect(await readFile(join(temporary, copy.localPath), "utf8")).toBe("local edit");
  expect((await api("POST", `/${id}/from-workspace`, { ...publish, localPath: process.execPath })).status).toBe(403);
  expect(
    (await api("POST", `/${id}/local-copy`, { localPath: copy.localPath, targetPath: "../escape.bin" })).status,
  ).toBe(400);
  expect(
    (await api("POST", `/${id}/local-copy`, { localPath: copy.localPath, targetPath: "viewer.bin" }, "viewer")).status,
  ).toBe(401);
  await agentRoundTrip(id, folder);
  await mutationRoundTrip(id, folder);
  await api("DELETE", `/${id}`);
}

async function mutationRoundTrip(id: string, folder: string) {
  const { tool } = await LegalWorkStorageTools();
  const context = { directory: temporary };
  const rename = (path: string, name: string, kind: "file" | "folder") => tool.storage_rename.execute({ connection_id: id, path, name, kind }, context).then(parseToolJson);
  const source = `${folder}/rename-source`;
  const destination = `${folder}/renamed-ä`;
  for (const path of [source, `${source}/nested`, `${source}/empty`]) expect((await api("POST", `/${id}/folders`, { path })).status).toBe(201);
  expect((await api("POST", `/${id}/file`, { path: `${source}/nested/old.txt`, dataBase64: Buffer.from("keep these bytes").toString("base64") })).status).toBe(201);
  const renamed = await rename(`${source}/nested/old.txt`, "new ü.txt", "file");
  expect(renamed.result).toEqual({ ok: true, path: `${source}/nested/new ü.txt`, kind: "file" });
  expect((await api("GET", `/${id}/file?${new URLSearchParams({ path: `${source}/nested/old.txt` })}`)).status).toBe(404);
  expect((await rename(source, "renamed-ä", "folder")).result).toMatchObject({ ok: true, path: destination });
  const path = `${destination}/nested/new ü.txt`;
  const read = await api("GET", `/${id}/file?${new URLSearchParams({ path })}`);
  expect(Buffer.from((await read.json()).dataBase64, "base64").toString()).toBe("keep these bytes");
  const listing = await (await api("GET", `/${id}/children?${new URLSearchParams({ path: destination })}`)).json();
  expect(listing.entries.map((item: { name: string }) => item.name).sort()).toEqual(["empty", "nested"]);
  expect((await api("POST", `/${id}/file`, { path: `${destination}/nested/taken.txt`, dataBase64: "dGFrZW4=" })).status).toBe(201);
  expect((await rename(path, "taken.txt", "file")).code).toBe("storage_conflict");
  expect((await rename(`${destination}/nested`, "empty", "folder")).code).toBe("storage_conflict");
  expect((await rename(path, "../escape", "file")).ok).toBe(false);
  expect((await api("DELETE", `/${id}/file?${new URLSearchParams({ path: destination })}`)).status).toBe(400);
  const copy = await (await api("POST", `/${id}/checkout`, { path })).json();
  expect((await api("DELETE", `/${id}/file?${new URLSearchParams({ path })}`)).status).toBe(200);
  expect((await api("GET", `/${id}/file?${new URLSearchParams({ path })}`)).status).toBe(404);
  expect(await readFile(join(temporary, copy.localPath), "utf8")).toBe("keep these bytes");
  const surviving = await (await api("GET", `/${id}/file?${new URLSearchParams({ path: `${destination}/nested/taken.txt` })}`)).json();
  expect(Buffer.from(surviving.dataBase64, "base64").toString()).toBe("taken");
  expect((await api("DELETE", `/${id}/folders?recursive=true`)).status).toBe(400);
  expect((await api("DELETE", `/${id}/folders?${new URLSearchParams({ path: destination })}`)).status).toBe(400);
  const deletion = `/${id}/folders?${new URLSearchParams({ path: destination, recursive: "true" })}`;
  expect((await api("DELETE", deletion, undefined, "viewer")).status).toBe(401);
  expect((await api("DELETE", deletion)).status).toBe(200);
  const remaining: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await (await api("GET", `/${id}/children?${new URLSearchParams({ path: folder, ...(cursor ? { cursor } : {}) })}`)).json();
    remaining.push(...page.entries.map((item: { path: string }) => item.path));
    cursor = page.nextCursor;
  } while (cursor);
  expect(remaining).not.toContain(destination);
  expect(remaining).toContain(`${folder}/agent.txt`);
  expect(await readFile(join(temporary, copy.localPath), "utf8")).toBe("keep these bytes");
  expect((await api("DELETE", deletion)).status).toBe(404);
}

async function agentRoundTrip(id: string, folder: string) {
  const { tool } = await LegalWorkStorageTools();
  const context = { directory: temporary };
  const source = { connection_id: id, path: `${folder}/agent.txt` };
  const roots = parseToolJson(await tool.storage_list_connections.execute({}, context)).connections;
  expect(roots).toContainEqual(expect.objectContaining({ connection_id: id }));
  const made = parseToolJson(
    await tool.storage_write_file.execute({ ...source, mode: "create", content: "Agent draft" }, context),
  );
  expect(made.result.ok).toBe(true);
  let cursor: string | undefined;
  const paths: string[] = [];
  do {
    const result = parseToolJson(
      await tool.storage_search.execute(
        {
          connection_ids: [id],
          query: folder,
          ...(cursor ? { cursors: { [id]: cursor } } : {}),
        },
        context,
      ),
    ).results[0];
    expect(result.ok).toBe(true);
    paths.push(...result.page.entries.map((item: { path: string }) => item.path));
    cursor = result.page.nextCursor;
    expect(result.page.complete).toBe(!cursor);
  } while (cursor);
  expect(paths).toContain(source.path);
  const read = parseToolJson(await tool.storage_read_file.execute({ ...source, max_chars: 5 }, context));
  expect(read.text).toBe("Agent");
  expect(read.next_offset).toBe(5);
  const rest = parseToolJson(await tool.storage_read_file.execute({ ...source, offset: read.next_offset }, context));
  expect(rest.text).toBe(" draft");
  const saved = parseToolJson(
    await tool.storage_write_file.execute(
      { ...source, mode: "replace", content: "Agent saved", version: read.version },
      context,
    ),
  );
  expect(saved.result.ok).toBe(true);
  expect(
    parseToolJson(
      await tool.storage_write_file.execute(
        { ...source, mode: "replace", content: "Stale", version: read.version },
        context,
      ),
    ).code,
  ).toBe("storage_conflict");
  expect(
    parseToolJson(
      await tool.storage_write_file.execute({ ...source, mode: "replace", content: "Missing version" }, context),
    ).code,
  ).toBe("storage_version_required");
  const downloaded = parseToolJson(await tool.storage_read_file.execute({ ...source, format: "download" }, context));
  expect(await readFile(join(temporary, downloaded.local_path), "utf8")).toBe("Agent saved");
  await writeFile(join(temporary, downloaded.local_path), "Edited local document");
  expect(
    parseToolJson(
      await tool.storage_write_file.execute(
        { ...source, mode: "replace", local_path: downloaded.local_path, version: downloaded.version },
        context,
      ),
    ).result.ok,
  ).toBe(true);
  expect(parseToolJson(await tool.storage_read_file.execute(source, context)).text).toBe("Edited local document");
  expect(
    parseToolJson(await tool.storage_create_folder.execute({ connection_id: id, path: `${folder}/agent-folder` }, context))
      .result.ok,
  ).toBe(true);
  expect(
    parseToolJson(await tool.storage_list_folder.execute({ connection_id: id, path: `${folder}/agent-folder` }, context))
      .page.entries,
  ).toEqual([]);
  const outside = parseToolJson(
    await tool.storage_write_file.execute({ ...source, mode: "create", local_path: process.execPath }, context),
  );
  expect(outside.code).toBe("storage_local_path_outside_workspace");
  const connection = await new StorageStore(config).get(id);
  await api("PUT", `/${id}`, { ...connection, readOnly: true });
  expect(
    parseToolJson(await tool.storage_get_capabilities.execute({ connection_id: id }, context)).capabilities.write,
  ).toBe(false);
  expect(
    parseToolJson(await tool.storage_write_file.execute({ ...source, mode: "create", content: "Read only" }, context))
      .code,
  ).toBe("storage_read_only");
  await api("PUT", `/${id}`, { ...connection, readOnly: false });
  process.env.LEGALWORK_SERVER_TOKEN = viewerToken;
  expect(
    parseToolJson(await tool.storage_get_capabilities.execute({ connection_id: id }, context)).capabilities.write,
  ).toBe(false);
  expect(
    parseToolJson(await tool.storage_write_file.execute({ ...source, mode: "create", content: "Viewer" }, context)).ok,
  ).toBe(false);
  process.env.LEGALWORK_SERVER_TOKEN = config.token;
}

describe.skipIf(process.env.LEGALWORK_STORAGE_INTEGRATION !== "1")("real storage reference services", () => {
  const fixtures = process.env.LEGALWORK_STORAGE_FIXTURES ?? "/tmp/legalwork-storage-fixtures";
  const bucket = `legalwork-${Date.now()}`;
  const accountKey = Buffer.alloc(32, 7).toString("base64");
  beforeAll(async () => {
    const s3 = new S3Client({
      endpoint: "http://127.0.0.1:19290",
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: "legalwork", secretAccessKey: "fixture-password" },
    });
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    s3.destroy();
    const azure = new BlobServiceClient(
      "http://127.0.0.1:19000/legalwork",
      new StorageSharedKeyCredential("legalwork", accountKey),
    );
    await azure.createContainer(bucket);
    await new Storage({ apiEndpoint: "http://127.0.0.1:19444", projectId: "legalwork-test" }).createBucket(bucket);
  });
  test("SMB 3 / Samba with required encryption and agent filename search", async () => {
    const input = storageInputSchema.parse({
      name: "SMB fixture",
      config: {
        kind: "smb",
        host: "127.0.0.1",
        port: 19345,
        share: "documents",
        prefix: "Integration",
        username: "legalwork",
        encryption: "required",
      },
      secrets: { password: "fixture-password" },
    });
    await roundTrip(input);
    await expect(
      withStorage({ ...input, secrets: { password: "incorrect" } }, (adapter) => adapter.list("")),
    ).rejects.toMatchObject({ status: 403 });
    await expect(withStorage(input, (adapter) => adapter.list("../outside"))).rejects.toMatchObject({ status: 400 });
  }, 180_000);
  test(
    "S3 / MinIO",
    () =>
      roundTrip(
        storageInputSchema.parse({
          name: "S3 fixture",
          config: {
            kind: "s3",
            endpoint: "http://127.0.0.1:19290",
            bucket,
            region: "us-east-1",
            forcePathStyle: true,
            prefix: "lawfirm",
            accessKeyId: "legalwork",
          },
          secrets: { secretAccessKey: "fixture-password" },
        }),
      ),
    120_000,
  );
  test(
    "Azure / Azurite",
    () =>
      roundTrip(
        storageInputSchema.parse({
          name: "Azure fixture",
          config: {
            kind: "azure",
            endpoint: "http://127.0.0.1:19000/legalwork",
            accountName: "legalwork",
            container: bucket,
            prefix: "lawfirm",
          },
          secrets: { accountKey },
        }),
      ),
    120_000,
  );
  test(
    "Google Cloud Storage / fake-gcs-server",
    () =>
      roundTrip(
        storageInputSchema.parse({
          name: "GCS fixture",
          config: {
            kind: "gcs",
            endpoint: "http://127.0.0.1:19444",
            projectId: "legalwork-test",
            bucket,
            prefix: "lawfirm",
          },
        }),
      ),
    120_000,
  );
  test(
    "WebDAV / WsgiDAV",
    () =>
      roundTrip(
        storageInputSchema.parse({
          name: "WebDAV fixture",
          config: { kind: "webdav", endpoint: "http://127.0.0.1:19280", username: "legalwork" },
          secrets: { password: "fixture-password" },
        }),
      ),
    120_000,
  );
  test("SFTP / AsyncSSH and host key verification", async () => {
    const input = storageInputSchema.parse({
      name: "SFTP fixture",
      config: {
        kind: "sftp",
        host: "127.0.0.1",
        port: 19222,
        username: "legalwork",
        rootPath: "/",
        hostFingerprint: (await readFile(join(fixtures, "sftp-fingerprint.txt"), "utf8")).trim(),
      },
      secrets: { password: "fixture-password" },
    });
    await roundTrip(input);
    const wrong = storageInputSchema.parse({ ...input, config: { ...input.config, hostFingerprint: "0".repeat(64) } });
    await expect(withStorage(wrong, (adapter) => adapter.list(""))).rejects.toThrow();
  }, 120_000);
  test(
    "FTP / pyftpdlib",
    () =>
      roundTrip(
        storageInputSchema.parse({
          name: "FTP fixture",
          config: {
            kind: "ftp",
            host: "127.0.0.1",
            port: 19221,
            username: "legalwork",
            rootPath: "/",
            security: "none",
          },
          secrets: { password: "fixture-password" },
        }),
      ),
    120_000,
  );
  test(
    "FTPS / pyftpdlib with a trusted test CA",
    () =>
      roundTrip(
        storageInputSchema.parse({
          name: "FTPS fixture",
          config: {
            kind: "ftp",
            host: "127.0.0.1",
            port: 19243,
            username: "legalwork",
            rootPath: "/",
            security: "tls",
          },
          secrets: { password: "fixture-password" },
        }),
      ),
    120_000,
  );
});

test("remote-folder project creation, agent scope, setup completion and unlink never modify remote content", async () => {
  let missing = false;
  let mutations = 0;
  const accessed: string[] = [];
  const dav = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    accessed.push(`${request.method} ${path}`);
    if (request.method === "PROPFIND") {
      const items = path === "/" ? (missing ? [] : [{ path: "/Matter/", folder: true }]) : [{ path: "/Matter/contract.txt", folder: false }];
      return new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${items.map((item) => `<d:response><d:href>${item.path}</d:href><d:propstat><d:prop><d:resourcetype>${item.folder ? "<d:collection/>" : ""}</d:resourcetype><d:getcontentlength>8</d:getcontentlength><d:getetag>"one"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join("")}</d:multistatus>`, { status: 207, headers: { "content-type": "application/xml" } });
    }
    if (["PUT", "POST", "DELETE", "MKCOL", "MOVE", "COPY", "PROPPATCH"].includes(request.method)) mutations++;
    return new Response("contract", { headers: { etag: '"one"' } });
  } });
  const call = (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const previousProjectsDirectory = config.projectsDirectory;
  config.projectsDirectory = join(temporary, "created-projects");
  try {
    const id = await connect(storageInputSchema.parse({ name: "Linked source", config: { kind: "webdav", endpoint: dav.url.origin }, secrets: { password: "connection-secret" } }));
    const sources = await call("GET", "/storage/project-sources");
    expect(await sources.text()).toContain(id);
    const created = await call("POST", "/workspaces/local", { name: "Matter", folderMode: "default", fromRemoteFolder: true, remoteFolders: [{ sourceWorkspaceId: "storage-test", connectionId: id, path: "Matter" }] });
    expect(created.status).toBe(201);
    const result = z.object({ activeId: z.string() }).parse(await created.json());
    const workspaceId = result.activeId;
    const projectPath = `/workspace/${workspaceId}/project`;
    const state = z.object({ revision: z.number(), initialization: z.string(), folders: z.array(z.object({ connectionId: z.string(), status: z.string(), location: z.object({ id: z.string() }) })) }).parse(await (await call("GET", `${projectPath}/remote-folders`)).json());
    expect(state.initialization).toBe("pending");
    expect(state.folders[0]?.status).toBe("available");
    const alias = state.folders[0]!.connectionId;
    expect((await api("GET", `/${encodeURIComponent(alias)}/children`, undefined, "owner", workspaceId)).status).toBe(200);
    const file = fileSchema.parse(await (await api("GET", `/${encodeURIComponent(alias)}/file?path=contract.txt`, undefined, "owner", workspaceId)).json());
    expect(Buffer.from(file.dataBase64, "base64").toString()).toBe("contract");
    expect(file.writable).toBe(false);
    expect(accessed).toContain("GET /Matter/contract.txt");
    expect((await api("GET", `/${encodeURIComponent(alias)}/file?path=../private.txt`, undefined, "owner", workspaceId)).status).toBe(400);
    expect((await api("DELETE", `/${encodeURIComponent(alias)}/folders?path=child&recursive=true`, undefined, "owner", workspaceId)).status).toBe(403);
    const saved = await call("PATCH", `${projectPath}/setup`, { revision: state.revision, name: "Reviewed matter" });
    expect(saved.status).toBe(200);
    expect(config.workspaces.find((value) => value.id === workspaceId)?.name).toBe("Reviewed matter");
    const context = await (await call("GET", `${projectPath}/setup`)).text();
    expect(context).toContain('"ready"');
    expect(context).not.toContain('"context"');
    expect(context).not.toContain("connection-secret");
    expect(context).not.toContain("sourceWorkspaceId");
    expect((await call("PATCH", `${projectPath}/setup`, { revision: state.revision })).status).toBe(409);
    missing = true;
    expect(await (await call("GET", `${projectPath}/remote-folders`)).text()).toContain('"status":"missing"');
    await api("DELETE", `/${id}`);
    expect(await (await call("GET", `${projectPath}/remote-folders`)).text()).toContain('"status":"disconnected"');
    const details = z.object({ revision: z.number() }).parse(await (await call("GET", projectPath)).json());
    // A colleague's removal hides the link on their computer only; it stays in the project for everyone else.
    const sync = await projectSyncStore(config);
    sync.saveLink({ workspaceId, projectId: crypto.randomUUID(), orgId: "org_storage_test", origin: "remote", role: "member", ownerUserId: "user_owner",
      settings: { access: "org", memberIds: [], scope: { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true } },
      confirmed: true, remoteUpdatedAt: null, filesReconciledAt: null, state: "active", allowDeletions: false, lastSyncAt: null, lastError: null, report: null });
    expect((await call("DELETE", `${projectPath}/remote-folders/${state.folders[0]!.location.id}`, { revision: details.revision })).status).toBe(200);
    const hidden = z.object({ folders: z.array(z.unknown()), removed: z.array(z.object({ id: z.string() })) }).parse(await (await call("GET", `${projectPath}/remote-folders`)).json());
    expect(hidden.folders).toEqual([]);
    expect(hidden.removed.map((folder) => folder.id)).toEqual([state.folders[0]!.location.id]);
    expect(z.object({ remote: z.object({ folders: z.array(z.unknown()) }) }).parse(await (await call("GET", `${projectPath}/setup`)).json()).remote.folders).toEqual([]);
    expect(z.object({ remote: z.object({ folders: z.array(z.unknown()) }) }).parse(await (await call("GET", projectPath)).json()).remote.folders).toHaveLength(1);
    expect((await api("GET", `/${encodeURIComponent(alias)}/children`, undefined, "owner", workspaceId)).status).toBe(404);
    // Connect shows it on this computer again.
    expect((await call("POST", `${projectPath}/remote-folders/${state.folders[0]!.location.id}/connect`, {})).status).toBe(200);
    const shown = z.object({ folders: z.array(z.unknown()), removed: z.array(z.unknown()) }).parse(await (await call("GET", `${projectPath}/remote-folders`)).json());
    expect([shown.folders.length, shown.removed.length]).toEqual([1, 0]);
    // Its owner takes it off the project for everyone.
    sync.removeLink(workspaceId);
    expect((await call("DELETE", `${projectPath}/remote-folders/${state.folders[0]!.location.id}`, { revision: z.object({ revision: z.number() }).parse(await (await call("GET", projectPath)).json()).revision })).status).toBe(200);
    expect(z.object({ remote: z.object({ folders: z.array(z.unknown()) }) }).parse(await (await call("GET", projectPath)).json()).remote.folders).toEqual([]);
    expect((await api("GET", `/${encodeURIComponent(alias)}/children`, undefined, "owner", workspaceId)).status).toBe(404);
    expect((await call("DELETE", `/workspaces/${workspaceId}`)).status).toBe(200);
    expect(mutations).toBe(0);
  } finally { config.projectsDirectory = previousProjectsDirectory; await dav.stop(true); }
}, 30_000);

function parseToolJson(value: string | { output: string }) {
  return JSON.parse(typeof value === "string" ? value : value.output);
}
