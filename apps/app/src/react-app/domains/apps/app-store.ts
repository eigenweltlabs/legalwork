import { APP_CATEGORIES, type AppCategory, type AppDraft, type AppSummary, type FirmApp } from "@legalwork/types/apps";

import type { ShellNavKey } from "../../shell/shell-config";
import type { BuiltinApp } from "./builtin-apps";

// What the App library shows, as one list of things with a name, a category
// and where they come from: the member's own apps and previews, their firm's
// apps, and LegalWork's own pages. The page lays them out; this decides what
// there is to lay out.

/** Where LegalWork's own pages belong among the categories apps are sorted by. */
export const BUILTIN_CATEGORIES: Record<ShellNavKey, AppCategory> = {
  navHome: "other",
  navAssistant: "knowledge",
  navProjects: "matters",
  navCalendar: "deadlines",
  navTasks: "deadlines",
  navScheduled: "firm",
  navWorkflows: "documents",
  navRecorder: "documents",
  navWikis: "knowledge",
  navEvaluations: "knowledge",
  navTimeTracking: "billing",
  navBackOffice: "firm",
  navRequests: "clients",
};

type Common = { key: string; name: string; description: string; category: AppCategory };

export type StoreItem =
  /** An app in the member's library; `draft` is a change to it they have not saved yet. */
  | (Common & { kind: "local"; app: AppSummary; draft: AppDraft | null })
  /** A new app an agent built that was never saved. */
  | (Common & { kind: "preview"; draft: AppDraft })
  /** An app the firm shares; `app` is what this computer registered of it. */
  | (Common & { kind: "firm"; firm: FirmApp; app: AppSummary | null })
  | (Common & { kind: "builtin"; builtin: BuiltinApp });

export type StoreSource = StoreItem["kind"];

export function storeItems(input: {
  apps: readonly AppSummary[];
  drafts: readonly AppDraft[];
  firm: readonly FirmApp[];
  builtin: readonly (BuiltinApp & { name: string; description: string })[];
}): StoreItem[] {
  const local = input.apps.filter((app) => app.origin === "local");
  return [
    ...input.drafts.filter((draft) => !input.apps.some((app) => app.id === draft.id)).map((draft): StoreItem => ({
      kind: "preview", key: `preview:${draft.id}`, name: draft.name, description: draft.description, category: draft.category, draft,
    })),
    ...local.map((app): StoreItem => ({
      kind: "local", key: `local:${app.id}`, name: app.name, description: app.description, category: app.category, app,
      draft: input.drafts.find((draft) => draft.id === app.id) ?? null,
    })),
    ...input.firm.map((firm): StoreItem => {
      const app = firm.installed ? input.apps.find((candidate) => candidate.hub?.id === firm.hubId) ?? null : null;
      return { kind: "firm", key: `firm:${firm.hubId}`, name: app?.name ?? firm.id, description: app?.description || firm.description, category: app?.category ?? "other", firm, app };
    }),
    ...input.builtin.map((builtin): StoreItem => ({
      kind: "builtin", key: `builtin:${builtin.key}`, name: builtin.name, description: builtin.description, category: BUILTIN_CATEGORIES[builtin.key], builtin,
    })),
  ];
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}+/gu, "").toLocaleLowerCase();

/** Every word of the search is in the item's name or description. */
export function matchesSearch(item: Pick<StoreItem, "name" | "description">, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const text = fold(`${item.name} ${item.description}`);
  return words.every((word) => text.includes(word));
}

/** The categories that have something in them, in the contract's order. */
export function categoriesOf(items: readonly StoreItem[]): AppCategory[] {
  return APP_CATEGORIES.filter((category) => items.some((item) => item.category === category));
}

/**
 * What the library puts up front: a new app waiting to be saved, else the
 * member's newest app, else something their firm offers that they have not
 * added. Null when there is nothing of their own or their firm's to show.
 */
export function featuredItem(items: readonly StoreItem[]): StoreItem | null {
  const newest = (left: string, right: string) => right.localeCompare(left);
  const previews = items.filter((item) => item.kind === "preview").sort((a, b) => newest(a.draft.registeredAt, b.draft.registeredAt));
  if (previews[0]) return previews[0];
  const changed = items.filter((item) => item.kind === "local" && item.draft !== null);
  if (changed[0]) return changed[0];
  const mine = items.filter((item) => item.kind === "local").sort((a, b) => newest(a.app.registeredAt, b.app.registeredAt));
  if (mine[0]) return mine[0];
  return items.find((item) => item.kind === "firm" && item.firm.installation === "optional" && !item.firm.added) ?? items.find((item) => item.kind === "firm") ?? null;
}

/** The app an item stands for on this computer, where there is one: what has an icon, a page and a place in the sidebar. */
export function itemApp(item: StoreItem): AppSummary | null {
  return item.kind === "local" ? item.app : item.kind === "preview" ? item.draft : item.kind === "firm" ? item.app : null;
}
