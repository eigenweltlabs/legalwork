import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppSummary } from "@legalwork/types/apps";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import de from "../src/i18n/locales/de";
import en from "../src/i18n/locales/en";
import { appsQueryKey } from "../src/react-app/domains/apps/app-queries";
import { BUILTIN_APPS } from "../src/react-app/domains/apps/builtin-apps";
import { useOrgPolicyStore } from "../src/react-app/domains/connections/org-policy";
import { SidebarStep, sidebarChoice, sidebarSetupDue, sidebarSetupOffers } from "../src/react-app/domains/onboarding/sidebar-step";
import { onboardingProgress } from "../src/react-app/domains/onboarding/onboarding-steps";
import { DEFAULT_NAV_ORDER, DEFAULT_SHELL_CONFIG, ShellConfigProvider, isFixedNavKey, pinApp } from "../src/react-app/shell/shell-config";

const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", token: "fixture", hostToken: "fixture-host" });
const app = (id: string, name: string, origin: AppSummary["origin"]): AppSummary => ({
  id, name, description: `${name}, kept for every matter.`, version: "1.0.0", digest: "a".repeat(64),
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>',
  surfaces: ["page"], permissions: { backOffice: { read: [], write: [] }, tasks: "none", calendar: "none" }, data: { objects: [] },
  origin, registeredAt: "2026-12-01T09:00:00.000Z", health: "ok", issues: [], hub: null,
});

// Requests is offered only where the member's firm has it; this fixture is signed in to none.
const OFFERED = BUILTIN_APPS.filter((entry) => entry.key !== "navRequests");

function render(apps: AppSummary[], desktop = true) {
  const cache = new QueryClient();
  cache.setQueryData(appsQueryKey(client.baseUrl), { apps, drafts: [] });
  try {
    return renderToStaticMarkup(<QueryClientProvider client={cache}><ShellConfigProvider>
      <SidebarStep client={client} progress={onboardingProgress("sidebar", { desktop, recorder: true })} onDone={() => {}} />
    </ShellConfigProvider></QueryClientProvider>);
  } finally { cache.clear(); }
}

test("LegalWork's apps are in the catalogue once, in rail order, described in both languages; the fixed entries are no apps", () => {
  expect(BUILTIN_APPS.map((entry) => entry.key)).toEqual(DEFAULT_NAV_ORDER.filter((key) => !isFixedNavKey(key)));
  expect(BUILTIN_APPS.map((entry) => entry.key)).toEqual(["navAssistant", "navFiles", "navCalendar", "navTasks", "navRecorder", "navWikis", "navEvaluations", "navTimeTracking", "navRequests"]);
  const english: Record<string, string> = en, german: Record<string, string> = de;
  for (const entry of BUILTIN_APPS) for (const key of [entry.labelKey, entry.descriptionKey]) {
    expect(english[key]).toBeTruthy();
    expect(german[key]).toBeTruthy();
  }
  expect(new Set(BUILTIN_APPS.map((entry) => entry.descriptionKey)).size).toBe(BUILTIN_APPS.length);
});

test("the app choice after sign-in offers LegalWork's entries as the rail shows them by default", () => {
  const html = render([]);
  expect(html).toContain("Which apps do you want to use?");
  // Welcome, sign-in, permissions, then the apps.
  expect(html).toContain('aria-valuenow="4"'); expect(html).toContain('aria-valuemax="9"');
  for (const entry of OFFERED) expect(html).toContain(en[entry.descriptionKey as keyof typeof en]);
  expect(html).not.toContain(en["apps.builtin.requests"]);
  expect(html.match(/role="checkbox"/g)).toHaveLength(OFFERED.length);
  // Evaluations starts off: few members compare models.
  expect(DEFAULT_SHELL_CONFIG.navEvaluations).toBe(false);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(OFFERED.length - 1);
  expect(html.match(/aria-checked="false"/g)).toHaveLength(1);
  expect(html).not.toContain(">Your firm<");
  // Home, Projects, Workflows, Scheduled and Back Office are always in the sidebar: there is nothing to choose.
  for (const label of ["Home", "Projects", "Workflows", "Scheduled", "Back Office"]) expect(html).not.toContain(`>${label}<`);
  expect(render([], false)).toContain('aria-valuemax="6"');
});

test("the firm's apps join the same list unselected, marked as the firm's; an app of the member's own is not offered", () => {
  const html = render([app("deadline-register", "Deadline register", "firm"), app("my-notes", "My notes", "local")]);
  // One group, labelled by the step's title: LegalWork's entries, then the firm's apps.
  expect(html.match(/role="group"/g)).toHaveLength(1);
  expect(html.match(/role="checkbox"/g)).toHaveLength(OFFERED.length + 1);
  expect(html.indexOf("Deadline register")).toBeGreaterThan(html.indexOf(en["apps.builtin.time_tracking"]));
  expect(html).toContain('Deadline register<span class="ml-1.5 text-xs font-normal text-muted-foreground">Your firm</span>');
  expect(html.match(/>Your firm</g)).toHaveLength(1);
  expect(html).toContain("Deadline register, kept for every matter.");
  expect(html).not.toContain("My notes");
  // Unselected: the firm's app and Evaluations.
  expect(html.match(/aria-checked="false"/g)).toHaveLength(2);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(OFFERED.length - 1);
});

test("an entry the firm switched off is not offered", () => {
  // A static render reads the store's initial state.
  const initial = useOrgPolicyStore.getInitialState();
  initial.view = {
    state: "active", orgId: "firm", orgName: "Firm", role: "member", revision: 1, platformURL: null, restored: null,
    entries: { "recorder.allow": { mode: "enforced", value: false, locked: true, released: false } },
  };
  try {
    const html = render([]);
    expect(html).not.toContain(en["apps.builtin.recorder"]);
    expect(html).toContain(en["apps.builtin.evaluations"]);
    expect(html.match(/role="checkbox"/g)).toHaveLength(OFFERED.length - 1);
  } finally { initial.view = null; }
});

test("Continue saves the choice: nothing changes for someone who changes nothing", () => {
  const offered = BUILTIN_APPS.map((entry) => entry.key).filter((key) => key !== "navRecorder");
  const untouched = sidebarChoice(DEFAULT_SHELL_CONFIG, {}, offered, ["deadline-register"]);
  // Choosing here also answers the question asked once after the update.
  expect({ ...DEFAULT_SHELL_CONFIG, ...untouched }).toEqual({ ...DEFAULT_SHELL_CONFIG, sidebarChosen: true, sidebarAppsAsked: true });
  expect(untouched).not.toHaveProperty("navRecorder");

  const saved = { ...DEFAULT_SHELL_CONFIG, navEvaluations: false, ...pinApp(pinApp(DEFAULT_SHELL_CONFIG, "old-firm-app"), "my-notes") };
  const chosen = sidebarChoice(saved, { navCalendar: false, navEvaluations: true, "app:deadline-register": true, "app:old-firm-app": false }, offered, ["deadline-register", "old-firm-app", "intake-form"]);
  expect(chosen.sidebarChosen).toBe(true);
  expect(chosen.navCalendar).toBe(false);
  expect(chosen.navEvaluations).toBe(true);
  expect(chosen.navTasks).toBe(true);
  // A fixed entry is not part of the choice.
  expect(chosen).not.toHaveProperty("navHome");
  // Built-in entries keep their order, the member's own pinned app stays, and a chosen firm app goes to the end.
  expect(chosen.navOrder).toEqual([...DEFAULT_SHELL_CONFIG.navOrder, "app:my-notes", "app:deadline-register"]);
});

test("after the update the question comes once, past onboarding, and offers every app with a page", () => {
  const due = { ready: true, onboardingStage: "done", asked: false, officeAddin: false };
  expect(sidebarSetupDue(due)).toBe(true);
  expect(sidebarSetupDue({ ...due, asked: true })).toBe(false);
  expect(sidebarSetupDue({ ...due, ready: false })).toBe(false);
  expect(sidebarSetupDue({ ...due, onboardingStage: "sidebar" })).toBe(false);
  expect(sidebarSetupDue({ ...due, officeAddin: true })).toBe(false);
  expect(DEFAULT_SHELL_CONFIG.sidebarAppsAsked).toBe(false);

  const tabOnly = { ...app("clause-check", "Clause check", "local"), surfaces: ["project" as const] };
  const offered = [app("deadline-register", "Deadline register", "firm"), app("my-notes", "My notes", "local"), tabOnly].filter(sidebarSetupOffers);
  expect(offered.map((each) => each.id)).toEqual(["deadline-register", "my-notes"]);
});
