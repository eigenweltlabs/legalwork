import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { EigenweltEntitlementsView, LegalworkServerClient } from "../src/app/lib/legalwork-server";
import type { ProviderListItem, ProviderListView } from "../src/app/types";

const window = new Window({ url: "http://localhost/" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
Object.assign(globalThis, {
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, SVGElement: window.SVGElement,
  ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
});
const { MotionConfig } = await import("motion/react");
const { MemoryRouter } = await import("react-router-dom");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider, notifyManager, defaultScheduler } = await import("@tanstack/react-query");
notifyManager.setScheduler(queueMicrotask);
afterAll(() => notifyManager.setScheduler(defaultScheduler));
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { useClassPicker } = await import("../src/react-app/kernel/use-class-picker");
const { AppHome } = await import("../src/react-app/domains/session/home/app-home");
const { WorkspaceProvider } = await import("../src/react-app/shell/workspace-provider");
const { providerListQueryKey } = await import("../src/react-app/infra/provider-list-query");

const opus = "Eigenwelt Europe Claude Opus", sol = "Eigenwelt Europe GPT 6.2 Sol";
const previous = { model: { providerID: "eigenwelt", modelID: opus }, variant: null, autoSelected: true };
const account = { orgId: "firm", userId: "member", userEmail: null, userName: null, orgName: "Example" };
const live = {
  account, connected: true, platformURL: "https://example.test", entitlements: null,
  modelRouting: {
    [opus]: { tier: "large", rank: 0, defaultFor: [] },
    [sol]: { tier: "medium", rank: 0, defaultFor: [] },
  },
} satisfies EigenweltEntitlementsView;
const models: ProviderListItem["models"] = {};
for (const [id, name] of [[opus, "Claude Opus 5.5 (EU)"], [sol, "GPT-6.2 Sol (EU)"]]) {
  models[id] = { id, modelID: id, providerID: "eigenwelt", name, enabled: true, status: "active",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [], cost: [], time: { released: 0 }, limit: { context: 128000, output: 16384 } };
}
const catalog: ProviderListView = {
  all: [{ id: "eigenwelt", name: "Eigenwelt", source: "api", models }],
  connected: ["eigenwelt"], default: { eigenwelt: opus },
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function mount(cached: Awaited<ReturnType<LegalworkServerClient["eigenweltCachedModelRouting"]>>, selection = previous) {
  const client = { ...createLegalworkServerClient({ baseUrl: "http://localhost" }), eigenweltCachedModelRouting: async () => cached };
  const queryClient = new QueryClient();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanups.push(async () => { await act(async () => root.unmount()); queryClient.clear(); container.remove(); });
  const sent: string[] = [];
  const scope = "home:" + crypto.randomUUID();
  const noop = () => {};
  let retries = 0;
  const refetch = () => { retries++; };
  function Home({ providers, view, failed }: { providers?: ProviderListView; view?: EigenweltEntitlementsView; failed: boolean }) {
    const { picker, startup } = useClassPicker({ client, scope, previous: selection,
      account: { data: view, isError: failed, refetch }, providers: { data: providers, isError: false, refetch } });
    const model = picker?.model ?? selection.model;
    return <AppHome workspaces={[]} projectId={null} onProjectChange={noop} onCreateProject={noop}
      onSend={async () => { sent.push(model.modelID); }} disabled={false} providerConnectedCount={1} onConnect={noop}
      classPicker={picker} modelStartup={startup} selectedModel={model} modelLocked={false} onModelChange={noop}
      modelVariant={null} modelVariantLabel="" modelBehaviorOptions={[]} onModelVariantChange={noop} />;
  }
  const render = async (providers?: ProviderListView, view?: EigenweltEntitlementsView, failed = false) => {
    if (providers) queryClient.setQueryData(providerListQueryKey({}), providers);
    await act(async () => root.render(<QueryClientProvider client={queryClient}><MemoryRouter><MotionConfig isStatic>
      <WorkspaceProvider client={null} opencodeBaseUrl="" selectedWorkspaceRoot="" workspaces={[]} baseUrl="" token="" onOpenSession={noop}>
        <Home providers={providers} view={view} failed={failed} />
      </WorkspaceProvider>
    </MotionConfig></MemoryRouter></QueryClientProvider>));
  };
  return { container, render, sent, retries: () => retries };
}

test("Home keeps the draft and sends with the cached Default while the account refresh is pending", async () => {
  const { container, render, sent } = mount(live);
  await render();
  expect(container.querySelector('[aria-busy="true"].lw-model-pill')).not.toBeNull();
  expect(container.textContent).not.toContain("Eigenwelt Europe");
  const { $getRoot, getNearestEditorFromDOMNode } = await import("lexical");
  const editor = getNearestEditorFromDOMNode(container.querySelector('[contenteditable="true"]')!)!;
  await act(async () => editor.update(() => $getRoot().selectEnd().insertText("Review the draft")));
  expect(container.querySelector<HTMLButtonElement>(".lw-home-send")?.disabled).toBe(true);
  await act(async () => { container.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true, bubbles: true })); });
  expect(sent).toEqual([]);
  await render(catalog);
  expect(container.querySelector(".lw-model-pill")?.getAttribute("aria-label")).toContain("GPT-6.2 Sol");
  expect(container.querySelector<HTMLButtonElement>(".lw-home-send")?.disabled).toBe(false);
  await act(async () => container.querySelector<HTMLButtonElement>(".lw-home-send")!.click());
  expect(sent).toEqual([sol]);
});

test("an empty cache keeps the initial engine fallback hidden until live routing arrives", async () => {
  const { container, render } = mount(null);
  await render(catalog);
  expect(container.querySelector('[aria-busy="true"].lw-model-pill')).not.toBeNull();
  expect(container.textContent).not.toContain("Opus");
  await render(catalog, live);
  expect(container.querySelector(".lw-model-pill")?.getAttribute("aria-label")).toContain("GPT-6.2 Sol");
});

test("live routing supersedes the cached winner and an account without classes regains its ordinary picker", async () => {
  const { container, render } = mount(live);
  await render(catalog);
  const label = () => container.querySelector(".lw-model-pill")?.getAttribute("aria-label");
  expect(label()).toContain("GPT-6.2 Sol");
  await render(catalog, { ...live, modelRouting: { [opus]: { tier: "large", rank: 0, defaultFor: ["medium"] } } });
  expect(label()).toContain("Claude Opus 5.5");
  await render(catalog, { ...live, modelRouting: {} });
  expect(label()).toBeUndefined();
  expect(container.textContent).toContain("Claude Opus 5.5");
});

test("a saved High position survives a cold catalog but belongs only to its own account", async () => {
  const { container, render } = mount(live, { ...previous, autoSelected: false });
  await render(catalog, live);
  expect(container.querySelector(".lw-model-pill")?.getAttribute("aria-label")).toContain("Claude Opus");
  await render(undefined, live);
  expect(container.querySelector(".lw-model-pill:disabled .lw-model-dial")?.getAttribute("style")).toContain("--lw-position: 1");
  await render(undefined, { ...live, account: { ...account, userId: "other" } });
  expect(container.querySelector(".lw-model-dial")).toBeNull();
});

test("a failed refresh with no cache offers a retry and keeps the fallback out of the composer", async () => {
  const { container, render, retries } = mount(null);
  await render(catalog, undefined, true);
  expect(container.textContent).not.toContain("Opus");
  const refresh = container.querySelector<HTMLButtonElement>(".lw-model-pill");
  expect(refresh?.textContent).toBe("Refresh models");
  await act(async () => refresh!.click());
  expect(retries()).toBe(1);
});

test("cached routing cannot permanently migrate a deliberate selection before the live defaults arrive", async () => {
  const { container, render } = mount(live, { model: { ...previous.model, modelID: sol }, autoSelected: false, variant: null });
  await render(catalog);
  expect(container.querySelector(".lw-model-dial")).not.toBeNull();
  await render(catalog, { ...live, modelRouting: {
    ...live.modelRouting, [opus]: { tier: "large", rank: 0, defaultFor: ["medium"] },
  } });
  expect(container.querySelector(".lw-model-manual")?.textContent).toContain("GPT-6.2 Sol");
});

test("a direct provider works without waiting for a firm account", async () => {
  const model = { providerID: "azure", modelID: "deployment" };
  const { container, render } = mount(null, { model, autoSelected: false, variant: null });
  await render({ connected: ["azure"], default: {}, all: [{ id: "azure", name: "Azure", source: "api",
    models: { deployment: { ...models[sol], ...model, id: "deployment", name: "Direct deployment" } } }] });
  expect(container.querySelector(".lw-model-pill")).toBeNull();
  expect(container.textContent).toContain("Direct deployment");
});
