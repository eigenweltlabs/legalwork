import { expect, test } from "bun:test";
import { createPanelTabStore, projectViewTab, workspacePanelKey } from "../src/react-app/domains/session/panel/panel-tab-store";
import { moveFilesTabsToSidebar } from "../src/react-app/domains/session/panel/project-files-sidebar";
import { useUiStateStore } from "../src/react-app/shell/ui-state-store";

// Tabs persist in memory, apart from other tests.
const memoryStorage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
};

test("a Folders & files tab closes and its project's sidebar shows the files", () => {
  const store = createPanelTabStore(memoryStorage);
  const scope = workspacePanelKey("project-a");
  const other = workspacePanelKey("project-b");
  useUiStateStore.setState({ fileSidebarState: {} });
  store.getState().openTab(scope, projectViewTab("calendar", "Calendar"));
  store.getState().openTab(scope, projectViewTab("files", "Folders & files"));
  store.getState().openTab(other, projectViewTab("workflows", "Workflows"));
  moveFilesTabsToSidebar(store.getState());
  const tabs = store.getState().sessions[scope]?.tabs ?? [];
  expect(tabs.map(tab => tab.type === "project-view" ? tab.view : tab.type)).toEqual(["calendar"]);
  expect(useUiStateStore.getState().fileSidebarState[scope]).toBe("files");
  expect(useUiStateStore.getState().fileSidebarState[other]).toBeUndefined();
  expect(store.getState().sessions[other]?.tabs).toHaveLength(1);
});

test("guarding the tabs keeps Folders & files from opening as a tab", () => {
  const store = createPanelTabStore(memoryStorage);
  const scope = workspacePanelKey("project-c");
  useUiStateStore.setState({ fileSidebarState: {} });
  const stop = store.subscribe(moveFilesTabsToSidebar);
  store.getState().openTab(scope, projectViewTab("files", "Folders & files"));
  stop();
  expect(store.getState().sessions[scope]?.tabs.some(tab => tab.type === "project-view" && tab.view === "files")).toBe(false);
  expect(useUiStateStore.getState().fileSidebarState[scope]).toBe("files");
});
