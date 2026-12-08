import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { OpenCode } = await import("@opencode/client");
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { createProviderAuthStore, engineReloadInFlight } = await import("../src/react-app/domains/connections/provider-auth/store");
const { useServedModelsReload } = await import("../src/react-app/domains/connections/use-served-models-reload");
const { getReactQueryClient } = await import("../src/react-app/infra/query-client");

/**
 * One sign-in used to reload the engine three times. One of the two extra
 * reloads came from the session route's live model list: right after the
 * account is saved the server serves the firm's models while the engine's list
 * has none yet, and that difference asked for a reload of its own on top of
 * the one the sign-in was already running.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  getReactQueryClient().clear();
});

/** The LegalWork server and the engine in one: the first engine reload is answered only when the test says so. */
function signIn() {
  let reloads = 0;
  let arrived = () => {}, answer = () => {};
  const firstReloadArrived = new Promise<void>((resolve) => { arrived = resolve; });
  const firstReloadAnswered = new Promise<void>((resolve) => { answer = resolve; });
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/eigenwelt/oauth/wait/")) {
        return Response.json({ apiKey: "test-key", baseURL: "https://example.test/v1", models: [{ id: "Eigenwelt Europe" }], platformToken: "test-token" });
      }
      if (path.endsWith("/eigenwelt/connection")) return Response.json({});
      if (path.endsWith("/engine/reload")) {
        reloads += 1;
        if (reloads === 1) { arrived(); await firstReloadAnswered; }
        return Response.json({ ok: true });
      }
      if (path === "/api/info") return Response.json({ version: "2.1.4", pid: process.pid });
      if (path === "/api/config") return Response.json([]);
      if (path === "/api/model/default") return Response.json({ location: { directory: "/tmp/sign-in" }, data: null });
      if (["/api/provider", "/api/model", "/api/integration", "/api/mcp"].includes(path)) return Response.json({ location: { directory: "/tmp/sign-in" }, data: [] });
      return new Response("Unexpected route", { status: 500 });
    },
  });
  cleanups.push(() => server.stop(true));
  const client = OpenCode.make({ baseUrl: server.url.href });
  const legalworkClient = createLegalworkServerClient({ baseUrl: server.url.href });
  const store = createProviderAuthStore({
    client: () => client,
    baseUrl: () => server.url.href,
    providers: () => [],
    providerDefaults: () => ({}),
    providerConnectedIds: () => [],
    disabledProviders: () => [],
    selectedWorkspaceDisplay: () => ({ id: "ws", name: "Workspace", path: "/tmp/sign-in", preset: "default", workspaceType: "local" }),
    selectedWorkspaceRoot: () => "/tmp/sign-in",
    runtimeWorkspaceId: () => "ws",
    legalworkServer: { getSnapshot: () => ({
      legalworkServerStatus: "connected",
      legalworkServerClient: legalworkClient,
      legalworkServerCapabilities: { config: { read: true, write: true } },
    }) },
    setProviders: () => undefined,
    setProviderDefaults: () => undefined,
    setProviderConnectedIds: () => undefined,
    setDisabledProviders: () => undefined,
    markOpencodeConfigReloadRequired: () => undefined,
    reportEngineReloadFailure: () => undefined,
  });
  return { store, reloads: () => reloads, firstReloadArrived, answerFirstReload: answer };
}

/** The live model list as the session route runs it: the engine's list has no Eigenwelt model yet. */
async function mountLiveModelList(store: ReturnType<typeof signIn>["store"]) {
  const engineModelIds: string[] = [];
  const view: { poll: (servedModelIds: string[], at: number) => void; reloaded: Promise<unknown> } = { poll: () => {}, reloaded: Promise.resolve() };
  const reload = () => { view.reloaded = store.refreshProviders({ dispose: true }).catch(() => undefined); };
  function LiveModelList() {
    const [poll, setPoll] = useState<{ servedModelIds?: string[]; at: number }>({ at: 0 });
    view.poll = (servedModelIds, at) => setPoll({ servedModelIds, at });
    useServedModelsReload({
      servedModelIds: poll.servedModelIds,
      servedModelIdsPolledAt: poll.at,
      engineModelIds,
      modelsIncluded: true,
      blocked: false,
      reloading: engineReloadInFlight,
      reload,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<LiveModelList />));
  cleanups.push(() => act(() => root.unmount()));
  return view;
}

test("one sign-in reloads the engine once, although its models are still missing from the engine's list", async () => {
  const fixture = signIn();
  const liveModelList = await mountLiveModelList(fixture.store);

  const signedIn = await fixture.store.completeEigenweltSignIn("test-session");
  await fixture.firstReloadArrived;
  // The account poll right after the save: the server serves the model, the engine's list has none yet.
  await act(async () => liveModelList.poll(["Eigenwelt Europe"], 1));
  fixture.answerFirstReload();
  await act(async () => { await signedIn.providersReady; });
  await act(async () => { await liveModelList.reloaded; });

  expect(fixture.reloads()).toBe(1);
});

test("with no reload running, a model list that differs from the engine's reloads it once per poll", async () => {
  const fixture = signIn();
  fixture.answerFirstReload();
  const liveModelList = await mountLiveModelList(fixture.store);

  await act(async () => liveModelList.poll(["Eigenwelt Europe"], 1));
  await act(async () => { await liveModelList.reloaded; });
  expect(fixture.reloads()).toBe(1);

  await act(async () => liveModelList.poll(["Eigenwelt Europe"], 1));
  await act(async () => { await liveModelList.reloaded; });
  expect(fixture.reloads()).toBe(1);

  await act(async () => liveModelList.poll(["Eigenwelt Europe"], 2));
  await act(async () => { await liveModelList.reloaded; });
  expect(fixture.reloads()).toBe(2);
});
