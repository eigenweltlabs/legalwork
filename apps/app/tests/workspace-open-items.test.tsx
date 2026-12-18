/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

const { usePanelTabStore, newProjectHomeTab, PROJECT_HOME_TAB_ID } = await import("../src/react-app/domains/session/panel/panel-tab-store");
const { ProjectHomeTab, WorkspaceOpenItemsProvider, useWorkspaceOpenItems, workspaceOpenItems } = await import("../src/react-app/domains/session/panel/workspace-open-items");
type Destination = import("../src/react-app/domains/session/panel/workspace-open-items").WorkspaceOpenDestination;
type Item = import("../src/react-app/domains/session/panel/workspace-open-items").WorkspaceOpenItem;

const app = { id: "intake", name: "Intake", icon: "icon.svg", preview: true };

test("a workspace's open entries list its pages and apps, and open them where asked or in the focused pane", () => {
  const scope = "workspace:open-items";
  const files: Destination[] = [];
  const items = workspaceOpenItems({ scope, projectPages: true, backOffice: true, apps: [app], files: destination => files.push(destination) });
  expect(items.map(item => [item.id, item.group, Boolean(item.disabled)])).toEqual([
    ["files", "page", false], ["calendar", "page", false], ["reviews", "page", false], ["tasks", "page", false],
    ["dashboards", "page", false], ["back-office", "page", false], ["browser", "page", true], ["app:intake", "app", false],
  ]);
  expect(items.find(item => item.id === "app:intake")).toMatchObject({ label: "Intake", preview: true });
  const open = (id: string, destination?: Destination) => items.find(item => item.id === id)?.open(destination);
  open("files");
  expect(files).toEqual([{ pane: "main" }]);
  open("calendar");
  open("tasks", { pane: "main", edge: "right" });
  // The open Calendar is selected instead of opening again, which focuses its pane.
  open("calendar", { pane: usePanelTabStore.getState().sessions[scope].panes[1].id });
  open("app:intake");
  const session = usePanelTabStore.getState().sessions[scope];
  expect(session.tabs.map(tab => tab.id)).toEqual(["project-view:calendar", "project-view:tasks", "app:intake"]);
  expect(session.panes.map(pane => pane.tabIds)).toEqual([["project-view:calendar", "app:intake"], ["project-view:tasks"]]);
  // A wiki workspace offers its wiki entries, and no project pages or apps.
  const wiki = workspaceOpenItems({ scope, projectPages: false, backOffice: true, apps: [app], wiki: () => {}, wikiGraph: () => {} });
  expect(wiki.map(item => item.id)).toEqual(["files", "wiki", "wiki-graph", "back-office", "browser"]);
});

test("inside a Project Home tab, entries open beside that Home", () => {
  const scope = "workspace:open-home";
  const home = newProjectHomeTab();
  usePanelTabStore.getState().openTab(scope, home);
  let found: Item[] = [];
  const Read = () => { found = useWorkspaceOpenItems(); return null; };
  const items = workspaceOpenItems({ scope, projectPages: true, backOffice: false, apps: [] });
  renderToStaticMarkup(<WorkspaceOpenItemsProvider scope={scope} items={items}><ProjectHomeTab id={home.id}><Read /></ProjectHomeTab></WorkspaceOpenItemsProvider>);
  found.find(item => item.id === "reviews")?.open();
  const session = usePanelTabStore.getState().sessions[scope];
  expect(session.panes.map(pane => pane.tabIds)).toEqual([[home.id], ["project-view:reviews"]]);
  // Outside a workspace's tabs there is nothing to open.
  renderToStaticMarkup(<Read />);
  expect(found).toEqual([]);
  // An empty project's Home becomes a tab when an entry opens beside it.
  const empty = "workspace:open-empty";
  renderToStaticMarkup(<WorkspaceOpenItemsProvider scope={empty} items={workspaceOpenItems({ scope: empty, projectPages: true, backOffice: false, apps: [] })}>
    <ProjectHomeTab id={PROJECT_HOME_TAB_ID}><Read /></ProjectHomeTab>
  </WorkspaceOpenItemsProvider>);
  found.find(item => item.id === "tasks")?.open();
  expect(usePanelTabStore.getState().sessions[empty].panes.map(pane => pane.tabIds)).toEqual([[PROJECT_HOME_TAB_ID], ["project-view:tasks"]]);
});
