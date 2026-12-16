import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ServerConfig } from "../types.js";
import { startServer } from "../server.js";
import { writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { bootstrapRuntimeOpencodeConfig } from "../runtime-opencode-config-store.js";
import { prepareConnectorStorage } from "../connectors/store.js";
import { writeConnectorConnections } from "../connectors/store.js";
import { saveConnectorWriteSetting } from "../connectors/settings.js";
import { savedConnectorStatus } from "../connectors/broker.js";
import { StorageStore } from "./store.js";
import { storageInputSchema } from "./schema.js";
import { storageTransferEventSchema } from "@legalwork/types/file-storage";
import { connectorRuntimeCapability } from "../connectors/capability.js";
import { ConnectorStorageAccounts } from "./connector-accounts.js";
import { updateProjectRemote, readProjectDetails, updateProjectFolders } from "../project-store.js";
import { projectFolderStatuses } from "../project-connections.js";
import { connectionFingerprint, ProjectFolderBindings } from "./project-folders.js";
import { TeamStorage } from "./team.js";
import { withStorage } from "./service.js";
import type { StoredStorage } from "./store.js";
import { nativeSegment } from "./native-drive.js";

const nativeFetch = globalThis.fetch;
const keys = ["EIGENWELT_PLATFORM_URL", "LEGALWORK_TOKEN_STORE", "LEGALWORK_RUNTIME_DB", "LEGALWORK_ENV_STORE", "LEGALWORK_STORAGE_STORE", "LEGALWORK_DATA_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"];
const prior = new Map(keys.map((key) => [key, process.env[key]]));
const owner = JSON.stringify(["https://storage-broker.test", "firm", "alice"]);
let root: string, config: ServerConfig, base: string;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let calls: string[];
const googleRoot = { id: "root", name: "Drive", mimeType: "application/vnd.google-apps.folder", parents: [], version: "1" };
const account = { id: "cloud-account", nangoConnectionId: "fixture-capability", createdAt: "2026-10-01T00:00:00Z", needsReconnect: false };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "storage-account-tests-"));
  for (const key of keys) process.env[key] = key === "EIGENWELT_PLATFORM_URL" ? "https://storage-broker.test" : join(root, key);
  const workspace = join(root, "project"); await mkdir(workspace);
  config = { host: "127.0.0.1", port: 0, token: "fixture-owner", hostToken: "fixture-host", configPath: join(root, "server.json"), approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
    workspaces: [{ id: "project", name: "Project", path: workspace, workspaceType: "local", preset: "default" }], authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
  await bootstrapRuntimeOpencodeConfig(config);
  await prepareConnectorStorage(config);
  await writeEigenweltConnection(config, { platformToken: "fixture-platform-token", platformURL: "https://storage-broker.test", account: { userId: "alice", userName: "Alice", userEmail: "alice@example.test", orgId: "firm", orgName: "Firm" } });
  await writeConnectorConnections(config, owner, "google-drive", [account]); calls = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
    calls.push(url.pathname);
    if (url.pathname.endsWith("/connection/status")) return Response.json({ connection: { id: account.nangoConnectionId, createdAt: account.createdAt, needsReconnect: false } });
    if (url.pathname.endsWith("/connection/token")) return Response.json({ accessToken: "fixture-provider-token", expiresAt: null });
    if (url.hostname === "www.googleapis.com") return url.pathname.endsWith("/drives") ? Response.json({ drives: [] }) : url.pathname.endsWith("/files") ? Response.json({ files: [] }) : Response.json(googleRoot, { headers: { etag: '"root-version"' } });
    return Response.json({}, { status: 404 });
  }, { preconnect: nativeFetch.preconnect });
});
afterEach(async () => {
  await server?.stop(); server = undefined; globalThis.fetch = nativeFetch;
  for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(root, { recursive: true, force: true });
});
async function serve() { server = await startServer(config); base = `http://127.0.0.1:${server.port}`; }
function scopedToken(scope: "viewer" | "collaborator") {
  return scope === "viewer" ? "owt_retired_viewer" : config.token;
}
async function api(path: string, token?: string, body?: unknown) {
  return nativeFetch(`${base}/workspace/project/storage${path}`, { method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token ?? config.token}`, "Content-Type": "application/json", ...(token === undefined ? { "x-legalwork-host-token": config.hostToken } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

test("saved account status and root discovery never request Nango status or tokens", async () => {
  const status = await savedConnectorStatus(config, "google-drive"); expect(status.connectors[0].connections[0].id).toBe(account.id); expect(calls).toHaveLength(0);
  await serve(); calls.length = 0;
  for (let poll = 0; poll < 3; poll++) {
    const response = await api("/roots"); expect(response.status).toBe(200);
    const data = z.object({ roots: z.array(z.object({ id: z.string(), writable: z.boolean(), provider: z.string().optional() })) }).parse(await response.json());
    expect(data.roots).toContainEqual(expect.objectContaining({ id: `connector:google-drive:${account.id}`, writable: false, provider: "google-drive" }));
  }
  expect(calls.some((path) => path.startsWith("/api/connectors"))).toBe(false);
});

test("the sidebar streaming transfer endpoint completes a native Google copy without transferring file contents", async () => {
  await saveConnectorWriteSetting(config, "google-drive", { writeAccess: true });
  const archive = { ...googleRoot, id: "archive", name: "Archive", parents: [googleRoot.id] };
  const file = { id: "source", name: "Report.txt", mimeType: "text/plain", parents: [googleRoot.id], size: "1024", md5Checksum: "same-hash" };
  const copied = { ...file, id: "copy", parents: [archive.id] };
  let copies = 0, contentRequests = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "www.googleapis.com") return previous(input, init);
    if (url.searchParams.get("alt") === "media" || url.pathname.includes("/upload/") || url.pathname.endsWith("/export")) {
      contentRequests++; throw new Error("Unexpected file-content transfer");
    }
    if (url.pathname.endsWith("/copy") && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ name: file.name, parents: [archive.id] });
      copies++; return Response.json({ id: copied.id });
    }
    if (url.pathname.endsWith("/files")) {
      const parent = /'([^']+)' in parents/.exec(url.searchParams.get("q") ?? "")?.[1];
      return Response.json({ files: parent === archive.id ? copies ? [copied] : [] : [archive, file] });
    }
    return Response.json(url.pathname.endsWith("/archive") ? archive : url.pathname.endsWith("/source") ? file : url.pathname.endsWith("/copy") ? copied : googleRoot, { headers: { etag: '"fixture-version"' } });
  }, { preconnect: nativeFetch.preconnect });
  await serve();
  const rootPath = nativeSegment({ id: googleRoot.id, name: "My Drive" });
  const id = `connector:google-drive:${account.id}`;
  const response = await nativeFetch(`${base}/workspace/project/storage/${encodeURIComponent(id)}/transfer`, {
    method: "POST", headers: { Authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ path: `${rootPath}/${nativeSegment(file)}`, kind: "file", destinationId: id, destinationPath: `${rootPath}/${nativeSegment(archive)}`, mode: "copy" }),
  });
  expect(response.status).toBe(200);
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => storageTransferEventSchema.parse(JSON.parse(line.slice(6))));
  expect(events.some(event => event.type === "result")).toBe(true);
  expect(events.some(event => event.type === "error")).toBe(false);
  expect(events.filter(event => event.type === "progress").at(-1)).toMatchObject({ type: "progress", progress: { phase: "completed", completedFiles: 1, totalFiles: 1 } });
  expect(copies).toBe(1); expect(contentRequests).toBe(0);
});

test("whole-account sidebar file reads and checkouts use two metadata requests without resolving display ancestors", async () => {
  const file = { id: "source", name: "Report.txt", mimeType: "text/plain", parents: ["current-parent"], size: "15", version: "7" };
  const previous = globalThis.fetch;
  let metadata = 0, content = 0;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "www.googleapis.com") return previous(input, init);
    expect(url.pathname).toBe("/drive/v3/files/source");
    expect(init?.method).toBe("GET");
    if (url.searchParams.get("alt") === "media") { content++; return new Response("fixture-content"); }
    metadata++; return Response.json(file);
  }, { preconnect: nativeFetch.preconnect });
  await serve();
  const id = encodeURIComponent(`connector:google-drive:${account.id}`);
  const path = `${nativeSegment({ id: "old-parent", name: "Old folder" })}/${nativeSegment(file)}`;
  for (const checkout of [false, true]) {
    metadata = 0; content = 0;
    const response = await nativeFetch(`${base}/workspace/project/storage/${id}/${checkout ? "checkout" : `file?${new URLSearchParams({ path })}`}`, {
      method: checkout ? "POST" : "GET", headers: { Authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken, "Content-Type": "application/json" },
      ...(checkout ? { body: JSON.stringify({ path }) } : {}),
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ version: "sha256:7", ...(checkout ? { size: 15 } : { dataBase64: Buffer.from("fixture-content").toString("base64") }) });
    if (checkout) {
      const copy = z.object({ localPath: z.string() }).parse(result);
      expect(copy.localPath).toEndWith("/Report.txt");
      expect(copy.localPath).not.toContain("~lw~");
    }
    expect(metadata).toBe(2); expect(content).toBe(1);
  }
});

test("sidebar delete endpoints trash Google files and nonempty folders with real conditional tokens, surfacing conflicts without retry", async () => {
  await saveConnectorWriteSetting(config, "google-drive", { writeAccess: true });
  await serve();
  const rootPath = nativeSegment({ id: googleRoot.id, name: "My Drive" });
  const id = encodeURIComponent(`connector:google-drive:${account.id}`);
  const previous = globalThis.fetch;
  for (const kind of ["file", "folder"]) for (const changed of [false, true]) {
    const source = { ...googleRoot, id: "source", name: "Invoice", version: "7", parents: [googleRoot.id], mimeType: kind === "folder" ? googleRoot.mimeType : "application/pdf" };
    let writes = 0;
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "www.googleapis.com") return previous(input, init);
      if (init?.method && init.method !== "GET") {
        writes++;
        expect(init.method).toBe("PATCH"); expect(url.pathname).toBe("/drive/v2/files/source");
        expect(url.searchParams.get("supportsAllDrives")).toBe("true");
        expect(new Headers(init.headers).get("If-Match")).toBe('"provider-version-7"');
        expect(JSON.parse(String(init.body))).toEqual({ labels: { trashed: true } });
        return changed ? new Response(null, { status: 412 }) : Response.json({ id: source.id });
      }
      if (url.pathname.startsWith("/drive/v2/")) return Response.json({ id: source.id, version: "7", etag: '"provider-version-7"' });
      if (url.pathname.endsWith("/files")) return Response.json({ files: [{ ...source, id: "child", parents: [source.id] }] });
      return Response.json(url.pathname.endsWith("/source") ? source : googleRoot);
    }, { preconnect: nativeFetch.preconnect });
    const query = new URLSearchParams({ path: `${rootPath}/${nativeSegment(source)}`, ...(kind === "folder" ? { recursive: "true" } : {}) });
    const response = await nativeFetch(`${base}/workspace/project/storage/${id}/${kind === "file" ? "file" : "folders"}?${query}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken },
    });
    expect(response.status).toBe(changed ? 409 : 200);
    expect(writes).toBe(1);
    if (!changed) expect(await response.json()).toEqual({ ok: true });
  }
});

test("the managed agent storage routes search and read a shared-drive-only file using the existing account", async () => {
  const priorFetch = globalThis.fetch;
  const company = { ...googleRoot, id: "company-root", name: "Example company", driveId: "company-root" };
  const sharedFile = { id: "company-document", name: "Company-only contract.txt", mimeType: "text/plain", parents: [company.id], driveId: company.id, version: "1" };
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "www.googleapis.com") return priorFetch(input, init);
    if (url.pathname.endsWith("/drives")) return Response.json({ drives: [{ id: company.id, name: company.name }] });
    if (url.pathname.endsWith("/files")) return Response.json({ files: url.searchParams.get("corpora") === "drive" ? [sharedFile] : [] });
    if (url.searchParams.get("alt") === "media") return new Response("Shared company contract");
    return Response.json(url.pathname.endsWith(`/${sharedFile.id}`) ? sharedFile : url.pathname.endsWith(`/${company.id}`) ? company : googleRoot, { headers: { etag: '"fixture-version"' } });
  }, { preconnect: nativeFetch.preconnect });
  await serve();
  const id = encodeURIComponent(`connector:google-drive:${account.id}`);
  const headers = { Authorization: `Bearer ${config.token}`, "x-legalwork-connector-token": connectorRuntimeCapability(config), "Content-Type": "application/json" };
  const filenameResult = await nativeFetch(`${base}/workspace/project/storage/${id}/filename-search`, { method: "POST", headers, body: JSON.stringify({ query: "Company-only", match: "path" }) });
  expect(filenameResult.status).toBe(200);
  const page = z.object({ entries: z.array(z.object({ id: z.string(), path: z.string() })), complete: z.boolean() }).parse(await filenameResult.json());
  expect(page.entries[0]?.id).toBe(sharedFile.id); expect(page.complete).toBe(true);
  expect(page.entries[0]?.path).toContain(nativeSegment(company));
  const content = await nativeFetch(`${base}/workspace/project/storage/${id}/file?${new URLSearchParams({ path: page.entries[0]!.path })}`, { headers });
  expect(content.status).toBe(200);
  const parentPath = page.entries[0]!.path.split("/").slice(0, -1).join("/");
  const write = await nativeFetch(`${base}/workspace/project/storage/${id}/folders`, { method: "POST", headers, body: JSON.stringify({ path: `${parentPath}/New folder` }) });
  expect(write.status).toBe(403);
  const locations = await nativeFetch(`${base}/connectors/google-drive/storage-locations?${new URLSearchParams({ connectionId: account.id, kind: "drives" })}`, { headers: { Authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken } });
  expect(locations.status).toBe(200);
  expect(await locations.json()).toEqual({ drives: [{ id: company.id, name: company.name }], nextPageToken: null });
  expect((await savedConnectorStatus(config, "google-drive")).connectors[0].connections).toHaveLength(1);
});

test("write settings stay default-off and folder views reuse one saved account", async () => {
  const bridge = new ConnectorStorageAccounts(config); const first = await bridge.list("project"); expect(first[0].readOnly).toBe(true);
  await saveConnectorWriteSetting(config, "google-drive", { writeAccess: true }); expect((await bridge.list("project"))[0].readOnly).toBe(false);
  const store = new StorageStore(config); await store.save("project", storageInputSchema.parse({ name: "Subfolder", config: { kind: "oauth", provider: "google-drive", accountId: account.id, root: "folder" }, readOnly: true }));
  expect((await savedConnectorStatus(config, "google-drive")).connectors[0].connections).toHaveLength(1); expect(calls).toHaveLength(0);
});

test("personal roots and every generic read/write path remain owner-only", async () => {
  await serve();
  const id = encodeURIComponent(`connector:google-drive:${account.id}`);
  expect((await api("/roots", scopedToken("viewer"))).status).toBe(401);
  const scopes: ("collaborator")[] = ["collaborator"];
  for (const scope of scopes) {
    const token = await scopedToken(scope);
    const roots = z.object({ roots: z.array(z.object({ id: z.string() })) }).parse(await (await api("/roots", token)).json()); expect(roots.roots).toHaveLength(0);
    for (const suffix of ["/capabilities", "/children", "/search?mode=content&query=test", "/file?path=File.txt"]) expect((await api(`/${id}${suffix}`, token)).status).toBe(403);
    for (const entry of [{ suffix: "/checkout", body: { path: "File.txt" } }, { suffix: "/filename-search", body: { query: "test" } }, { suffix: "/folders", body: { path: "Folder" } }, { suffix: "/local-copy", body: { localPath: "File.txt", targetPath: "Copy.txt" } }]) expect((await api(`/${id}${entry.suffix}`, token, entry.body)).status).toBe(403);
  }
  expect(calls.some((path) => path.startsWith("/drive") || path.startsWith("/api/connectors"))).toBe(false);
});

test("a bound project link cannot bypass personal-account isolation", async () => {
  const bridge = new ConnectorStorageAccounts(config); const connection = (await bridge.list("project"))[0];
  const folder = { id: "00000000-0000-4000-8000-000000000001", connectionId: connection.id, connectionName: connection.name, connectionFingerprint: connectionFingerprint(connection), folder: { path: "", id: "root", name: "Drive", namespace: `google-drive:${account.id}:root` } };
  const workspace = config.workspaces[0]; const details = await readProjectDetails(workspace.path);
  await updateProjectRemote(workspace.path, { version: 1, folders: [folder], initialization: "ready" }, details.revision);
  await new ProjectFolderBindings(new StorageStore(config).path).save(workspace.id, folder, workspace.id);
  await serve(); const token = await scopedToken("collaborator"); calls.length = 0;
  expect((await api(`/project%3A${folder.id}/children`, token)).status).toBe(403);
  const response = await nativeFetch(`${base}/workspace/project/project/remote-folders`, { headers: { Authorization: `Bearer ${token}` } });
  const result = z.object({ folders: z.array(z.object({ status: z.string() })) }).parse(await response.json()); expect(result.folders[0].status).toBe("denied");
  expect(calls.some((path) => path.startsWith("/drive") || path.startsWith("/api/connectors"))).toBe(false);
});

test("a colleague's Google Drive folder is not connected here: another account of it, or none of it, never a sync problem", async () => {
  const workspace = config.workspaces[0];
  const remote = { id: "00000000-0000-4000-8000-000000000002", connectionId: "connector:google-drive:colleague-account", connectionName: "Google Drive", connectionFingerprint: "a".repeat(64), folder: { path: "Sales", id: "sales", name: "Sales", namespace: "google-drive:colleague-account:root" } };
  await updateProjectFolders(workspace.path, () => [{ id: remote.id, kind: "cloud", name: "Sales", shared: true, remote }]);
  await serve(); calls.length = 0;
  const [other] = (await projectFolderStatuses(config, workspace)).folders;
  expect(other).toMatchObject({ state: "no-access", notConnected: "account" });
  expect(other.error).toBeUndefined();
  // Without Google Drive here: the service to connect.
  await writeConnectorConnections(config, owner, "google-drive", []);
  const [none] = (await projectFolderStatuses(config, workspace)).folders;
  expect(none).toMatchObject({ state: "no-access", notConnected: "service" });
  expect(calls.some((path) => path.startsWith("/drive"))).toBe(false);
});

test("a switched Eigenwelt account cannot inherit a saved cloud folder view", async () => {
  const input = storageInputSchema.parse({ name: "Drive", config: { kind: "oauth", provider: "google-drive", accountId: account.id, root: "" } });
  await writeEigenweltConnection(config, { platformToken: "bob-platform", platformURL: "https://storage-broker.test", account: { userId: "bob", userName: "Bob", userEmail: "bob@example.test", orgId: "firm", orgName: "Firm" } });
  const bridge = new ConnectorStorageAccounts(config); expect(await bridge.list("project")).toHaveLength(0);
  await expect(bridge.validate(input)).rejects.toMatchObject({ code: "storage_disconnected" }); expect(calls).toHaveLength(0);
});

test("sharing a member location removes the personal handle and makes no Nango request", async () => {
  const priorFetch = globalThis.fetch;
  let published: unknown;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/storage-connections" && init?.method === "POST") {
      published = JSON.parse(String(init.body)); return Response.json({ connection: { id: "af506b2e-82eb-40cd-936a-fef613abc765" } });
    }
    return priorFetch(input, init);
  }, { preconnect: nativeFetch.preconnect });
  await serve(); calls.length = 0;
  const response = await nativeFetch(`${base}/workspace/project/storage/team`, { method: "POST", headers: { "x-legalwork-host-token": config.hostToken, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Drive", config: { kind: "oauth", provider: "google-drive", accountId: account.id, root: "", sharingMode: "member" } }) });
  expect(response.status).toBe(201);
  expect(published).toMatchObject({ config: { provider: "google-drive", sharingMode: "member" }, secrets: {} });
  expect(JSON.stringify(published)).not.toContain(account.id);
  expect(calls.some(path => path.startsWith("/api/connectors"))).toBe(false);
});

test("one account is never shared with the firm", async () => {
  let published = false;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (new URL(input instanceof Request ? input.url : String(input)).pathname === "/api/storage-connections") published = true;
    return priorFetch(input, init);
  }, { preconnect: nativeFetch.preconnect });
  await serve(); calls.length = 0;
  const response = await nativeFetch(`${base}/workspace/project/storage/team`, { method: "POST", headers: { "x-legalwork-host-token": config.hostToken, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Drive", config: { kind: "oauth", provider: "google-drive", accountId: account.id, root: "", sharingMode: "team" } }) });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: "storage_shared_account_unsupported" });
  expect(published).toBe(false);
  expect(calls.some(path => path.startsWith("/api/connectors"))).toBe(false);
});

test("the owner's managed agent can use generic storage while ordinary collaborators cannot", async () => {
  await serve(); const capability = connectorRuntimeCapability(config);
  const headers = { Authorization: `Bearer ${config.token}`, "x-legalwork-connector-token": capability };
  const roots = z.object({ roots: z.array(z.object({ id: z.string() })) }).parse(await (await nativeFetch(`${base}/workspace/project/storage/roots`, { headers })).json());
  expect(roots.roots).toHaveLength(1);
  const response = await nativeFetch(`${base}/workspace/project/storage/${encodeURIComponent(roots.roots[0].id)}/children`, { headers }); expect(response.status).toBe(200);
  expect(calls).toContain("/api/connectors/google-drive/connection/token");
  const viewer = await scopedToken("viewer");
  expect((await nativeFetch(`${base}/workspace/project/storage/${encodeURIComponent(roots.roots[0].id)}/children`, { headers: { Authorization: `Bearer ${viewer}`, "x-legalwork-connector-token": capability } })).status).toBe(401);
});

test("own OAuth storage remains available without Eigenwelt sign-in and creates no second grant", async () => {
  const { OAuthVault, oauthVaultPath } = await import("./oauth/vault.js");
  const { connectorOAuthClientInputSchema, connectorConnectionSchema } = await import("../connectors/schema.js");
  const vault = new OAuthVault(oauthVaultPath(config));
  const stateSchema = z.object({ client: connectorOAuthClientInputSchema, revision: z.string(), connections: z.array(connectorConnectionSchema.extend({ readOnly: z.boolean(), authorizedWrites: z.array(z.string()), grantKey: z.string() })) });
  const grant = "synthetic-own-oauth-grant";
  await vault.setEntry(JSON.stringify(["connector-oauth-app", "google-drive"]), stateSchema, { client: { clientId: "synthetic-client", tenantId: "" }, revision: "revision", connections: [{ id: "own-account", source: "custom", createdAt: null, needsReconnect: false, readOnly: true, authorizedWrites: [], grantKey: grant }] });
  await vault.set(grant, { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 3600_000 });
  await writeEigenweltConnection(config, { platformURL: "https://storage-broker.test", platformToken: null, refreshToken: null, account: null });
  const bridge = new ConnectorStorageAccounts(config); const roots = await bridge.list("project"); expect(roots[0].config).toMatchObject({ accountId: "own-account", provider: "google-drive" });
  await bridge.validate(roots[0]); expect(calls).toHaveLength(0);
  await serve(); const response = await api(`/${encodeURIComponent(roots[0].id)}/children`); expect(response.status).toBe(200);
  expect(calls.some((path) => path.startsWith("/api/connectors"))).toBe(false);
  expect((await savedConnectorStatus(config, "google-drive")).connectors[0].connections).toHaveLength(1);
});


function sharedCloud(mode: "team" | "member"): StoredStorage {
  return { ...storageInputSchema.parse({ name: "Firm drive", config: { kind: "oauth", provider: "google-drive", root: "", sharingMode: mode }, readOnly: false }),
    id: "team:af506b2e-82eb-40cd-936a-fef613abc765", workspaceId: "project", updatedAt: 1,
    team: { orgId: "firm", version: 1, installed: true } };
}
test("a location saved for a shared team account is used with the member's own account", async () => {
  const bound = await new ConnectorStorageAccounts(config, new TeamStorage(config)).bind(sharedCloud("team"));
  await withStorage(bound, adapter => adapter.list(""));
  expect(calls).toContain("/api/connectors/google-drive/connection/token");
  expect(calls.some(path => path.startsWith("/api/storage-connections"))).toBe(false);
});
test("member locations reuse the sole personal account and preserve default-off write control", async () => {
  const item = sharedCloud("member"), team = new TeamStorage(config);
  const bound = await new ConnectorStorageAccounts(config, team).bind(item);
  expect(bound.readOnly).toBe(true);
  await withStorage(bound, async adapter => {
    expect((await adapter.list("")).entries.map(entry => entry.name)).toContain("Shared drives");
    await expect(adapter.mkdir("Unsafe")).rejects.toMatchObject({ code: "connector_writes_disabled" });
  });
  expect(calls).toContain("/api/connectors/google-drive/connection/token");
  expect((await savedConnectorStatus(config, "google-drive")).connectors[0].connections).toHaveLength(1);
});
test("unconnected member locations stay visible without looking up Nango accounts", async () => {
  await writeConnectorConnections(config, owner, "google-drive", []);
  const item = await new ConnectorStorageAccounts(config, new TeamStorage(config)).bind(sharedCloud("member"));
  await expect(withStorage(item, adapter => adapter.list(""))).rejects.toMatchObject({ code: "storage_signin_required" });
  expect(calls).toHaveLength(0);
});


test("binding a cached team location never overwrites its admin write policy", async () => {
  const item = sharedCloud("member"), bridge = new ConnectorStorageAccounts(config, new TeamStorage(config));
  expect((await bridge.bind(item)).readOnly).toBe(true);
  expect(item.readOnly).toBe(false);
  await saveConnectorWriteSetting(config, "google-drive", { writeAccess: true });
  expect((await bridge.bind(item)).readOnly).toBe(false);
});
