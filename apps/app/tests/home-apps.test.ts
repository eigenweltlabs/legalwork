import { expect, test } from "bun:test";

const { chatPanelTab, projectViewTab, usePanelTabStore } = await import("../src/react-app/domains/session/panel/panel-tab-store");
const { useUiStateStore } = await import("../src/react-app/shell/ui-state-store");
const { homeAppRow, trackHomeAppUse, useHomeAppsStore } = await import("../src/react-app/domains/workspace/home-apps-store");

const all = ["browser", "folders", "back-office", "reviews", "calendar", "tasks", "notes", "recordings", "app:intake"];

test("Home shows four apps: pins first, then the latest used, then the defaults, each in the list's order", () => {
  expect(homeAppRow(all, [], [])).toEqual(["browser", "folders", "back-office", "reviews"]);
  // A default the project cannot open leaves its place to the next app in the list.
  expect(homeAppRow(all.filter(id => id !== "browser" && id !== "back-office"), [], [])).toEqual(["folders", "reviews", "calendar", "tasks"]);
  // The latest used push out defaults, and keep the list's order so buttons do not jump.
  expect(homeAppRow(all, ["notes", "app:intake"], [])).toEqual(["browser", "folders", "notes", "app:intake"]);
  expect(homeAppRow(all, ["tasks", "notes", "calendar", "recordings", "reviews"], [])).toEqual(["calendar", "tasks", "notes", "recordings"]);
  // Pins come first, in the order they were pinned. Pins the project cannot open are left out; of more than four, the first four show.
  expect(homeAppRow(all, ["tasks"], ["notes", "gone", "browser"])).toEqual(["notes", "browser", "folders", "tasks"]);
  expect(homeAppRow(all, ["tasks"], ["notes", "browser", "tasks", "calendar", "reviews"])).toEqual(["notes", "browser", "tasks", "calendar"]);
});

test("an app counts as used in its project when its tab opens or comes to the front, or Folders & files opens", () => {
  const panel = usePanelTabStore.getState();
  // Tabs already on screen when tracking starts are not new use.
  panel.openTab("workspace:before", projectViewTab("tasks", "Tasks"));
  const stop = trackHomeAppUse();
  try {
    const recent = (projectId: string) => useHomeAppsStore.getState().recent[projectId];
    expect(recent("before")).toBeUndefined();
    panel.openTab("workspace:p1", projectViewTab("calendar", "Calendar"));
    panel.openTab("workspace:p1", { id: "review:r1", type: "review", reviewId: "r1", label: "Supplier terms" });
    // Chats are Home's chat box, and only projects count.
    panel.openTab("workspace:p1", chatPanelTab("s1", "Chat"));
    panel.openTab("session:other", projectViewTab("notes", "Notes"));
    expect(recent("p1")).toEqual(["reviews", "calendar"]);
    panel.selectTab("workspace:p1", "project-view:calendar");
    panel.openTab("workspace:p1", { id: "app:intake", type: "app", appId: "intake", label: "Intake" });
    expect(recent("p1")).toEqual(["app:intake", "calendar", "reviews"]);
    useUiStateStore.getState().setFileSidebarState("workspace:p1", "files");
    expect(recent("p1")).toEqual(["folders", "app:intake", "calendar", "reviews"]);
    expect(Object.keys(useHomeAppsStore.getState().recent)).toEqual(["p1"]);
  } finally {
    stop();
  }
  panel.openTab("workspace:p1", projectViewTab("tasks", "Tasks"));
  expect(useHomeAppsStore.getState().recent.p1?.[0]).toBe("folders");
});
