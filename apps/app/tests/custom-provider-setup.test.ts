import { afterEach, expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import type { ProviderListItem } from "../src/app/types";
import { createProviderAuthStore, type CustomProviderInstallInput } from "../src/react-app/domains/connections/provider-auth/store";
import { getReactQueryClient } from "../src/react-app/infra/query-client";

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach(stop => stop());
  getReactQueryClient().clear();
});

function fixture() {
  const working = "lmstudio-2";
  const name = "LM Studio";
  const key = "synthetic-token";
  const events: string[] = [];
  const definitions = new Map<string, { name: string }>([[working, { name: "LM Studio 2" }]]);
  const keys = new Map<string, string>([[working, key]]);
  const integrations = new Set<string>();
  let registrationPending = false;
  let reloaded = false;
  let catalogReads = 0;
  const registered = () => !registrationPending || (reloaded && catalogReads >= 2);
  const modelRequests: (string | null)[] = [];
  let failCatalog = false;
  let failRefresh = false;
  let modelStatus = 200;
  const modelServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname !== "/v1/models") return new Response(null, { status: 404 });
    const authorization = request.headers.get("authorization");
    modelRequests.push(authorization);
    if (authorization !== `Bearer ${key}`) return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });
    return Response.json({ data: [{ id: "local-model" }] }, { status: modelStatus });
  } });
  const baseURL = `${modelServer.url.origin}/v1`;
  const location = { directory: "/preview", projectID: "preview" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/org-policy") return Response.json({ entries: {} });
    if (path === "/workspace/matter/config") {
      if (request.method === "PATCH") {
        const { opencode, legalwork } = await request.json();
        for (const [id, provider] of Object.entries<{name:string} | null>(opencode?.providers ?? {})) {
          events.push(provider === null ? `remove:${id}` : `save:${id}:${legalwork.customProviderModelRefresh[id].enabled}`);
          if (provider === null) {
            definitions.delete(id);
            integrations.delete(id);
          } else {
            definitions.set(id, provider);
            integrations.add(id);
          }
        }
        if (!opencode) events.push("enable-refresh");
        return Response.json({ updatedAt: 1 });
      }
      return Response.json({
        opencode: { providers: Object.fromEntries(definitions) },
        legalwork: {},
        providerDisplay: Object.fromEntries([...definitions.keys()].map(id => [id, { editable: true, hasCustomEndpoint: true }])),
      });
    }
    if (path === "/workspace/matter/provider-models") {
      const body = await request.json();
      const response = await fetch(`${body.baseURL}/models`, { headers: body.apiKey ? { Authorization: `Bearer ${body.apiKey}` } : {} });
      return response.ok ? Response.json({ models: ["local-model"] })
        : Response.json({ message: `Model endpoint returned HTTP ${response.status}.` }, { status: 502 });
    }
    if (path === "/workspace/matter/provider-model-refresh") {
      if (failRefresh) return Response.json({ message: "Synthetic reload failure" }, { status: 500 });
      const { providerId } = await request.json();
      await fetch(`${baseURL}/models`, { headers: keys.has(providerId) ? { Authorization: `Bearer ${keys.get(providerId)}` } : {} });
      return Response.json({ providers: {}, reloaded: false });
    }
    if (path === "/workspace/matter/engine/reload") {
      events.push("reload");
      reloaded = true;
      return Response.json({});
    }
    const credentials = path.match(/^\/workspace\/matter\/providers\/([^/]+)\/credentials(?:\/([^/]+))?$/);
    if (credentials) {
      const [, id, credentialID] = credentials;
      if (request.method === "DELETE" && credentialID === `key-${id}`) {
        events.push(`delete-key:${id}`);
        keys.delete(id);
        return Response.json({ ok: true });
      }
      return Response.json({ items: keys.has(id) ? [{ id: `key-${id}`, integrationID: id, active: true, type: "key" }] : [] });
    }
    if (path === "/api/info") return Response.json({ version: "2.1.4", pid: process.pid });
    if (path === "/api/model") {
      if (failCatalog) return Response.json({ message: "Unexpected server error" }, { status: 500 });
      return Response.json({ location, data: [] });
    }
    if (path === "/api/model/default") return Response.json({ location, data: null });
    if (path === "/api/provider") return Response.json({ location, data: [...keys.keys()].map(id => ({
      id, name: definitions.get(id)?.name ?? id, integrationID: id, activation: "auto", package: "@opencode/ai/providers/openai-compatible",
    })).filter(provider => provider.id === working) });
    if (path === "/api/integration") {
      if (reloaded) catalogReads++;
      const data = registered() ? [...integrations].map(id => ({ id, name, connections: [], methods: [{ type: "key" }] })) : [];
      return Response.json({ location, data });
    }
    if (path === "/api/mcp") return Response.json({ location, data: [] });
    const connect = path.match(/^\/api\/integration\/([^/]+)\/connect\/key$/);
    if (connect) {
      events.push(`key:${connect[1]}`);
      if (!registered()) return Response.json({ message: "Integration not found" }, { status: 404 });
      keys.set(connect[1], (await request.json()).key);
      return new Response(null, { status: 204 });
    }
    return Response.json({ message: `Unexpected endpoint ${path}` }, { status: 404 });
  } });
  const report: string[] = [];
  cleanups.push(() => { server.stop(true); modelServer.stop(true); });
  const baseUrl = server.url.origin;
  const client = OpenCode.make({ baseUrl });
  const legalworkClient = createLegalworkServerClient({ baseUrl, token: "synthetic" });
  let providers: ProviderListItem[] = [];
  let connected: string[] = [];
  const store = createProviderAuthStore({
    client: () => client, baseUrl: () => baseUrl, providers: () => providers, providerDefaults: () => ({}), providerConnectedIds: () => connected, disabledProviders: () => [],
    selectedWorkspaceDisplay: () => ({ id: "matter", name: "Matter", path: "/preview", workspaceType: "local" }),
    selectedWorkspaceRoot: () => "/preview", runtimeWorkspaceId: () => "matter",
    legalworkServer: { getSnapshot: () => ({ legalworkServerStatus: "connected", legalworkServerClient: legalworkClient, legalworkServerCapabilities: { config: { read: true, write: true } } }) },
    setProviders: value => { providers = value; }, setProviderConnectedIds: value => { connected = value; }, setProviderDefaults: () => {}, setDisabledProviders: () => {},
    markOpencodeConfigReloadRequired: () => {}, reportEngineReloadFailure: failure => report.push(failure),
  });
  const input: CustomProviderInstallInput = { providerId: "lmstudio", name, baseURL, apiKey: key, apiType: "chat", models: [{ id: "local-model" }], autoRefresh: true, validateDiscovery: true };
  return { store, input, keys, definitions, modelRequests, events, report,
    displayedProviders: () => providers,
    delayRegistration: () => { registrationPending = true; },
    failCatalog: (enabled: boolean) => { failCatalog = enabled; },
    failRefresh: () => { failRefresh = true; },
    modelError: (status: number) => { modelStatus = status; },
  };
}

test("a stale native catalog on Windows waits for registration before writing the key once", async () => {
  const f = fixture();
  f.delayRegistration();
  await f.store.submitCustomProvider(f.input);
  expect(f.events).toEqual(["save:lmstudio:false", "reload", "key:lmstudio", "enable-refresh"]);
  expect(f.modelRequests).toEqual(["Bearer synthetic-token", "Bearer synthetic-token"]);
  expect(f.keys.get("lmstudio")).toBe(f.input.apiKey);
});

test("an authenticated provider rejected during discovery is never saved", async () => {
  const f = fixture();
  for (const { apiKey, status } of [{ apiKey: "invalid-token", status: 401 }, { apiKey: f.input.apiKey, status: 500 }]) {
    f.modelError(status);
    await expect(f.store.submitCustomProvider({ ...f.input, apiKey, autoRefresh: false })).rejects.toThrow(`HTTP ${status}`);
  }
  expect(f.events).toEqual([]);
  expect([...f.definitions.keys()]).toEqual(["lmstudio-2"]);
  expect([...f.keys.keys()]).toEqual(["lmstudio-2"]);
});

test("a native catalog fault rolls back only the new entry, and retry uses the same ID", async () => {
  const f = fixture();
  f.failCatalog(true);
  await expect(f.store.submitCustomProvider(f.input)).rejects.toThrow();
  expect([...f.definitions.keys()]).toEqual(["lmstudio-2"]);
  expect([...f.keys.keys()]).toEqual(["lmstudio-2"]);
  expect(f.events).toEqual(["save:lmstudio:false", "remove:lmstudio"]);
  f.failCatalog(false);
  await f.store.submitCustomProvider(f.input);
  expect([...f.definitions.keys()].sort()).toEqual(["lmstudio", "lmstudio-2"]);
  expect(f.events.slice(2)).toEqual(["save:lmstudio:false", "key:lmstudio", "enable-refresh"]);
  expect(f.modelRequests).toEqual(Array(3).fill("Bearer synthetic-token"));
});

test("Settings shows the saved provider while an active chat defers the engine reload", async () => {
  const f = fixture();
  await f.store.refreshProviders();
  expect(f.displayedProviders().map(item => item.id)).toEqual(["lmstudio-2"]);
  await f.store.submitCustomProvider(f.input);
  expect(f.displayedProviders().find(item => item.id === f.input.providerId)).toMatchObject({ name: "LM Studio", editableAsCustom: true });
  expect(f.report).toEqual([]);
});

test("a reload failure does not turn a successfully saved provider into a failed creation", async () => {
  const f = fixture();
  f.failRefresh();
  await f.store.submitCustomProvider(f.input);
  expect(f.keys.get("lmstudio")).toBe(f.input.apiKey);
  expect(f.displayedProviders().map(item => item.id)).toContain(f.input.providerId);
  expect(f.report).toHaveLength(1);
});

test("disconnect before Settings loads ownership removes the saved entry and only its key", async () => {
  const f = fixture();
  f.definitions.set(f.input.providerId, { name: f.input.name });
  f.keys.set(f.input.providerId, "synthetic-orphan");
  await f.store.disconnectProvider(f.input.providerId);
  expect(f.events).toEqual(["delete-key:lmstudio", "remove:lmstudio", "reload"]);
  expect([...f.definitions.keys()]).toEqual(["lmstudio-2"]);
  expect([...f.keys.entries()]).toEqual([["lmstudio-2", f.input.apiKey]]);
});

test("a saved custom provider absent from the model catalog is manageable but not connected", async () => {
  const f = fixture();
  f.definitions.set("lmstudio", { name: "LM Studio" });
  f.keys.set("lmstudio", "synthetic-orphan");
  const list = await f.store.refreshProviders();
  expect(list?.all.find(provider => provider.id === "lmstudio")).toMatchObject({ name: "LM Studio", source: "custom", editableAsCustom: true });
  expect(list?.connected).toEqual(["lmstudio-2"]);
  await f.store.disconnectProvider("lmstudio");
  expect(f.events).toEqual(["delete-key:lmstudio", "remove:lmstudio", "reload"]);
  expect([...f.definitions.keys()]).toEqual(["lmstudio-2"]);
  expect([...f.keys.entries()]).toEqual([["lmstudio-2", f.input.apiKey]]);
});
