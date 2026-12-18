import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPanelTabStore, projectViewTab, workspacePanelKey } from "../src/react-app/domains/session/panel/panel-tab-store";
import { openProjectHome } from "../src/react-app/domains/session/sidebar/start-chat";
import { focusHomeComposer, takeHomeComposerFocus } from "../src/react-app/domains/session/home/home-focus";

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeAll(() => Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() }));
afterAll(() => {
  if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

// Tabs persist in memory, apart from other tests.
const memoryStorage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
};

const scope = workspacePanelKey("project-a");
const homes = (store: ReturnType<typeof createPanelTabStore>) =>
  store.getState().sessions[scope]?.tabs.filter(tab => tab.type === "project-view" && tab.view === "home") ?? [];
const activeTab = (store: ReturnType<typeof createPanelTabStore>) => {
  const session = store.getState().sessions[scope];
  return session?.panes.find(pane => pane.id === session.focusedPaneId)?.activeTabId;
};

test("a new chat in a project without tabs keeps the Home it shows already", () => {
  const store = createPanelTabStore(memoryStorage);
  openProjectHome("project-a", store);
  expect(store.getState().sessions[scope]?.tabs ?? []).toHaveLength(0);
});

test("a new chat opens a Home tab when the project's tabs have none", () => {
  const store = createPanelTabStore(memoryStorage);
  store.getState().openTab(scope, projectViewTab("workflows", "Workflows"));
  openProjectHome("project-a", store);
  expect(homes(store)).toHaveLength(1);
  expect(activeTab(store)).toBe(homes(store)[0]?.id);
});

test("a new chat brings back the project's open Home tab instead of adding one", () => {
  const store = createPanelTabStore(memoryStorage);
  const home = projectViewTab("home", "Home");
  store.getState().openTab(scope, home);
  store.getState().openTab(scope, projectViewTab("workflows", "Workflows"));
  expect(activeTab(store)).not.toBe(home.id);
  openProjectHome("project-a", store);
  expect(homes(store)).toHaveLength(1);
  expect(activeTab(store)).toBe(homes(store)[0]?.id);
});

test("the Home composer asked for the cursor takes it once, and only for its project", () => {
  focusHomeComposer("project-a");
  expect(takeHomeComposerFocus("project-b")).toBe(false);
  expect(takeHomeComposerFocus("")).toBe(false);
  expect(takeHomeComposerFocus("project-a")).toBe(true);
  expect(takeHomeComposerFocus("project-a")).toBe(false);
  focusHomeComposer(null);
  expect(takeHomeComposerFocus("")).toBe(true);
});

test("a request for the cursor runs out when no Home shows in time", () => {
  focusHomeComposer("project-a");
  expect(takeHomeComposerFocus("project-a", Date.now() + 5_000)).toBe(false);
});
