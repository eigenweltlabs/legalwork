import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";
import { z } from "zod";
import { BackOfficeModelSchema } from "@legalwork/types/back-office";

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

const stops: Array<() => void | Promise<void>> = [];
const roots: string[] = [];

afterEach(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

async function createWorkspaceRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-activate-")));
  await mkdir(join(root, ".opencode"), { recursive: true });
  roots.push(root);
  return root;
}

function hostAuth(token: string) {
  return { "X-LegalWork-Host-Token": token };
}

function workspaceIdsFromConfig(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  if (!("workspaces" in value) || !Array.isArray(value.workspaces)) return [];
  return value.workspaces.flatMap((workspace) =>
    workspace && typeof workspace === "object" && !Array.isArray(workspace) && "id" in workspace && typeof workspace.id === "string"
      ? [workspace.id]
      : [],
  );
}

function workspacesFromConfig(value: unknown): Array<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  if (!("workspaces" in value) || !Array.isArray(value.workspaces)) return [];
  return value.workspaces.filter(
    (workspace): workspace is Record<string, unknown> =>
      Boolean(workspace) && typeof workspace === "object" && !Array.isArray(workspace),
  );
}

function authorizedRootsFromConfig(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  if (!("authorizedRoots" in value) || !Array.isArray(value.authorizedRoots)) return [];
  return value.authorizedRoots.filter((root): root is string => typeof root === "string");
}

async function readPersistedWorkspaceIds(configPath: string) {
  return workspaceIdsFromConfig(JSON.parse(await readFile(configPath, "utf8")));
}

async function readPersistedConfig(configPath: string): Promise<unknown> {
  return JSON.parse(await readFile(configPath, "utf8"));
}

function startMockOpencode() {
  const requests: Array<{ pathname: string; search: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ pathname: url.pathname, search: url.search });

      if (url.pathname === "/api/rpc/legalwork.managed-settings/refresh") {
        return Response.json({ refreshed: true });
      }

      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
  }) as Served;
  stops.push(() => server.stop(true));
  return { server, requests };
}

function startMockRemoteLegalwork() {
  const requests: Array<{ pathname: string; authorization: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ pathname: url.pathname, authorization: request.headers.get("authorization") });

      if (url.pathname === "/workspaces") {
        return Response.json({
          activeId: "ws_remote",
          items: [
            { id: "ws_remote", name: "Remote Project", path: "/remote/project" },
            { id: "ws_other", name: "Other", path: "/remote/other" },
          ],
        });
      }

      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
  }) as Served;
  stops.push(() => server.stop(true));
  return { server, requests };
}

async function startLegalworkServer(input: { workspaceRoot: string; opencodeBaseUrl: string }) {
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    token: "owt_test_token",
    hostToken: "owt_host_token",
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [
      {
        id: "ws_1",
        name: "Workspace",
        path: input.workspaceRoot,
        preset: "starter",
        workspaceType: "local",
        baseUrl: input.opencodeBaseUrl,
      },
    ],
    authorizedRoots: [input.workspaceRoot],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  const server = await startServer(config) as Served;
  stops.push(() => server.stop(true));
  return { server, hostToken: config.hostToken };
}

async function startLegalworkServerWithWorkspaces(input: {
  configPath: string;
  workspaces: ServerConfig["workspaces"];
  authorizedRoots: string[];
  projectsDirectory?: string;
  opencodeBaseUrl?: string;
  opencodeUsername?: string;
  opencodePassword?: string;
}) {
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    token: "owt_test_token",
    hostToken: "owt_host_token",
    configPath: input.configPath,
    projectsDirectory: input.projectsDirectory,
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: input.workspaces,
    authorizedRoots: input.authorizedRoots,
    opencodeBaseUrl: input.opencodeBaseUrl,
    opencodeUsername: input.opencodeUsername,
    opencodePassword: input.opencodePassword,
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  const server = await startServer(config) as Served;
  stops.push(() => server.stop(true));
  return { server, hostToken: config.hostToken };
}

describe("workspace activation", () => {
  test("keeps engine credentials out of client workspace and status metadata", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    const legalwork = await startLegalworkServerWithWorkspaces({
      configPath: join(workspaceRoot, "server.json"),
      workspaces: [{ id: "private-engine", name: "Private engine", path: workspaceRoot, preset: "starter", workspaceType: "local",
        baseUrl: "http://127.0.0.1:49999", directory: workspaceRoot,
        opencodeUsername: "private-native-user", opencodePassword: "private-native-password",
        opencode: { username: "nested-private-user", password: "nested-private-password" } }],
      authorizedRoots: [workspaceRoot],
    });
    const base = `http://127.0.0.1:${legalwork.server.port}`;
    for (const route of ["/workspaces", "/status", "/w/private-engine/workspaces", "/w/private-engine/status"]) {
      const response = await fetch(`${base}${route}`, { headers: { Authorization: "Bearer owt_test_token" } });
      expect(response.status).toBe(200);
      const body = await response.text();
      for (const secret of ["private-native-user", "private-native-password", "nested-private-user", "nested-private-password"])
        expect(body).not.toContain(secret);
      expect(body).not.toContain('"opencodeUsername"');
      expect(body).not.toContain('"opencodePassword"');
    }
  });

  test("activation preserves an already running engine without reloading it", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    const mock = startMockOpencode();
    const legalwork = await startLegalworkServer({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
    });

    const base = `http://127.0.0.1:${legalwork.server.port}`;
    const response = await fetch(`${base}/workspaces/ws_1/activate`, {
      method: "POST",
      headers: hostAuth(legalwork.hostToken),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.activeId).toBe("ws_1");

    expect(mock.requests).toEqual([]);

  });

  test("retries activation while the engine listener is starting", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const port = probe.port;
    await probe.stop(true);
    const legalwork = await startLegalworkServer({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${port}`,
    });
    const mockReady = new Promise<void>((resolve) => {
      setTimeout(() => {
        const engine = Bun.serve({
          hostname: "127.0.0.1",
          port,
          fetch: () => Response.json({ refreshed: true }),
        });
        stops.push(() => engine.stop(true));
        resolve();
      }, 250);
    });

    const response = await fetch(`http://127.0.0.1:${legalwork.server.port}/workspaces/ws_1/activate`, {
      method: "POST",
      headers: hostAuth(legalwork.hostToken),
    });
    await mockReady;
    expect(response.status).toBe(200);
  });

  test.each([400, 500])("explicit reload initializes a fresh location when native managed settings RPC is unavailable (HTTP %s)", async status => {
    const workspaceRoot = await createWorkspaceRoot();
    const requests: string[] = [];
    let modelReads = 0;
    const engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname);
      expect(url.searchParams.get("location[directory]")).toBe(workspaceRoot);
      if (url.pathname === "/api/model") {
        modelReads++;
        return Response.json({ location: { directory: workspaceRoot }, data: [] });
      }
      if (url.pathname === "/api/rpc/legalwork.managed-settings/refresh") {
        return modelReads === 2 ? Response.json({ refreshed: true })
          : Response.json({ _tag: "RpcError", type: "rpc.unavailable", message: "RPC is unavailable: legalwork.managed-settings" }, { status });
      }
      return new Response(null, { status: 404 });
    } });
    stops.push(() => engine.stop(true));
    const legalwork = await startLegalworkServer({ workspaceRoot, opencodeBaseUrl: engine.url.origin });
    const response = await fetch(`http://127.0.0.1:${legalwork.server.port}/workspace/ws_1/engine/reload`, {
      method: "POST", headers: hostAuth(legalwork.hostToken),
    });
    expect(response.status).toBe(200);
    expect(requests).toEqual(["/api/rpc/legalwork.managed-settings/refresh", "/api/model",
      "/api/rpc/legalwork.managed-settings/refresh", "/api/model", "/api/rpc/legalwork.managed-settings/refresh"]);
  });

  test("does not retry an admitted settings handler that reports a different engine error", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    const requests: string[] = [];
    const engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      requests.push(new URL(request.url).pathname);
      return Response.json({ _tag: "RpcError", type: "settings.invalid", message: "Invalid saved settings" }, { status: 400 });
    } });
    stops.push(() => engine.stop(true));
    const legalwork = await startLegalworkServer({ workspaceRoot, opencodeBaseUrl: engine.url.origin });
    const response = await fetch(`http://127.0.0.1:${legalwork.server.port}/workspace/ws_1/engine/reload`, {
      method: "POST", headers: hostAuth(legalwork.hostToken),
    });
    expect(response.status).toBe(400);
    expect(requests).toEqual(["/api/rpc/legalwork.managed-settings/refresh"]);
  });

  test("navigation remains available when its engine is unreachable", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const port = probe.port;
    await probe.stop(true);
    const legalwork = await startLegalworkServer({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${port}`,
    });

    const response = await fetch(`http://127.0.0.1:${legalwork.server.port}/workspaces/ws_1/activate`, {
      method: "POST",
      headers: hostAuth(legalwork.hostToken),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ activeId: "ws_1" });
  });

  test("activation does not contact or restart the engine", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    let attempts = 0;
    const engine = createServer((request) => {
      attempts += 1;
      request.socket.destroy();
    });
    await new Promise<void>((resolve) => engine.listen(0, "127.0.0.1", resolve));
    stops.push(() => new Promise<void>((resolve, reject) => {
      engine.close((error) => error ? reject(error) : resolve());
    }));
    const address = engine.address();
    if (!address || typeof address === "string") throw new Error("Missing engine port");
    const legalwork = await startLegalworkServer({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${address.port}`,
    });

    const response = await fetch(`http://127.0.0.1:${legalwork.server.port}/workspaces/ws_1/activate`, {
      method: "POST",
      headers: hostAuth(legalwork.hostToken),
    });
    expect(response.status).toBe(200);
    expect(attempts).toBe(0);
  });

  test("persists activation order only when requested", async () => {
    const firstRoot = await createWorkspaceRoot();
    const secondRoot = await createWorkspaceRoot();
    const configPath = join(firstRoot, "server.json");
    const workspaces: ServerConfig["workspaces"] = [
      {
        id: "ws_1",
        name: "One",
        path: firstRoot,
        preset: "starter",
        workspaceType: "local",
      },
      {
        id: "ws_2",
        name: "Two",
        path: secondRoot,
        preset: "starter",
        workspaceType: "local",
      },
    ];
    await writeFile(
      configPath,
      `${JSON.stringify({ workspaces, authorizedRoots: [firstRoot, secondRoot] }, null, 2)}\n`,
      "utf8",
    );
    const legalwork = await startLegalworkServerWithWorkspaces({
      configPath,
      workspaces,
      authorizedRoots: [firstRoot, secondRoot],
    });

    const base = `http://127.0.0.1:${legalwork.server.port}`;
    const persistedResponse = await fetch(`${base}/workspaces/ws_2/activate?persist=true`, {
      method: "POST",
      headers: hostAuth(legalwork.hostToken),
    });
    expect(persistedResponse.status).toBe(200);
    const persistedBody = await persistedResponse.json();
    expect(persistedBody.activeId).toBe("ws_2");
    expect(persistedBody.persisted).toBe(true);
    expect(await readPersistedWorkspaceIds(configPath)).toEqual(["ws_2", "ws_1"]);

    const volatileResponse = await fetch(`${base}/workspaces/ws_1/activate`, {
      method: "POST",
      headers: hostAuth(legalwork.hostToken),
    });
    expect(volatileResponse.status).toBe(200);
    const volatileBody = await volatileResponse.json();
    expect(volatileBody.activeId).toBe("ws_1");
    expect(volatileBody.persisted).toBe(false);
    expect(await readPersistedWorkspaceIds(configPath)).toEqual(["ws_2", "ws_1"]);

    const bodyPersistedResponse = await fetch(`${base}/workspaces/ws_1/activate`, {
      method: "POST",
      headers: { ...hostAuth(legalwork.hostToken), "Content-Type": "application/json" },
      body: JSON.stringify({ persist: true }),
    });
    expect(bodyPersistedResponse.status).toBe(200);
    const bodyPersistedBody = await bodyPersistedResponse.json();
    expect(bodyPersistedBody.activeId).toBe("ws_1");
    expect(bodyPersistedBody.persisted).toBe(true);
    expect(await readPersistedWorkspaceIds(configPath)).toEqual(["ws_1", "ws_2"]);
  });
});

describe("workspace lifecycle registry", () => {
  test("creates server config file when adding a local workspace", async () => {
    const configRoot = await createWorkspaceRoot();
    const workspaceRoot = await createWorkspaceRoot();
    const configPath = join(configRoot, "server.json");
    const legalwork = await startLegalworkServerWithWorkspaces({
      configPath,
      workspaces: [],
      authorizedRoots: [],
    });

    const base = `http://127.0.0.1:${legalwork.server.port}`;
    const response = await fetch(`${base}/workspaces/local`, {
      method: "POST",
      headers: { ...hostAuth(legalwork.hostToken), "Content-Type": "application/json" },
      body: JSON.stringify({ folderPath: workspaceRoot, name: "Persisted Local", preset: "starter" }),
    });

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.persisted).toBe(true);

    const persisted = await readPersistedConfig(configPath);
    const workspaces = workspacesFromConfig(persisted);
    expect(workspaces[0]?.path).toBe(workspaceRoot);
    expect(workspaces[0]?.name).toBe("Persisted Local");
    expect(authorizedRootsFromConfig(persisted)).toEqual([workspaceRoot]);
  });

  test("does not persist transient local OpenCode runtime fields", async () => {
    const configRoot = await createWorkspaceRoot();
    const workspaceRoot = await createWorkspaceRoot();
    const configPath = join(configRoot, "server.json");
    const legalwork = await startLegalworkServerWithWorkspaces({
      configPath,
      workspaces: [],
      authorizedRoots: [],
      opencodeBaseUrl: "http://127.0.0.1:49999",
      opencodeUsername: "runtime-user",
      opencodePassword: "runtime-pass",
    });

    const base = `http://127.0.0.1:${legalwork.server.port}`;
    const response = await fetch(`${base}/workspaces/local`, {
      method: "POST",
      headers: { ...hostAuth(legalwork.hostToken), "Content-Type": "application/json" },
      body: JSON.stringify({ folderPath: workspaceRoot, name: "Runtime Local", preset: "starter" }),
    });
    expect(response.status).toBe(201);

    const persisted = await readPersistedConfig(configPath);
    const workspace = workspacesFromConfig(persisted)[0];
    expect(workspace?.path).toBe(workspaceRoot);
    expect(workspace?.baseUrl).toBeUndefined();
    expect(workspace?.directory).toBeUndefined();
    expect(workspace?.opencodeUsername).toBeUndefined();
    expect(workspace?.opencodePassword).toBeUndefined();
  });

  test("retired remote registration returns a diagnostic without discovery or persistence", async () => {
    const workspaceRoot = await createWorkspaceRoot();
    const configPath = join(workspaceRoot, "server.json");
    const original = JSON.stringify({ workspaces: [], authorizedRoots: [] });
    await writeFile(configPath, original);
    const remote = startMockRemoteLegalwork();
    const legalwork = await startLegalworkServerWithWorkspaces({ configPath, workspaces: [], authorizedRoots: [] });
    const response = await fetch(`http://127.0.0.1:${legalwork.server.port}/workspaces/remote`, {
      method: "POST", headers: { ...hostAuth(legalwork.hostToken), "Content-Type": "application/json" },
      body: JSON.stringify({ baseUrl: `http://127.0.0.1:${remote.server.port}` }),
    });
    expect(response.status).toBe(410);
    expect((await response.json()).code).toBe("remote_workspaces_retired");
    expect(remote.requests).toEqual([]);
    expect(await readFile(configPath, "utf8")).toBe(original);
  });

});

test("selected-folder project preserves files, persists metadata and rejects stale writes", async () => {
  const root = await createWorkspaceRoot();
  const selected = join(root, "client-selected");
  await mkdir(selected);
  await writeFile(join(selected, "contract.txt"), "Original terms");
  const legalwork = await startLegalworkServerWithWorkspaces({ configPath: join(root, "server.json"), workspaces: [], authorizedRoots: [] });
  const base = `http://127.0.0.1:${legalwork.server.port}`;
  const headers = { ...hostAuth(legalwork.hostToken), Authorization: "Bearer owt_test_token", "Content-Type": "application/json" };
  const created = await fetch(`${base}/workspaces/local`, { method: "POST", headers, body: JSON.stringify({ folderPath: selected, folderMode: "selected", name: "Matter Alpha" }) });
  expect(created.status).toBe(201);
  const list = await created.json();
  const id = list.activeId;
  expect(list.workspaces[0].path).toBe(selected);
  const endpoint = `${base}/workspace/${id}/project`;
  // A record with folder connections: the folder chosen is its main folder.
  const record = await (await fetch(endpoint, { headers })).json();
  expect(record).toMatchObject({ version: 1, layout: 2, fields: [], folders: [{ kind: "local", name: "Matter Alpha", path: selected, shared: false }] });
  const payload = { revision: record.revision, fields: [{ id: "client", label: "Client", type: "text", value: "Acme" }] };
  const saved = await fetch(endpoint, { method: "PATCH", headers: { Authorization: "Bearer owt_test_token", "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  expect(saved.status).toBe(200);
  expect((await (await fetch(endpoint, { headers })).json()).fields[0].value).toBe("Acme");
  const stale = await fetch(endpoint, { method: "PATCH", headers, body: JSON.stringify(payload) });
  expect(stale.status).toBe(409);
  expect(await readFile(join(selected, "contract.txt"), "utf8")).toBe("Original terms");
  expect(await readPersistedWorkspaceIds(join(root, "server.json"))).toEqual([id]);
});


test("local folder setup discovers custom defaults, saves values and finishes setup without a remote link", async () => {
  const root = await createWorkspaceRoot();
  const selected = join(root, "existing-matter");
  await mkdir(selected);
  await writeFile(join(selected, "brief.txt"), "Budget: 3500");
  const legalwork = await startLegalworkServerWithWorkspaces({ configPath: join(root, "server.json"), workspaces: [], authorizedRoots: [] });
  const base = `http://127.0.0.1:${legalwork.server.port}`;
  const headers = { ...hostAuth(legalwork.hostToken), Authorization: "Bearer owt_test_token", "Content-Type": "application/json" };
  // A project's own detail is a field of the projects type: a new project may fill only those.
  const { model } = z.object({ model: BackOfficeModelSchema }).parse(await (await fetch(`${base}/back-office`, { headers })).json());
  model.objects.find(object => object.id === "projects")?.fields.push({ id: "budget", label: "Our budget", type: "number", multiple: false, options: [], required: false, protected: false, visibility: "normal" });
  expect((await fetch(`${base}/back-office/model`, { method: "PUT", headers, body: JSON.stringify({ revision: model.revision, model }) })).status).toBe(200);
  const created = await fetch(`${base}/workspaces/local`, { method: "POST", headers, body: JSON.stringify({
    name: "Existing matter", folderPath: selected, folderMode: "selected", initializeFromFolders: true,
    projectFields: [{ id: "budget", label: "Our budget", labelSource: "custom", type: "number", value: null }],
  }) });
  expect(created.status).toBe(201);
  const { activeId } = await created.json();
  const endpoint = `${base}/workspace/${activeId}/project`;
  const context = await (await fetch(`${endpoint}/setup`, { headers })).json();
  expect(context).not.toHaveProperty("context");
  expect((await fetch(`${endpoint}/context`, { headers })).status).toBe(404);
  expect(context).toMatchObject({ localFolder: selected, initialization: "pending", remote: { folders: [] }, fields: [{ id: "budget", label: "Our budget", value: null }] });
  const metadata = await fetch(`${endpoint}/metadata`, { method: "PATCH", headers, body: JSON.stringify({ revision: context.revision, values: { budget: 3500 } }) });
  expect(metadata.status).toBe(200);
  const updated = await metadata.json();
  expect(updated.fields[0]).toMatchObject({ id: "budget", label: "Our budget", type: "number", value: 3500 });
  const completed = await fetch(`${endpoint}/setup`, { method: "PATCH", headers, body: JSON.stringify({ revision: updated.revision, name: "Reviewed matter" }) });
  expect(completed.status).toBe(200);
  expect((await completed.json()).remote).toMatchObject({ folders: [], initialization: "ready" });
  expect(await readFile(join(selected, "brief.txt"), "utf8")).toBe("Budget: 3500");
  const noSource = await fetch(`${base}/workspaces/local`, { method: "POST", headers, body: JSON.stringify({ name: "Empty", folderMode: "default", initializeFromFolders: true }) });
  expect(noSource.status).toBe(400);
});

test("new default projects use independent ID-based engine homes and document folders", async () => {
  const root = await createWorkspaceRoot();
  const projectsDirectory = join(root, "Local app data", "LegalWork", "Projects");
  const legalwork = await startLegalworkServerWithWorkspaces({ configPath: join(root, "server.json"), workspaces: [], authorizedRoots: [], projectsDirectory });
  const base = `http://127.0.0.1:${legalwork.server.port}`;
  const headers = { ...hostAuth(legalwork.hostToken), Authorization: "Bearer owt_test_token", "Content-Type": "application/json" };
  expect(await (await fetch(`${base}/workspaces/project-defaults`, { headers })).json()).toEqual({ folderPath: projectsDirectory });
  const homes: string[] = [];
  for (let index = 0; index < 2; index++) {
    const response = await fetch(`${base}/workspaces/local`, { method: "POST", headers, body: JSON.stringify({ folderMode: "default", name: "Matter", projectFields: [{ id: "client", label: "Mandant", type: "backoffice", objectId: "clients", multiple: true, value: null }] }) });
    expect(response.status).toBe(201);
    const list = await response.json();
    const workspace = list.workspaces[0];
    const home = join(projectsDirectory, workspace.id);
    expect(workspace.path).toBe(home);
    expect(workspace.contentPath).toBe(join(home, "files"));
    expect((await stat(workspace.contentPath)).isDirectory()).toBe(true);
    homes.push(home);
    const details = await (await fetch(`${base}/workspace/${list.workspaces[0].id}/project`, { headers })).json();
    expect(details.fields).toEqual([{ id: "client", label: "Mandant", type: "backoffice", objectId: "clients", multiple: true, value: null }]);
  }
  const persisted = await readPersistedConfig(join(root, "server.json"));
  expect(new Set(homes).size).toBe(2);
  expect(workspacesFromConfig(persisted).map((workspace) => workspace.path)).toEqual([...homes].reverse());
  expect(workspacesFromConfig(persisted).map((workspace) => workspace.contentPath)).toEqual([...homes].reverse().map(home => join(home, "files")));
});


test("missing project folders are never recreated and recover with the same identity and values", async () => {
  const root = await createWorkspaceRoot();
  const selected = join(root, "Selected");
  const moved = join(root, "Disconnected");
  await mkdir(selected);
  const legalwork = await startLegalworkServerWithWorkspaces({ configPath: join(root, "server.json"), workspaces: [], authorizedRoots: [] });
  const base = `http://127.0.0.1:${legalwork.server.port}`;
  const headers = { ...hostAuth(legalwork.hostToken), Authorization: "Bearer owt_test_token", "Content-Type": "application/json" };
  const created = await fetch(`${base}/workspaces/local`, { method: "POST", headers, body: JSON.stringify({ folderPath: selected, name: "Matter", projectFields: [{ id: "client", label: "Client", type: "backoffice", objectId: "clients", multiple: true, value: null }] }) });
  const { activeId } = await created.json();
  const endpoint = `${base}/workspace/${activeId}/project`;
  await rename(selected, moved);
  const activation = await fetch(`${base}/workspaces/${activeId}/activate`, { method: "POST", headers });
  expect(activation.status).toBe(404);
  expect((await activation.json()).code).toBe("project_folder_unavailable");
  const unavailable = await fetch(endpoint, { headers });
  expect(unavailable.status).toBe(404);
  expect((await unavailable.json()).code).toBe("project_folder_unavailable");
  expect(await stat(selected).catch(() => null)).toBeNull();
  await rename(moved, selected);
  const restored = await fetch(endpoint, { headers });
  expect(restored.status).toBe(200);
  expect((await restored.json()).fields[0].id).toBe("client");
  expect(await readPersistedWorkspaceIds(join(root, "server.json"))).toEqual([activeId]);
});
