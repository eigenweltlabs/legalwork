import { describe, expect, test } from "bun:test";
import { AppDraftSchema, AppSummarySchema, FirmAppSchema, type AppDraft, type AppSummary, type FirmApp } from "@legalwork/types/apps";

import { appTileHue } from "../src/react-app/domains/apps/app-icon";
import { BUILTIN_CATEGORIES, categoriesOf, featuredItem, itemApp, matchesSearch, storeItems } from "../src/react-app/domains/apps/app-store";

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 6h16"/></svg>';
const app = (id: string, extra: Partial<AppSummary> = {}): AppSummary => AppSummarySchema.parse({
  id, name: id, description: "", version: "1.0.0", digest: "a".repeat(64), icon: ICON, surfaces: ["page"],
  permissions: { backOffice: { read: [], write: [] } }, data: { objects: [] }, origin: "local", sourcePath: null,
  registeredAt: "2026-12-01T10:00:00.000Z", health: "ok", issues: [], hub: null, ...extra,
});
const draft = (id: string, extra: Partial<AppDraft> = {}): AppDraft => AppDraftSchema.parse({ ...app(id), workspaceId: "ws_1", ...extra });
const firm = (id: string, extra: Partial<FirmApp> = {}): FirmApp => FirmAppSchema.parse({
  hubId: `hub_${id}`, id, description: "From the firm", version: 1, installation: "optional", added: false, installed: false, sharedBy: "A colleague", own: false, issues: [], ...extra,
});
const builtin = [
  { key: "navCalendar" as const, labelKey: "x", descriptionKey: "y", name: "Calendar", description: "Deadlines and appointments at a glance." },
  { key: "navWikis" as const, labelKey: "x", descriptionKey: "y", name: "Wiki", description: "Your firm's knowledge, written down." },
];

describe("what the App library shows", () => {
  test("one list: the member's previews and apps, their firm's, and LegalWork's own, each with a category", () => {
    const kyc = app("kyc-check", { category: "compliance", name: "KYC check" });
    const shared = app("conflict-check", { origin: "firm", category: "compliance", name: "Conflict check", hub: { id: "hub_conflict-check", version: 3 } });
    const items = storeItems({
      apps: [kyc, shared],
      drafts: [draft("kyc-check", { version: "1.1.0" }), draft("fee-calculator", { category: "calculators", name: "Fee calculator" })],
      firm: [firm("conflict-check", { installed: true, added: true }), firm("intake-form")],
      builtin,
    });
    expect(items.map((item) => [item.kind, item.key, item.name, item.category])).toEqual([
      ["preview", "preview:fee-calculator", "Fee calculator", "calculators"],
      ["local", "local:kyc-check", "KYC check", "compliance"],
      // What this computer registered of a firm app names it; one it has not registered goes by its ID.
      ["firm", "firm:hub_conflict-check", "Conflict check", "compliance"],
      ["firm", "firm:hub_intake-form", "intake-form", "other"],
      ["builtin", "builtin:navCalendar", "Calendar", "deadlines"],
      ["builtin", "builtin:navWikis", "Wiki", "knowledge"],
    ]);
    // A change to a saved app rides on the app, not beside it.
    const local = items.find((item) => item.kind === "local");
    expect(local?.kind === "local" ? local.draft?.version : null).toBe("1.1.0");
    expect(items.map((item) => itemApp(item)?.id ?? null)).toEqual(["fee-calculator", "kyc-check", "conflict-check", null, null, null]);
    // The firm's copy of an app is listed once, under the firm.
    expect(items.filter((item) => item.name === "Conflict check")).toHaveLength(1);
    // Only the categories that have something, in the contract's order.
    expect(categoriesOf(items)).toEqual(["deadlines", "compliance", "calculators", "knowledge", "other"]);
  });

  test("every built-in page has a category", () => {
    expect(Object.keys(BUILTIN_CATEGORIES).sort()).toEqual([
      "navAssistant", "navBackOffice", "navCalendar", "navEvaluations", "navHome", "navProjects", "navRecorder", "navRequests", "navScheduled", "navTasks", "navTimeTracking", "navWikis", "navWorkflows",
    ]);
  });

  test("search looks at name and description, whatever the case or the accents", () => {
    const item = { name: "Fristenübersicht", description: "Gerichtliche Fristen je Mandat" };
    expect(matchesSearch(item, "fristen mandat")).toBe(true);
    expect(matchesSearch(item, "FRISTENUBERSICHT")).toBe(true);
    expect(matchesSearch(item, "fristen rechnung")).toBe(false);
    expect(matchesSearch(item, "  ")).toBe(true);
  });

  test("up front: a new app waiting to be saved, then a changed one, then the newest, then what the firm offers", () => {
    const older = app("older", { registeredAt: "2026-11-01T10:00:00.000Z" });
    const newer = app("newer", { registeredAt: "2026-12-03T10:00:00.000Z" });
    const pick = (input: Parameters<typeof storeItems>[0]) => featuredItem(storeItems(input))?.key ?? null;
    expect(pick({ apps: [older, newer], drafts: [draft("brand-new"), draft("older")], firm: [firm("offer")], builtin })).toBe("preview:brand-new");
    expect(pick({ apps: [older, newer], drafts: [draft("older")], firm: [firm("offer")], builtin })).toBe("local:older");
    expect(pick({ apps: [older, newer], drafts: [], firm: [firm("offer")], builtin })).toBe("local:newer");
    expect(pick({ apps: [], drafts: [], firm: [firm("added", { added: true, installed: true }), firm("offer")], builtin })).toBe("firm:hub_offer");
    // LegalWork's own pages are never put up front: with nothing else, the library invites the first app.
    expect(pick({ apps: [], drafts: [], firm: [], builtin })).toBeNull();
  });

  test("an app keeps the colour of its tile", () => {
    expect(appTileHue("kyc-check")).toBe(appTileHue("kyc-check"));
    expect(new Set(["kyc-check", "fee-calculator", "deadline-tracker", "matter-intake", "conflict-check", "time-sheet"].map(appTileHue)).size).toBeGreaterThan(2);
  });
});
