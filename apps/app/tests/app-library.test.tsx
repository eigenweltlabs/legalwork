import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AppDraftSchema, AppSummarySchema, FirmAppSchema, type AppDraft, type AppSummary, type FirmApp } from "@legalwork/types/apps";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import en from "../src/i18n/locales/en";
import { AppLibrary } from "../src/react-app/domains/apps/app-library";
import { appsQueryKey, firmAppsQueryKey } from "../src/react-app/domains/apps/app-queries";
import { BUILTIN_APPS } from "../src/react-app/domains/apps/builtin-apps";
import { LibrarySwitch } from "../src/react-app/domains/apps/library-switch";
import { ShellConfigProvider } from "../src/react-app/shell/shell-config";

const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", token: "fixture", hostToken: "fixture-host" });
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 6h16"/></svg>';
const app = (id: string, extra: Partial<AppSummary> = {}): AppSummary => AppSummarySchema.parse({
  id, name: id, description: "", version: "1.0.0", digest: "a".repeat(64), icon: ICON, surfaces: ["page"],
  permissions: { backOffice: { read: [], write: [] }, tasks: "none", calendar: "none" }, data: { objects: [] }, origin: "local",
  registeredAt: "2026-12-01T10:00:00.000Z", health: "ok", issues: [], hub: null, ...extra,
});
const draft = (id: string, extra: Partial<AppDraft> = {}): AppDraft => AppDraftSchema.parse({ ...app(id), workspaceId: "ws_1", ...extra });
const firmApp = (id: string, extra: Partial<FirmApp> = {}): FirmApp => FirmAppSchema.parse({
  hubId: `hub_${id}`, id, description: `${id}, from the firm.`, version: 1, installation: "optional", added: false, installed: false, sharedBy: "Anna Keller", own: false, issues: [], ...extra,
});

// Requests is listed only where the member's firm has it; this fixture is signed in to none.
const SYSTEM = BUILTIN_APPS.filter((entry) => entry.key !== "navRequests");

const KYC = app("kyc-check", { name: "KYC check", description: "Checks a client before the matter opens.", category: "compliance" });
const CONFLICTS = app("conflict-check", { origin: "firm", name: "Conflict check", description: "Finds conflicts across matters.", category: "compliance", hub: { id: "hub_conflict-check", version: 3, digest: null } });
const FIRM = [firmApp("conflict-check", { installed: true, added: true }), firmApp("intake-form")];

function library(path: string, data: { apps?: AppSummary[]; drafts?: AppDraft[]; firm?: FirmApp[] | null }) {
  const cache = new QueryClient();
  cache.setQueryData(appsQueryKey(client.baseUrl), { apps: data.apps ?? [], drafts: data.drafts ?? [] });
  cache.setQueryData(firmAppsQueryKey(client.baseUrl), data.firm === null ? { available: false, apps: [] } : { available: true, apps: data.firm ?? [] });
  try {
    return renderToStaticMarkup(<QueryClientProvider client={cache}><ShellConfigProvider><MemoryRouter initialEntries={[path]}>
      <AppLibrary client={client} workspaceId="project" openBuiltin={{ navCalendar: () => {} }} />
    </MemoryRouter></ShellConfigProvider></QueryClientProvider>);
  } finally { cache.clear(); }
}
/** What the page shows beside the library's own navigation. */
const page = (html: string) => html.slice(html.indexOf("<main"));
const title = (html: string) => /<h1[^>]*>([^<]*)<\/h1>/.exec(html)?.[1];
/** The library's sections marked current; the Apps | Integrations switch above them has its own test. */
const current = (html: string) => [...html.replace(/<nav aria-label="Apps and integrations".*?<\/nav>/, "").matchAll(/<button type="button" aria-current="page"[^>]*>.*?<span class="truncate">([^<]+)<\/span>/g)].map(([, label]) => label);

test("the Firm App Store is what the firm shares: every category, then its apps by category, with no banner and nothing of the member's own", () => {
  const html = library("/apps", { apps: [KYC, CONFLICTS], firm: FIRM });
  expect(current(html)).toEqual(["Firm App Store"]);
  expect(title(html)).toBe("Firm App Store");
  // Categories are part of the store's page, not a section of the sidebar.
  expect(html.slice(0, html.indexOf("<main"))).not.toContain(">Categories<");
  const shown = page(html);
  // No app is put up front: the categories come first, then a shelf for each category that has apps.
  expect(shown).not.toMatch(/<h2[^>]*>intake-form<\/h2>/);
  const shelves = [...shown.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map(([, label]) => label);
  expect(shelves).toEqual(["Categories", "Compliance", "More"]);
  for (const label of ["Intake", "Matters", "Deadlines &amp; tasks", "Documents", "Compliance", "Time &amp; billing", "Clients", "Calculators", "Knowledge", "Firm", "More"]) expect(shown).toContain(`>${label}<`);
  expect(shown).toContain('aria-label="1 app"');
  // One category with apps is still named as its category.
  expect([...page(library("/apps", { firm: [firmApp("intake-form")] })).matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map(([, label]) => label)).toEqual(["Categories", "More"]);
  expect(shown.match(/>See all</g)?.length).toBe(2);
  expect(shown).toContain(">Add<");
  expect(shown).toContain("Conflict check");
  expect(shown).not.toContain("KYC check");
  for (const entry of BUILTIN_APPS) expect(shown).not.toContain(en[entry.descriptionKey as keyof typeof en]);
});

test("without a firm to browse, the library opens on what is installed, and the Firm App Store says why it is empty", () => {
  const html = library("/apps", { apps: [KYC], firm: null });
  expect(current(html)).toEqual(["Installed"]);
  expect(title(html)).toBe("Installed");
  expect(page(html)).toContain("KYC check");
  const discover = page(library("/apps?view=discover", { apps: [KYC], firm: null }));
  expect(discover).toContain("When you are signed in to a firm that publishes apps, you find them here.");
  expect(discover).not.toContain("KYC check");
  const empty = page(library("/apps?view=discover", { apps: [KYC], firm: [] }));
  expect(empty).toContain("Apps your firm publishes appear here for everyone.");
  for (const shown of [discover, empty]) expect([...shown.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map(([, label]) => label)).toEqual(["Categories"]);
});

test("Installed lists what is on this computer in its groups, and not what the firm only offers", () => {
  const html = library("/apps?view=installed", { apps: [KYC, CONFLICTS], drafts: [draft("fee-calculator", { name: "Fee calculator" })], firm: FIRM });
  const shown = page(html);
  const order = ["Waiting to be saved", "Fee calculator", "Made on this computer", "KYC check", "From your firm", "Conflict check"].map((text) => shown.indexOf(text));
  expect(order.every((position) => position >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(shown).not.toContain("intake-form");
  // The preview waits for the member: the section's link says how many do.
  expect(html).toContain('aria-label="1 app is waiting for you"');
});

test("LegalWork's apps stand together in one place, each on a tile of its own colour; the fixed sidebar entries are not among them", () => {
  const shown = page(library("/apps?view=legalwork", { apps: [KYC], firm: FIRM }));
  expect(title(shown)).toBe("LegalWork");
  for (const entry of SYSTEM) expect(shown).toContain(en[entry.descriptionKey as keyof typeof en]);
  for (const label of ["Home", "Workflows", "Back Office"]) expect(shown).not.toContain(`>${label}<`);
  expect(shown).not.toContain("KYC check");
  expect(shown).not.toContain("bg-foreground text-background");
  // No two of them share a colour, and none casts a shadow.
  const fills = shown.match(/background-image:linear-gradient\(#[0-9a-f]{6}, ?#[0-9a-f]{6}\)/g) ?? [];
  expect(fills.length).toBe(SYSTEM.length);
  expect(new Set(fills).size).toBe(SYSTEM.length);
  expect(shown).not.toContain("shadow-");
  // Each row says whether the app is in the sidebar, and switches it.
  // Assistant and Files are the two optional apps pinned initially.
  expect(shown.match(/aria-pressed="true" aria-label="Remove from sidebar"/g)?.length).toBe(2);
  expect(shown.match(/aria-pressed="false" aria-label="Add to sidebar"/g)?.length).toBe(SYSTEM.length - 2);
});

test("a category opens inside the Firm App Store and lists only its own; older Categories links open the same page", () => {
  const html = library("/apps?view=discover&category=compliance", { apps: [KYC, CONFLICTS], firm: FIRM });
  expect(current(html)).toEqual(["Firm App Store"]);
  const compliance = page(html);
  expect(title(compliance)).toBe("Compliance");
  expect(compliance).toContain('aria-label="Back"');
  expect(title(page(library("/apps?view=categories&category=compliance", { apps: [KYC, CONFLICTS], firm: FIRM })))).toBe("Compliance");
  expect(compliance).toContain("Conflict check");
  expect(compliance).not.toContain("intake-form");
  expect(compliance).not.toContain("KYC check");
  expect(page(library("/apps?view=discover&category=billing", { firm: FIRM }))).toContain("Your firm has not published an app in this category yet.");
});

test("an app opens on a page inside the library: no dialog, and its questions are asked on the page", () => {
  const html = library("/apps?view=installed&app=local:kyc-check", { apps: [KYC, CONFLICTS], firm: FIRM });
  const shown = page(html);
  expect(title(shown)).toBe("KYC check");
  expect(shown).toContain('aria-label="Back"');
  expect(shown).toContain("Checks a client before the matter opens.");
  for (const action of ["Open", "Add to sidebar", "Publish", "Remove"]) expect(shown).toContain(`${action}</button>`);
  // A saved app is the library's, kept apart from every project: no folder to show.
  expect(shown).not.toMatch(/\/Users\/|Projects\/|Apps\/kyc-check/);
  expect(html).not.toContain('role="dialog"');
  expect(html).not.toContain('role="alertdialog"');
  expect(html).not.toContain('aria-haspopup');
  // No section of the library is the current one while an app's page is open.
  expect(current(html)).toEqual([]);
  // One of LegalWork's own has a page too; an app that is gone falls back to the section.
  expect(title(page(library("/apps?view=legalwork&app=builtin:navCalendar", {})))).toBe("Calendar");
  expect(title(page(library("/apps?view=installed&app=local:gone", { apps: [KYC] })))).toBe("Installed");
});

test("an app's page says what the app may touch: Back Office objects, tasks, the calendar and the internet, and nothing where it asks for nothing", () => {
  const access = (html: string) => {
    const section = /<h2[^>]*>Access<\/h2>([\s\S]*?)<\/section>/.exec(html)?.[1];
    return section === undefined ? null : [...section.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g)].map(([, label, value]) => [label, (value ?? "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|").replace(/^\||\|$/g, "")]);
  };
  const open = (permissions: Omit<AppSummary["permissions"], "internet"> & { internet?: boolean }) =>
    page(library("/apps?view=installed&app=local:deadline-tracker", { apps: [app("deadline-tracker", { name: "Deadline tracker", category: "deadlines", permissions: { internet: false, ...permissions } })] }));
  const facts = (html: string) => html.slice(0, html.indexOf("<section"));

  expect(access(open({ backOffice: { read: ["matters"], write: ["people"] }, tasks: "write", calendar: "write" }))).toEqual([
    ["Back Office", "Creates and changes: people|Reads: matters"],
    ["Tasks", "Reads, creates and changes your tasks"],
    ["Calendar", "Reads your calendar and adds, changes and removes entries and deadlines"],
  ]);
  expect(access(open({ backOffice: { read: [], write: [] }, tasks: "read", calendar: "read" }))).toEqual([
    ["Tasks", "Reads your tasks"],
    ["Calendar", "Reads your calendar"],
  ]);
  expect(access(open({ backOffice: { read: ["matters"], write: [] }, tasks: "none", calendar: "none" }))).toEqual([["Back Office", "Reads: matters"]]);
  // An app that only calculates asks for nothing, and its page has no such section.
  const nothing = open({ backOffice: { read: [], write: [] }, tasks: "none", calendar: "none" });
  expect(access(nothing)).toBeNull();
  expect(facts(nothing)).not.toContain(">Internet<");
  // Reading the project's details shows under Access.
  expect(access(open({ backOffice: { read: [], write: [] }, tasks: "none", calendar: "none", project: "read", internet: false }))).toEqual([
    ["Project", "Reads what you filled in about the project it is open in, such as the matter number, court and client"],
  ]);
  // Internet access shows among the facts at the top, and what it means under Access.
  const online = open({ backOffice: { read: [], write: [] }, tasks: "none", calendar: "none", project: "none", internet: true });
  expect(access(online)).toEqual([["Internet", "Loads data from the internet and can send data from the app there"]]);
  expect(facts(online)).toMatch(/>Internet<\/dt>[\s\S]*?<svg[\s\S]*?>Has access<\/dd>/);
});

test("the member names their own apps on the app's page: the saved ones and the previews, never the firm's or LegalWork's own", () => {
  const rename = 'aria-label="Rename"';
  const own = page(library("/apps?view=installed&app=local:kyc-check", { apps: [KYC, CONFLICTS], firm: FIRM }));
  // Beside the name, where the member looks for it; the field opens in its place, with no dialog.
  expect(own).toMatch(/<h1[^>]*>KYC check<\/h1><button[^>]*aria-label="Rename"/);
  expect(own).not.toContain('role="dialog"');
  const preview = page(library("/apps?view=installed&app=preview:intake", { drafts: [draft("intake", { name: "Intake" })] }));
  expect([title(preview), preview.includes(rename)]).toEqual(["Intake", true]);
  const firm = page(library("/apps?view=installed&app=firm:hub_conflict-check", { apps: [KYC, CONFLICTS], firm: FIRM }));
  expect([title(firm), firm.includes(rename)]).toEqual(["Conflict check", false]);
  const builtin = page(library("/apps?view=legalwork&app=builtin:navCalendar", {}));
  expect([title(builtin), builtin.includes(rename)]).toEqual(["Calendar", false]);
});

test("the member's own app says whether the Firm App Store has the version saved here, and offers Republish once it does not", () => {
  const published = { id: "hub_kyc-check", version: 2, digest: "a".repeat(64) };
  const section = (apps: AppSummary[]) => {
    const html = page(library("/apps?view=installed&app=local:kyc-check", { apps, firm: FIRM }));
    return html.slice(html.indexOf(">Firm App Store</h2>"));
  };
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(?:<svg[^>]*>.*?<\/svg>)?([^<]+)<\/button>/g)].map(([, label]) => label);
  // Not published: Publish.
  expect(section([KYC])).toContain("Only in your App library.");
  expect(buttons(section([KYC]))).toEqual(["Publish", "Remove"]);
  // Published as saved: nothing to republish.
  const current = section([{ ...KYC, hub: published }]);
  expect(current).toContain("Published. Everyone in your firm can add version 1.0.0.");
  expect(buttons(current)).toEqual(["Unpublish", "Remove"]);
  // Saved again since: Republish, and the Installed list says so.
  const changed = { ...KYC, version: "1.1.0", digest: "b".repeat(64), hub: published };
  expect(section([changed])).toContain("Republish to give your firm version 1.1.0.");
  expect(buttons(section([changed]))).toEqual(["Republish", "Unpublish", "Remove"]);
  expect(page(library("/apps?view=installed", { apps: [changed], firm: FIRM }))).toContain("Changes not published");
  // Published from elsewhere, or before LegalWork knew what it published: Republish is offered, not urged.
  expect(buttons(section([{ ...KYC, hub: { ...published, digest: null } }]))).toEqual(["Republish", "Unpublish", "Remove"]);
  expect(page(library("/apps?view=installed", { apps: [{ ...KYC, hub: { ...published, digest: null } }], firm: FIRM }))).not.toContain("Changes not published");
  // Without a firm to publish to, there is nothing to say about it.
  expect(page(library("/apps?view=installed&app=local:kyc-check", { apps: [KYC], firm: null }))).not.toContain("Firm App Store</h2>");
});

test("Apps and Integrations are one switch apart, from either side", () => {
  const switchIn = (html: string) => /<nav aria-label="Apps and integrations"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? "";
  const selected = (html: string) => [...switchIn(html).matchAll(/<button type="button"( aria-current="page")?[^>]*>([^<]+)<\/button>/g)].map(([, current, label]) => `${label}${current ? " (here)" : ""}`);
  expect(selected(library("/apps", { apps: [KYC], firm: FIRM }))).toEqual(["Apps (here)", "Integrations"]);
  const integrations = renderToStaticMarkup(<MemoryRouter><LibrarySwitch current="integrations" /></MemoryRouter>);
  expect(selected(integrations)).toEqual(["Apps", "Integrations (here)"]);
});
