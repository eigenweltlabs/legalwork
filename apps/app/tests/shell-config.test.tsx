import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppIdSchema } from "@legalwork/types/apps";
import { DEFAULT_SHELL_CONFIG, ShellConfigProvider, isAppPinned, isFixedNavKey, pinApp, reorderRail, unpinApp, useShellConfig, type ShellConfig } from "../src/react-app/shell/shell-config";

function readConfig(saved: object | null) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  let config: ShellConfig | undefined;
  function ReadConfig() {
    config = useShellConfig().config;
    return null;
  }
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      localStorage: { getItem: () => saved === null ? null : JSON.stringify(saved) },
    } });
    renderToStaticMarkup(<ShellConfigProvider><ReadConfig /></ShellConfigProvider>);
    return config;
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("new sidebars enable pinned projects beside pinned chats", () => {
  const config = readConfig(null);
  expect(config?.sectionPinnedProjects).toBe(true);
  expect(config?.chatSectionOrder).toEqual(["navNewChat", "sectionPinned", "sectionPinnedProjects", "sectionSharedProjects", "sectionProjects", "sectionRecent"]);
});

test("Assistant is placed below Home in new and existing navigation orders", () => {
  expect(readConfig(null)?.navAssistant).toBe(true);
  expect(readConfig(null)?.navOrder.slice(0, 2)).toEqual(["navHome", "navAssistant"]);
  const savedOrder = ["navProjects", "navCalendar", "navHome", "navTasks", "navScheduled", "navWorkflows", "navRecorder", "navWikis", "navEvaluations"];
  const config = readConfig({ navOrder: savedOrder });
  expect(config?.navAssistant).toBe(true);
  expect(config?.navOrder.filter(key => key !== "navAssistant" && key !== "navFiles")).toEqual([...savedOrder, "navTimeTracking", "navBackOffice", "navRequests"]);
  expect(config?.navOrder.indexOf("navAssistant")).toBe((config?.navOrder.indexOf("navHome") ?? -1) + 1);
});

test("Assistant keeps its saved position and visibility on reload", () => {
  const defaults = readConfig(null)?.navOrder ?? [];
  const savedOrder = [...defaults.filter(key => key !== "navAssistant"), "navAssistant"];
  const config = readConfig({ navOrder: savedOrder, navAssistant: false });
  expect(config?.navOrder).toEqual(savedOrder);
  expect(config?.navAssistant).toBe(false);
});

test("older sidebar preferences gain pinned projects without reordering saved sections", () => {
  const savedOrder = ["sectionRecent", "sectionProjects", "navNewChat", "sectionPinned"];
  const config = readConfig({ chatSectionOrder: savedOrder, sectionProjects: false });
  expect(config?.sectionPinnedProjects).toBe(true);
  expect(config?.sectionProjects).toBe(false);
  expect(config?.chatSectionOrder).toEqual(["sectionRecent", "sectionSharedProjects", "sectionProjects", "navNewChat", "sectionPinned", "sectionPinnedProjects"]);
  expect(readConfig({ chatSectionOrder: ["sectionPinned", "sectionRecent", "sectionProjects", "navNewChat"] })?.chatSectionOrder)
    .toEqual(["sectionPinned", "sectionPinnedProjects", "sectionRecent", "sectionSharedProjects", "sectionProjects", "navNewChat"]);
});

test("the saved visibility and position of pinned projects survive a reload", () => {
  const savedOrder = ["sectionPinnedProjects", "sectionRecent", "sectionProjects", "sectionSharedProjects", "sectionPinned", "navNewChat"];
  const config = readConfig({ chatSectionOrder: savedOrder, sectionPinnedProjects: false });
  expect(config?.sectionPinnedProjects).toBe(false);
  expect(config?.chatSectionOrder).toEqual(savedOrder);
});


test("older sidebar preferences gain Wiki without changing existing choices", () => {
  const savedOrder = ["navHome", "navAssistant", "navRecorder", "navEvaluations", "navProjects", "navCalendar", "navTasks", "navScheduled", "navWorkflows"];
  const config = readConfig({ navOrder: savedOrder, navRecorder: false, navTasks: false });
  expect(config?.navWikis).toBe(true);
  expect(config?.navOrder.filter(key => key !== "navWikis" && key !== "navFiles")).toEqual([...savedOrder, "navTimeTracking", "navBackOffice", "navRequests"]);
  expect(config?.navOrder.indexOf("navWikis")).toBe((config?.navOrder.indexOf("navRecorder") ?? -1) + 1);
  expect(config?.navRecorder).toBe(false);
  expect(config?.navTasks).toBe(false);
});

test("the saved Wiki visibility and position survive a reload", () => {
  const defaults = readConfig(null);
  expect(defaults?.navWikis).toBe(true);
  expect(defaults?.navOrder).toContain("navWikis");
  const savedOrder = ["navWikis", ...(defaults?.navOrder.filter(key => key !== "navWikis") ?? [])];
  const config = readConfig({ navOrder: savedOrder, navWikis: false });
  expect(config?.navWikis).toBe(false);
  expect(config?.navOrder).toEqual(savedOrder);
});

test("Requests keeps its saved position and visibility when the sidebar reopens", () => {
  const config = readConfig(null);
  expect(config?.navRequests).toBe(true);
  const savedOrder = ["navRequests", ...(config?.navOrder.filter(key => key !== "navRequests") ?? [])];
  const restored = readConfig({ navOrder: savedOrder, navRequests: false });
  expect(restored?.navOrder).toEqual(savedOrder);
  expect(restored?.navRequests).toBe(false);
});

test("older sidebar preferences gain Files right after Projects", () => {
  expect(readConfig(null)?.navOrder.slice(2, 4)).toEqual(["navProjects", "navFiles"]);
  const savedOrder = ["navHome", "navAssistant", "navCalendar", "navProjects", "navTasks", "navScheduled", "navWorkflows", "navRecorder", "navWikis", "navEvaluations"];
  const config = readConfig({ navOrder: savedOrder });
  expect(config?.navOrder.filter(key => key !== "navFiles")).toEqual([...savedOrder, "navTimeTracking", "navBackOffice", "navRequests"]);
  expect(config?.navOrder.indexOf("navFiles")).toBe((config?.navOrder.indexOf("navProjects") ?? -1) + 1);
  expect(config?.navFiles).toBe(true);
});

test("a saved rail with the withdrawn Apps entry loads without it, everything else in place", () => {
  const defaults = readConfig(null)?.navOrder ?? [];
  expect(defaults).not.toContain("navApps");
  const savedOrder = ["navWikis", "navApps", "app:deadline-register", ...defaults.filter(key => key !== "navWikis")];
  const config = readConfig({ navOrder: savedOrder, navApps: false, navWikis: false, sidebarChosen: true });
  expect(config?.navOrder).toEqual(savedOrder.filter(key => key !== "navApps"));
  expect(config?.navWikis).toBe(false);
  expect(config?.sidebarChosen).toBe(true);
});

test("pinned apps keep their saved places; anything that is no app key is dropped", () => {
  const builtIn = readConfig(null)?.navOrder ?? [];
  const tooLong = `app:${"a".repeat(65)}`;
  const savedOrder = ["app:deadline-register", ...builtIn.slice(0, 3), "app:Deadline", "app:", "app:ab", "app:-intake", "app:intake form", tooLong, "plugin:intake", 7, null,
    "app:intake-form", ...builtIn.slice(3), "app:conflict-check", "app:deadline-register"];
  const config = readConfig({ navOrder: savedOrder });
  expect(config?.navOrder).toEqual(["app:deadline-register", ...builtIn.slice(0, 3), "app:intake-form", ...builtIn.slice(3), "app:conflict-check"]);
  // Saving and reading again changes nothing.
  expect(readConfig({ ...config })?.navOrder).toEqual(config?.navOrder ?? []);
  // An entry LegalWork gains later goes to its place among the built-in ones, and pinned apps stay where they were.
  const before = ["navHome", "app:deadline-register", "navAssistant", "navProjects", "navCalendar", "navTasks", "navScheduled", "navWorkflows", "navRecorder", "app:intake-form", "navEvaluations", "navTimeTracking", "navBackOffice", "navRequests"];
  // Files goes right after Projects, Wiki after Recorder.
  expect(readConfig({ navOrder: before })?.navOrder).toEqual([...before.slice(0, 4), "navFiles", ...before.slice(4, 9), "navWikis", ...before.slice(9)]);
});

test("pinning puts an app at the end of the rail once, and unpinning takes only that app off", () => {
  const config = { navOrder: DEFAULT_SHELL_CONFIG.navOrder };
  expect(isAppPinned(config, "deadline-register")).toBe(false);
  const pinned = pinApp(config, "deadline-register");
  expect(pinned.navOrder).toEqual([...config.navOrder, "app:deadline-register"]);
  expect(config.navOrder).toEqual(DEFAULT_SHELL_CONFIG.navOrder);
  expect(isAppPinned(pinned, "deadline-register")).toBe(true);
  expect(pinApp(pinned, "deadline-register").navOrder).toEqual(pinned.navOrder);
  const two = pinApp(pinned, "intake-form");
  expect(unpinApp(two, "deadline-register").navOrder).toEqual([...config.navOrder, "app:intake-form"]);
  expect(unpinApp(two, "never-pinned").navOrder).toEqual(two.navOrder);
  // What is pinned is what a reload keeps: exactly the IDs the registry accepts.
  for (const id of ["abc", "a-b", "deadline-register", "x".repeat(64), "ab", "Deadline", "-ab", "ab-", "a b", "a/b", "x".repeat(65), ""]) {
    expect(isAppPinned(pinApp(config, id), id)).toBe(AppIdSchema.safeParse(id).success);
    expect(isAppPinned({ navOrder: readConfig({ navOrder: [`app:${id}`] })?.navOrder ?? [] }, id)).toBe(AppIdSchema.safeParse(id).success);
  }
});

test("reordering the listed entries leaves a pinned app that is not listed in its place", () => {
  const order = pinApp(pinApp({ navOrder: ["navHome", "navAssistant", "navProjects"] }, "away-app"), "here-app").navOrder;
  expect(order).toEqual(["navHome", "navAssistant", "navProjects", "app:away-app", "app:here-app"]);
  expect(reorderRail(order, ["app:here-app", "navHome", "navAssistant", "navProjects"])).toEqual(["app:here-app", "navHome", "navAssistant", "app:away-app", "navProjects"]);
  expect(reorderRail(order, order)).toEqual(order);
});

test("Evaluations starts off for a new profile only; the question after the update is answered once", () => {
  expect(readConfig(null)?.navEvaluations).toBe(false);
  expect(readConfig({})?.navEvaluations).toBe(true);
  expect(readConfig({ navEvaluations: false })?.navEvaluations).toBe(false);
  expect(readConfig(null)?.sidebarAppsAsked).toBe(false);
  expect(readConfig({ sidebarAppsAsked: true })?.sidebarAppsAsked).toBe(true);
  expect(readConfig({ sidebarAppsAsked: "yes" })?.sidebarAppsAsked).toBe(false);
});

test("only a profile without a saved sidebar is asked to choose one", () => {
  expect(readConfig(null)?.sidebarChosen).toBe(false);
  expect(readConfig({})?.sidebarChosen).toBe(true);
  expect(readConfig({ navRecorder: false, navOrder: ["navHome"] })?.sidebarChosen).toBe(true);
  // Saved by this version before the member chose, and after.
  expect(readConfig({ ...DEFAULT_SHELL_CONFIG })?.sidebarChosen).toBe(false);
  expect(readConfig({ ...DEFAULT_SHELL_CONFIG, sidebarChosen: true })?.sidebarChosen).toBe(true);
});

test("Home, Projects, Workflows, Scheduled and Back Office are always on the rail, whatever a profile saved", () => {
  const fixed = ["navHome", "navProjects", "navWorkflows", "navScheduled", "navBackOffice"] as const;
  expect(DEFAULT_SHELL_CONFIG.navOrder.filter(isFixedNavKey)).toEqual(["navHome", "navProjects", "navScheduled", "navWorkflows", "navBackOffice"]);
  // Switched off before they became fixed: back on, in their saved places; what is the member's choice stays theirs.
  const savedOrder = ["navBackOffice", ...DEFAULT_SHELL_CONFIG.navOrder.filter(key => key !== "navBackOffice")];
  const config = readConfig({ navOrder: savedOrder, navHome: false, navProjects: false, navWorkflows: false, navScheduled: false, navBackOffice: false, navCalendar: false });
  for (const key of fixed) expect(config?.[key]).toBe(true);
  expect(config?.navCalendar).toBe(false);
  expect(config?.navOrder).toEqual(savedOrder);
});
