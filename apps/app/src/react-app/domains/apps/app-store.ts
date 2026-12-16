import { APP_CATEGORIES, publication, type AppCategory, type AppDraft, type AppSummary, type FirmApp } from "@legalwork/types/apps";

import type { BuiltinApp } from "./builtin-apps";

// What the App library shows, as one list of things with a name and where
// they come from. The firm's apps are the store; what is on this computer is
// installed; LegalWork's own apps stand together. The page lays them out; this
// decides what there is to lay out, and where each thing belongs.

type Common = { key: string; name: string; description: string };
type Sorted = Common & { category: AppCategory };

export type StoreItem =
  /** An app made on this computer; `draft` is a change to it the member has not saved yet. */
  | (Sorted & { kind: "local"; app: AppSummary; draft: AppDraft | null })
  /** A new app an agent built that was never saved. */
  | (Sorted & { kind: "preview"; draft: AppDraft })
  /** An app the firm publishes; `app` is what this computer installed of it. */
  | (Sorted & { kind: "firm"; firm: FirmApp; app: AppSummary | null })
  /** One of LegalWork's own apps. They are not sorted into categories: they stand together. */
  | (Common & { kind: "builtin"; builtin: BuiltinApp });

export type FirmItem = Extract<StoreItem, { kind: "firm" }>;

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
      kind: "builtin", key: `builtin:${builtin.key}`, name: builtin.name, description: builtin.description, builtin,
    })),
  ];
}

/** The store: what the firm shares, as the firm lists it. */
export function firmStore(items: readonly StoreItem[]): FirmItem[] {
  return items.filter((item) => item.kind === "firm");
}

/**
 * What is on this computer, in three groups: new apps waiting to be saved,
 * the apps made here, and the firm's apps this computer installed. An app the
 * member shared is theirs: it is listed among the ones made here.
 */
export function installedApps(items: readonly StoreItem[]): { previews: StoreItem[]; mine: StoreItem[]; firm: StoreItem[] } {
  return {
    previews: items.filter((item) => item.kind === "preview"),
    mine: items.filter((item) => item.kind === "local"),
    firm: items.filter((item) => item.kind === "firm" && item.firm.installed && !item.firm.own),
  };
}

/** Waiting for the member: a preview to save, a change to save, or an app that fails. */
export function needsAttention(item: StoreItem): boolean {
  return item.kind === "preview" || (item.kind === "local" && (item.draft !== null || item.app.health === "failing" || publication(item.app) === "changed"));
}

/** Everything the search looks through. An app the member shared is found once, as theirs. */
export function searchable(items: readonly StoreItem[]): StoreItem[] {
  return items.filter((item) => !(item.kind === "firm" && item.firm.own));
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}+/gu, "").toLocaleLowerCase();

/** Every word of the search is in the item's name or description. */
export function matchesSearch(item: Pick<StoreItem, "name" | "description">, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const text = fold(`${item.name} ${item.description}`);
  return words.every((word) => text.includes(word));
}

/** How many of the store's apps each category has, for every category of the contract in its order. */
export function categoryCounts(store: readonly FirmItem[]): { category: AppCategory; count: number }[] {
  return APP_CATEGORIES.map((category) => ({ category, count: store.filter((item) => item.category === category).length }));
}

/** The app an item stands for on this computer, where there is one: what has an icon, a page and a place in the sidebar. */
export function itemApp(item: StoreItem): AppSummary | null {
  return item.kind === "local" ? item.app : item.kind === "preview" ? item.draft : item.kind === "firm" ? item.app : null;
}
