import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { APP_NO_PERMISSIONS, AppSummarySchema, type AppSummary } from "@legalwork/types/apps";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import { ChatWorkspaceContext } from "../src/components/chat/chat-workspace-context";
import { MessageListProvider } from "../src/components/chat/message-list-provider";
import { SessionWelcome, WelcomeSurface } from "../src/components/chat/session-welcome";
import { appsQueryKey } from "../src/react-app/domains/apps/app-queries";
import { useOrgPolicyStore } from "../src/react-app/domains/connections/org-policy";
import { MainActionRail, type MainRailActions } from "../src/react-app/domains/session/sidebar/main-action-rail";
import { SidebarCustomization } from "../src/react-app/domains/session/sidebar/sidebar-customization";
import { DEFAULT_SHELL_CONFIG, ShellConfigProvider } from "../src/react-app/shell/shell-config";

const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", token: "fixture", hostToken: "fixture-host" });
const app = (id: string, name: string, health: AppSummary["health"] = "ok"): AppSummary => AppSummarySchema.parse({
  id, name, description: "", version: "1.0.0", digest: "a".repeat(64),
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>',
  surfaces: ["page"], permissions: APP_NO_PERMISSIONS, data: { objects: [] },
  origin: "local", registeredAt: "2026-12-01T09:00:00.000Z", health, issues: [], hub: null,
});
const APPS = [app("deadline-register", "Deadline register"), app("intake-form", "Intake form", "failing"), app("conflict-check", "Conflict check")];
const noop = () => {};
const actions: MainRailActions = {
  navAssistant: { onClick: noop }, navScheduled: { onClick: noop }, navCalendar: { onClick: noop },
  navProjects: { onClick: noop }, navTasks: { onClick: noop }, navWorkflows: { onClick: noop }, navRecorder: { onClick: noop },
  navWikis: { onClick: noop }, navEvaluations: { onClick: noop },
};

/** Renders with `saved` as the stored shell config, the registry listing `APPS`, at `path`. */
function render(saved: object, path: string, children: ReactNode) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const cache = new QueryClient();
  cache.setQueryData(appsQueryKey(client.baseUrl), { apps: APPS, drafts: [] });
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: () => JSON.stringify(saved) }, addEventListener: noop, removeEventListener: noop } });
    return renderToStaticMarkup(<QueryClientProvider client={cache}><ShellConfigProvider><MemoryRouter initialEntries={[path]}>{children}</MemoryRouter></ShellConfigProvider></QueryClientProvider>);
  } finally {
    cache.clear();
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}
const rail = (saved: object, path = "/home") => render(saved, path, <MainActionRail client={client} workspaceId="project" actions={actions}>{null}</MainActionRail>);
/** The rail's entries from top to bottom as `label:pressed` (the Assistant has no pressed state and is left out). */
const entries = (html: string) => [...html.matchAll(/aria-label="([^"]+)" aria-pressed="(true|false)"/g)].map(([, label, pressed]) => `${label}:${pressed}`);

const order = ["navHome", "app:deadline-register", "navAssistant", "navProjects", "app:away-app", "navCalendar", "navTasks", "navScheduled",
  "navWorkflows", "navRecorder", "navWikis", "app:intake-form", "navEvaluations", "navTimeTracking", "navBackOffice"];
/** The rail button named `label`: its own classes, and whether its icon has the rail's icon size. */
const button = (html: string, label: string) => {
  const tag = html.split("<button").find((part) => part.includes(`aria-label="${label}"`)) ?? "";
  return { classes: /class="([^"]*)"/.exec(tag)?.[1], iconSize: tag.slice(tag.indexOf(">")).includes("size-[18px]") };
};

test("pinned apps sit on the rail at their saved place, as entries like LegalWork's own", () => {
  // A rail saved before Home left it still lists Home: it loads without it.
  const html = rail({ navOrder: order, navStore: false, navProjects: true, navCalendar: true, navWikis: true, navEvaluations: true, navHome: true });
  const shown = entries(html).map((entry) => entry.split(":")[0]);
  expect(shown.slice(0, 3)).toEqual(["Deadline register", "Projects", "Files"]);
  expect(shown).not.toContain("Home");
  expect(shown.slice(shown.indexOf("Wiki"), shown.indexOf("Wiki") + 3)).toEqual(["Wiki", "Intake form", "Evaluations"]);
  // More apps ends the list after every entry; an app this computer does not have shows nothing and keeps its place.
  expect(shown.slice(-3)).toEqual(["Back Office", "More apps", "Settings"]);
  expect(shown.filter((label) => label === "More apps")).toHaveLength(1);
  expect(shown).not.toContain("Conflict check");
  expect(html).not.toContain("away-app");
  expect(html.match(/-webkit-mask-image:url\(&quot;data:image\/svg\+xml/g)).toHaveLength(2);
  // Same button and icon size for both kinds.
  expect(button(html, "Deadline register")).toEqual(button(html, "Calendar"));
  expect(button(html, "Calendar").iconSize).toBe(true);
});

test("opening an unpinned app lights More apps, pinned apps have their own active entry", () => {
  const pressed = (path: string) => entries(rail({ navOrder: order }, path)).filter((entry) => entry.endsWith(":true"));
  expect(pressed("/apps/deadline-register")).toEqual(["Deadline register:true"]);
  // A failing app still opens from the rail.
  expect(pressed("/apps/intake-form")).toEqual(["Intake form:true"]);
  expect(pressed("/apps/conflict-check")).toEqual(["More apps:true"]);
  expect(pressed("/apps")).toEqual(["More apps:true"]);
  expect(pressed("/home")).toEqual([]);
});

test("the firm's policy still takes LegalWork's entries off the rail, beside pinned apps", () => {
  const initial = useOrgPolicyStore.getInitialState();
  initial.view = {
    state: "active", orgId: "firm", orgName: "Firm", role: "member", revision: 1, platformURL: null, restored: null,
    entries: { "evaluations.allow": { mode: "enforced", value: false, locked: true, released: false } },
  };
  try {
    const shown = entries(rail({ navOrder: order, navEvaluations: true })).map((entry) => entry.split(":")[0]);
    expect(shown).not.toContain("Evaluations");
    expect(shown).toContain("Intake form");
  } finally { initial.view = null; }
});

test("the chat cog only edits inner sidebar controls, even with custom pinned apps", () => {
  const html = render({ ...DEFAULT_SHELL_CONFIG, navOrder: order, sectionProjects: false }, "/home", <SidebarCustomization onDone={noop} />);
  expect(html).toContain("Customize chat sidebar");
  const rows = [...html.matchAll(/role="checkbox" aria-checked="(true|false)"[^>]*>.*?<span class="truncate">([^<]+)<\/span>/g)].map(([, checked, label]) => `${label}:${checked}`);
  expect(rows).toEqual(["Project and chat buttons:true", "Pinned Chats:true", "Pinned Projects:true", "Shared Projects:true", "Projects:false", "Recent Chats:true", "Sort projects by name:false"]);
  expect(html).toContain("Reorder Projects");
  for (const label of ["Main actions", "Add apps", "App Store", "Home", "Your assistant", "Files", "Deadline register", "Intake form"]) {
    expect(html).not.toContain(label);
  }
});

test("the sidebar, Home and new chats use the same personal or firm logo and restore the flower by default", () => {
  const personal = "data:image/png;base64,AAAA";
  const firm = "data:image/png;base64,BBBB";
  const logos = (sidebarBrandLogoDataUrl: string) => {
    const html = render({ sidebarBrandLogoDataUrl }, "/home", <>
      <SidebarCustomization onDone={noop} />
      <WelcomeSurface replayKey="app-home">{null}</WelcomeSurface>
      <MessageListProvider workspaceId="workspace" sessionId="chat" showThinking={false} developerMode={false}
        displaySuggestions={false} providerConnectedCount={1} dispatchAction={noop} setPrompt={noop}
        onRevertToUserMessage={noop} onForkAtMessage={noop} onEditUserMessage={noop}>
        <SessionWelcome />
        <ChatWorkspaceContext.Provider value="wiki"><SessionWelcome /></ChatWorkspaceContext.Provider>
        <ChatWorkspaceContext.Provider value="timekeeping"><SessionWelcome /></ChatWorkspaceContext.Provider>
        <SessionWelcome variant="support" />
      </MessageListProvider>
    </>);
    return [...html.matchAll(/<img [^>]*src="([^"]+)"/g)].map(match => match[1]);
  };
  expect(logos(personal)).toEqual(Array(6).fill(personal));
  const initial = useOrgPolicyStore.getInitialState();
  const previous = initial.view;
  try {
    initial.view = {
      state: "active", orgId: "firm", orgName: "Firm", role: "member", revision: 1, platformURL: null, restored: null,
      entries: { branding: { mode: "enforced", locked: true, released: false, value: { logoDataUrl: firm } } },
    };
    expect(logos(personal)).toEqual(Array(6).fill(firm));
  } finally { initial.view = previous; }
  expect(logos("")).toEqual(Array(6).fill(expect.stringContaining("legalwork-mark-dark.svg")));
});

test("every default app has a context menu and can be unpinned, leaving More apps available", () => {
  const initial = rail({});
  expect(initial.match(/data-slot="context-menu-trigger"/g)).toHaveLength(4);
  const saved = { ...DEFAULT_SHELL_CONFIG, navWorkflows: false, navBackOffice: false, navFiles: false, navAssistant: false };
  expect(entries(rail(saved))).toEqual(["More apps:false", "Settings:false"]);
});

test("the store can be pinned independently of More apps", () => {
  const html = rail({ navStore: true }, "/apps");
  expect(entries(html)).toContain("App Store:true");
  expect(entries(html)).toContain("More apps:false");
});
