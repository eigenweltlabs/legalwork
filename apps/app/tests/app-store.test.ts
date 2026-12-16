import { describe, expect, test } from "bun:test";
import { AppDraftSchema, AppSummarySchema, FirmAppSchema, type AppDraft, type AppSummary, type FirmApp } from "@legalwork/types/apps";

import { appTileColor } from "../src/react-app/domains/apps/app-icon";
import { categoryCounts, firmStore, installedApps, itemApp, matchesSearch, needsAttention, searchable, storeItems } from "../src/react-app/domains/apps/app-store";

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 6h16"/></svg>';
const app = (id: string, extra: Partial<AppSummary> = {}): AppSummary => AppSummarySchema.parse({
  id, name: id, description: "", version: "1.0.0", digest: "a".repeat(64), icon: ICON, surfaces: ["page"],
  permissions: { backOffice: { read: [], write: [] }, tasks: "none", calendar: "none" }, data: { objects: [] }, origin: "local",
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
  const kyc = app("kyc-check", { category: "compliance", name: "KYC check" });
  const notes = app("my-notes", { name: "My notes", hub: { id: "hub_my-notes", version: 2, digest: "a".repeat(64) } });
  const shared = app("conflict-check", { origin: "firm", category: "compliance", name: "Conflict check", hub: { id: "hub_conflict-check", version: 3, digest: null } });
  const items = storeItems({
    apps: [kyc, notes, shared],
    drafts: [draft("kyc-check", { version: "1.1.0" }), draft("fee-calculator", { category: "calculators", name: "Fee calculator" })],
    firm: [firm("conflict-check", { installed: true, added: true }), firm("intake-form"), firm("my-notes", { installed: true, own: true, sharedBy: "You" })],
    builtin,
  });

  test("one list: the member's previews and apps, their firm's, and LegalWork's own", () => {
    expect(items.map((item) => [item.kind, item.key, item.name])).toEqual([
      ["preview", "preview:fee-calculator", "Fee calculator"],
      ["local", "local:kyc-check", "KYC check"],
      ["local", "local:my-notes", "My notes"],
      // What this computer registered of a firm app names it; one it has not registered goes by its ID.
      ["firm", "firm:hub_conflict-check", "Conflict check"],
      ["firm", "firm:hub_intake-form", "intake-form"],
      ["firm", "firm:hub_my-notes", "My notes"],
      ["builtin", "builtin:navCalendar", "Calendar"],
      ["builtin", "builtin:navWikis", "Wiki"],
    ]);
    // A change to a saved app rides on the app, not beside it.
    const local = items.find((item) => item.kind === "local");
    expect(local?.kind === "local" ? local.draft?.version : null).toBe("1.1.0");
    expect(items.map((item) => itemApp(item)?.id ?? null)).toEqual(["fee-calculator", "kyc-check", "my-notes", "conflict-check", null, "my-notes", null, null]);
    // LegalWork's own apps are not sorted into categories: they stand together.
    expect(items.filter((item) => item.kind === "builtin").every((item) => !("category" in item))).toBe(true);
  });

  test("the store is what the firm shares, and nothing else", () => {
    const store = firmStore(items);
    expect(store.map((item) => item.key)).toEqual(["firm:hub_conflict-check", "firm:hub_intake-form", "firm:hub_my-notes"]);
    // Every category of the contract, in its order, with how many of the firm's apps it has.
    expect(categoryCounts(store).filter((each) => each.count > 0)).toEqual([{ category: "compliance", count: 1 }, { category: "other", count: 2 }]);
    expect(categoryCounts([]).map((each) => each.count)).toEqual(new Array(11).fill(0));
  });

  test("installed is what is on this computer: previews, the apps made here, and the firm's apps it has", () => {
    const installed = installedApps(items);
    expect(installed.previews.map((item) => item.key)).toEqual(["preview:fee-calculator"]);
    // An app the member shared is theirs: it is listed among the ones made here, not again as the firm's.
    expect(installed.mine.map((item) => item.key)).toEqual(["local:kyc-check", "local:my-notes"]);
    expect(installed.firm.map((item) => item.key)).toEqual(["firm:hub_conflict-check"]);
    // What the firm only offers is in the store, not on this computer.
    expect([...installed.previews, ...installed.mine, ...installed.firm].map((item) => item.key)).not.toContain("firm:hub_intake-form");
    expect(items.filter(needsAttention).map((item) => item.key)).toEqual(["preview:fee-calculator", "local:kyc-check"]);
    expect(needsAttention(storeItems({ apps: [app("broken", { health: "failing" })], drafts: [], firm: [], builtin: [] })[0]!)).toBe(true);
    // Saved since it was published: the firm does not have it yet, which the member can change with Republish.
    const published = { id: "hub_my-notes", version: 2, digest: "b".repeat(64) };
    expect(needsAttention(storeItems({ apps: [app("my-notes", { digest: "b".repeat(64), hub: published })], drafts: [], firm: [], builtin: [] })[0]!)).toBe(false);
    expect(needsAttention(storeItems({ apps: [app("my-notes", { digest: "c".repeat(64), hub: published })], drafts: [], firm: [], builtin: [] })[0]!)).toBe(true);
    expect(needsAttention(storeItems({ apps: [app("my-notes", { digest: "c".repeat(64), hub: { ...published, digest: null } })], drafts: [], firm: [], builtin: [] })[0]!)).toBe(false);
    // The search finds a shared app once.
    expect(searchable(items).filter((item) => item.name === "My notes").map((item) => item.kind)).toEqual(["local"]);
  });

  test("search looks at name and description, whatever the case or the accents", () => {
    const item = { name: "Fristenübersicht", description: "Gerichtliche Fristen je Mandat" };
    expect(matchesSearch(item, "fristen mandat")).toBe(true);
    expect(matchesSearch(item, "FRISTENUBERSICHT")).toBe(true);
    expect(matchesSearch(item, "fristen rechnung")).toBe(false);
    expect(matchesSearch(item, "  ")).toBe(true);
  });

  test("an app keeps the colour of its tile", () => {
    expect(appTileColor("kyc-check")).toBe(appTileColor("kyc-check"));
    const picked = new Set(["kyc-check", "fee-calculator", "deadline-tracker", "matter-intake", "conflict-check", "time-sheet"].map(appTileColor));
    expect(picked.size).toBeGreaterThan(2);
    // White and grey are for LegalWork to give, never drawn for an app.
    expect(picked.has("white") || picked.has("gray")).toBe(false);
  });
});
