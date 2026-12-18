/** @jsxImportSource react */
import { expect, test } from "bun:test";

const { usePanelTabStore } = await import("../src/react-app/domains/session/panel/panel-tab-store");
const { splitPinnedItems, usePinnedOpenItems, workspaceOpenItems } = await import("../src/react-app/domains/session/panel/workspace-open-items");
type Destination = import("../src/react-app/domains/session/panel/workspace-open-items").WorkspaceOpenDestination;

const app = { id: "intake", name: "Intake", icon: "icon.svg", preview: true };

test("a workspace's + lists its pages and apps, and opens them where asked or in the focused pane", () => {
  const scope = "workspace:open-items";
  let folders = 0;
  const browsers: Destination[] = [];
  const items = workspaceOpenItems({ scope, projectPages: true, backOffice: true, apps: [app], folders: () => folders++, browser: destination => browsers.push(destination) });
  expect(items.map(item => [item.id, item.group])).toEqual([
    ["browser", "page"], ["folders", "page"], ["back-office", "page"], ["reviews", "page"], ["calendar", "page"], ["tasks", "page"],
    ["notes", "page"], ["recordings", "page"], ["dashboards", "page"], ["app:intake", "app"],
  ]);
  expect(items.find(item => item.id === "app:intake")).toMatchObject({ label: "Intake", preview: true });
  const open = (id: string, destination?: Destination) => items.find(item => item.id === id)?.open(destination);
  open("browser");
  expect(browsers).toEqual([{ pane: "main" }]);
  open("folders");
  expect(folders).toBe(1);
  open("calendar");
  open("tasks", { pane: "main", edge: "right" });
  // The open Calendar is selected instead of opening again, which focuses its pane.
  open("calendar", { pane: usePanelTabStore.getState().sessions[scope].panes[1].id });
  open("app:intake");
  const session = usePanelTabStore.getState().sessions[scope];
  expect(session.tabs.map(tab => tab.id)).toEqual(["project-view:calendar", "project-view:tasks", "app:intake"]);
  expect(session.panes.map(pane => pane.tabIds)).toEqual([["project-view:calendar", "app:intake"], ["project-view:tasks"]]);
  // A wiki workspace offers its wiki entries, and no project pages, Folders & files or apps; without a browser, Browser is disabled.
  const wiki = workspaceOpenItems({ scope, projectPages: false, backOffice: true, apps: [app], wiki: () => {}, wikiGraph: () => {} });
  expect(wiki.map(item => [item.id, Boolean(item.disabled)])).toEqual([["browser", true], ["back-office", false], ["wiki", false], ["wiki-graph", false]]);
});

test("+ shows Browser, Back Office and Tabular Reviews first; pins move entries from More and Your apps to the top", () => {
  const items = workspaceOpenItems({ scope: "workspace:pins", projectPages: true, backOffice: true, apps: [app], folders: () => {}, browser: () => {} });
  const ids = (list: { id: string }[]) => list.map(item => item.id);
  const store = usePinnedOpenItems.getState;
  let menu = splitPinnedItems(items, store().pinned);
  expect(ids(menu.pinned)).toEqual(["browser", "back-office", "reviews"]);
  expect(ids(menu.pages)).toEqual(["folders", "calendar", "tasks", "notes", "recordings", "dashboards"]);
  expect(ids(menu.apps)).toEqual(["app:intake"]);
  store().togglePin("app:intake");
  store().togglePin("notes");
  store().togglePin("back-office");
  menu = splitPinnedItems(items, store().pinned);
  // Pins show in the order they were pinned; an unpinned entry returns to its place under More.
  expect(ids(menu.pinned)).toEqual(["browser", "reviews", "app:intake", "notes"]);
  expect(ids(menu.pages)).toEqual(["folders", "back-office", "calendar", "tasks", "recordings", "dashboards"]);
  expect(menu.apps).toEqual([]);
  // A pin the workspace cannot open, such as an app that is gone, is left out.
  expect(ids(splitPinnedItems(items.filter(item => item.id !== "app:intake"), store().pinned).pinned)).toEqual(["browser", "reviews", "notes"]);
});
