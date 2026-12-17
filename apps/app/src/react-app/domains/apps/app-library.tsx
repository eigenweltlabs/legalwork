import { useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AppWindow, ArrowDownToLine, BookOpen, Briefcase, Building2, Calculator, CalendarClock, Check, ChevronRight, ClipboardList, FileText,
  Globe, KeyRound, LayoutGrid, Loader2, Pencil, Plus, Receipt, Search, Shapes, ShieldCheck, Sparkles, Star, Trash2, Undo2, Upload, Users, type LucideIcon,
} from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { APP_CATEGORIES, APP_NAME_MAX, publication, type AppCategory, type AppDraft, type AppSecretState, type AppSummary } from "@legalwork/types/apps";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { isAppPinned, pinApp, unpinApp, useShellConfig } from "../../shell/shell-config";
import { AppTile, GlyphTile, appTileColor, appTileStops, type AppTileColor, type AppTileSize } from "./app-icon";
import { BuiltinAppIcon } from "./app-picker";
import { refreshApps, useAppMutations, useAppSecretMutations, useAppSecrets, useApps, useFirmApps } from "./app-queries";
import { AppIssueList } from "./app-states";
import { categoryCounts, firmStore, installedApps, itemApp, matchesSearch, needsAttention, searchable, storeItems, type FirmItem, type StoreItem } from "./app-store";
import { BUILTIN_APPS, useUnavailableBuiltinApps, type BuiltinAppKey } from "./builtin-apps";
import { LibraryBack, LibraryFrame, LibraryGroup, LibraryLink, LibrarySearch, LibraryTitle } from "./library-frame";

const failed = (error: Error) => toast.error(t("apps.action_failed"), { description: error.message });

/** How each of LegalWork's own apps opens: what its button in the navigation rail does. */
export type BuiltinAppOpeners = Partial<Record<BuiltinAppKey, () => void>>;

const CATEGORY_ICONS: Record<AppCategory, LucideIcon> = {
  intake: ClipboardList, matters: Briefcase, deadlines: CalendarClock, documents: FileText, compliance: ShieldCheck, billing: Receipt,
  clients: Users, calculators: Calculator, knowledge: BookOpen, firm: Building2, other: LayoutGrid,
};
/** Each category's colour, and each of LegalWork's own apps': chosen, as a system app's icon is, and not drawn by lot. */
const CATEGORY_COLORS: Record<AppCategory, AppTileColor> = {
  intake: "pink", matters: "indigo", deadlines: "red", documents: "blue", compliance: "green", billing: "mint",
  clients: "teal", calculators: "orange", knowledge: "yellow", firm: "purple", other: "gray",
};
const BUILTIN_COLORS: Record<BuiltinAppKey, AppTileColor> = {
  navProjects: "mint", navScheduled: "yellow", navAssistant: "white", navFiles: "indigo", navCalendar: "red", navTasks: "blue", navRecorder: "pink", navWikis: "orange",
  navEvaluations: "purple", navTimeTracking: "teal", navRequests: "green",
};
const CATEGORY_LABELS: Record<AppCategory, () => string> = {
  intake: () => t("apps.category.intake"),
  matters: () => t("apps.category.matters"),
  deadlines: () => t("apps.category.deadlines"),
  documents: () => t("apps.category.documents"),
  compliance: () => t("apps.category.compliance"),
  billing: () => t("apps.category.billing"),
  clients: () => t("apps.category.clients"),
  calculators: () => t("apps.category.calculators"),
  knowledge: () => t("apps.category.knowledge"),
  firm: () => t("apps.category.firm"),
  other: () => t("apps.category.other"),
};
const categoryLabel = (category: AppCategory) => CATEGORY_LABELS[category]();

/** The library's sections: the firm's store to browse, and what is on this computer. */
const VIEWS = ["discover", "installed", "legalwork"] as const;
type View = (typeof VIEWS)[number];

/** What the library can do with an item; rows, the featured app and an app's own page all act through this. */
type StoreActions = {
  client: LegalworkServerClient | null;
  assistantIcon?: AssistantIcon;
  open: (item: StoreItem) => (() => void) | null;
  show: (item: StoreItem) => void;
  busy: (item: StoreItem) => boolean;
  save: (draft: AppDraft) => void;
  discard: (draft: AppDraft) => void;
  setAdded: (item: FirmItem, added: boolean) => void;
  /** Publishes the app, with the values of the secrets named. */
  publish: (app: AppSummary, secrets: string[]) => void;
  unpublish: (app: AppSummary) => void;
  remove: (app: AppSummary) => void;
  /** The member's own name for their app or preview. */
  rename: (app: Pick<AppSummary, "id">, name: string) => void;
  /** The name being given to the item right now, until the library shows it. */
  renaming: (item: StoreItem) => string | null;
  canPublish: boolean;
};

/**
 * Laid out like an app store, with its sections down the side. The store is
 * what the firm shares: Discover puts one app up front and shelves the rest,
 * Categories sorts them by what they are for. Installed is what is on this
 * computer, and LegalWork's own apps stand together in one place. An app's
 * row opens its page inside the library; nothing opens over it.
 */
export function AppLibrary({ client, workspaceId, assistantIcon, openBuiltin }: {
  client: LegalworkServerClient | null;
  /** The project the window is in: what the member may use there decides which of LegalWork's own apps are listed. */
  workspaceId: string;
  assistantIcon?: AssistantIcon;
  openBuiltin: BuiltinAppOpeners;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const { config, update } = useShellConfig();
  const { apps, drafts, isLoading, error } = useApps(client);
  const firm = useFirmApps(client);
  const unavailable = useUnavailableBuiltinApps(client, workspaceId);
  const { remove, rename, share, unshare, saveDraft, discardDraft, setFirmAppAdded } = useAppMutations(client);
  const [query, setQuery] = useState("");

  const items = useMemo(() => storeItems({
    apps, drafts, firm: firm.available ? firm.apps : [],
    builtin: BUILTIN_APPS.filter((app) => !unavailable[app.key]).map((app) => ({ ...app, name: t(app.labelKey), description: t(app.descriptionKey) })),
  }), [apps, drafts, firm.available, firm.apps, unavailable]);
  const store = firmStore(items);
  const installed = installedApps(items);
  const system = items.filter((item) => item.kind === "builtin");
  const waiting = [...installed.previews, ...installed.mine].filter(needsAttention).length;

  // Where the member is, kept in the address so Back and Forward walk through it.
  // Without a firm to browse, the library opens on what is installed.
  const view: View | null = VIEWS.find((each) => each === params.get("view")) ?? (firm.isLoading ? null : firm.available ? "discover" : "installed");
  const category = APP_CATEGORIES.find((each) => each === params.get("category")) ?? null;
  const shown = items.find((item) => item.key === params.get("app")) ?? null;
  const searching = query.trim() !== "";
  const go = (next: { view: View; category?: AppCategory; app?: string }, replace = false) => {
    const search = new URLSearchParams({ view: next.view });
    if (next.category) search.set("category", next.category);
    if (next.app) search.set("app", next.app);
    setParams(search, { replace });
  };
  const showView = (next: View) => { setQuery(""); go({ view: next }); };
  const closeItem = (replace = false) => go({ view: view ?? "installed", category: category ?? undefined }, replace);
  const search = (text: string) => {
    setQuery(text);
    // Typing looks through everything again, whatever page was open.
    if (shown) closeItem(true);
  };

  const actions: StoreActions = {
    client,
    assistantIcon,
    open: (item) => {
      if (item.kind === "builtin") return openBuiltin[item.builtin.key] ?? null;
      const app = item.kind === "preview" ? null : itemApp(item);
      return app?.surfaces.includes("page") ? () => navigate(`/apps/${encodeURIComponent(app.id)}`) : null;
    },
    show: (item) => go({ view: view ?? "installed", category: category ?? undefined, app: item.key }),
    busy: (item) => (item.kind === "firm" ? setFirmAppAdded.isPending && setFirmAppAdded.variables?.hubId === item.firm.hubId
      : item.kind === "preview" || item.kind === "local" ? (saveDraft.isPending && saveDraft.variables === (item.draft?.id ?? "")) || (discardDraft.isPending && discardDraft.variables === (item.draft?.id ?? ""))
        || (rename.isPending && rename.variables?.id === (item.kind === "local" ? item.app.id : item.draft.id))
        || (item.kind === "local" && ((share.isPending && share.variables?.id === item.app.id) || (unshare.isPending && unshare.variables === item.app.id) || (remove.isPending && remove.variables === item.app.id))) : false),
    save: (draft) => saveDraft.mutate(draft.id, { onSuccess: () => toast.success(t("apps.preview.saved", { name: draft.name })), onError: failed }),
    discard: (draft) => discardDraft.mutate(draft.id, { onSuccess: () => toast(t("apps.preview.discarded")), onError: failed }),
    setAdded: (item, added) => setFirmAppAdded.mutate({ hubId: item.firm.hubId, added }, { onError: failed }),
    publish: (app, secrets) => share.mutate({ id: app.id, secrets }, { onSuccess: () => toast.success(t(app.hub ? "apps.republish_done" : "apps.publish_done", { name: app.name })), onError: failed }),
    unpublish: (app) => unshare.mutate(app.id, { onSuccess: () => toast.success(t("apps.unpublish_done", { name: app.name })), onError: failed }),
    remove: (app) => remove.mutate(app.id, {
      onSuccess: () => {
        update(unpinApp(config, app.id));
        closeItem(true);
        toast.success(t("apps.remove_done", { name: app.name }));
      },
      onError: failed,
    }),
    rename: (app, name) => rename.mutate({ id: app.id, name }, { onError: failed }),
    renaming: (item) => (rename.isPending && rename.variables && (item.kind === "local" || item.kind === "preview") && rename.variables.id === (item.kind === "local" ? item.app.id : item.draft.id) ? rename.variables.name : null),
    canPublish: firm.available,
  };

  const loading = <div role="status" aria-label={t("common.loading")} className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
  const page = () => {
    if (shown) return <ProductPage key={shown.key} item={shown} actions={actions} onBack={() => closeItem()} />;
    if (searching) {
      const found = searchable(items).filter((item) => matchesSearch(item, query));
      return <><LibraryTitle title={t("apps.search_results", { count: found.length })} /><Shelf items={found} actions={actions} empty={t("apps.search_empty")} /></>;
    }
    if (view === null) return loading;
    if (view === "discover" && category) {
      return (
        <>
          <LibraryTitle title={categoryLabel(category)} onBack={() => go({ view: "discover" })} />
          <Shelf items={store.filter((item) => item.category === category)} actions={actions} empty={t("apps.category_empty")} />
        </>
      );
    }
    if (view === "discover") {
      const counts = categoryCounts(store);
      return (
        <>
          <LibraryTitle title={t("apps.discover")} description={t("apps.discover_description")} />
          <section className="grid gap-2">
            <h2 className="border-t border-border/70 px-1 pt-5 text-xl font-semibold leading-snug tracking-[-0.025em]">{t("apps.categories")}</h2>
            <ul className="grid grid-cols-1 gap-x-8 @xl:grid-cols-2 @4xl:grid-cols-3">
              {counts.map((each) => {
                const Icon = CATEGORY_ICONS[each.category];
                return (
                  <li key={each.category}>
                    <button type="button" onClick={() => go({ view: "discover", category: each.category })}
                      className="group flex w-full items-center gap-3.5 rounded-xl px-1.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/40">
                      <GlyphTile size="sm" color={CATEGORY_COLORS[each.category]}><Icon /></GlyphTile>
                      <span className="flex min-w-0 flex-1 items-center gap-3 border-b border-border/60 py-4">
                        <span className="min-w-0 flex-1 truncate text-[15px]">{categoryLabel(each.category)}</span>
                        {each.count ? <span className="text-xs tabular-nums text-muted-foreground" aria-label={t("apps.category_count", { count: each.count })}>{each.count}</span> : null}
                        <ChevronRight aria-hidden className="size-4 text-muted-foreground/50 rtl:rotate-180" />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
          {!store.length ? <p className="px-1 text-sm text-muted-foreground">{t(firm.available ? "apps.store.empty_body" : "apps.store.unavailable_body")}</p> : null}
          {counts.filter((each) => each.count > 0).map((each) => (
            <Shelf key={each.category} title={categoryLabel(each.category)} items={store.filter((item) => item.category === each.category)} actions={actions}
              more={<button type="button" onClick={() => go({ view: "discover", category: each.category })} className="shrink-0 rounded text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">{t("apps.store.see_all")}</button>} />
          ))}
        </>
      );
    }
    if (view === "installed") {
      const nothing = !installed.previews.length && !installed.mine.length && !installed.firm.length;
      return (
        <>
          <LibraryTitle title={t("apps.installed")} description={t("apps.installed_description")} />
          {error && nothing ? (
            <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border px-4 py-3 text-sm">
              <span className="min-w-0 flex-1">{t("apps.load_failed")}</span>
              {client ? <Button variant="outline" size="sm" onClick={() => void refreshApps(queryClient, client.baseUrl)}>{t("apps.frame.retry")}</Button> : null}
            </div>
          ) : isLoading && nothing ? loading : nothing ? (
            <Invitation eyebrow={t("apps.store.first_eyebrow")} title={t("apps.mine_empty_title")} body={t("apps.mine_empty_body")} />
          ) : null}
          {installed.previews.length ? <Shelf title={t("apps.installed_previews")} description={t("apps.installed_previews_description")} items={installed.previews} actions={actions} columns={2} /> : null}
          {installed.mine.length ? <Shelf title={t("apps.store.from_here")} items={installed.mine} actions={actions} columns={2} /> : null}
          {installed.firm.length ? <Shelf title={t("apps.store.featured_firm")} items={installed.firm} actions={actions} columns={2} /> : null}
        </>
      );
    }
    return (
      <>
        <LibraryTitle title={t("apps.builtin_title")} description={t("apps.builtin_description")} />
        <Shelf items={system} actions={actions} columns={2} extra={(item) => <SidebarPill item={item} />} />
      </>
    );
  };

  return (
    <LibraryFrame current="apps" search={<LibrarySearch value={query} onChange={search} label={t("apps.search")} />} page={page()}>
      <nav aria-label={t("apps.title")} className="flex gap-1 overflow-x-auto @3xl/library:flex-col @3xl/library:overflow-visible">
        <LibraryLink active={!searching && !shown && view === "discover"} onSelect={() => showView("discover")} icon={Star} label={t("apps.discover")} />
        <LibraryGroup label={t("apps.nav.computer")} />
        <LibraryLink active={!searching && !shown && view === "installed"} onSelect={() => showView("installed")} icon={ArrowDownToLine} label={t("apps.installed")}
          badge={waiting ? <span className="ms-auto ps-2 text-xs tabular-nums text-muted-foreground" aria-label={t("apps.installed_waiting", { count: waiting })}>{waiting}</span> : null} />
        <LibraryLink active={!searching && !shown && view === "legalwork"} onSelect={() => showView("legalwork")} icon={Shapes} label={t("apps.builtin_title")} />
      </nav>
    </LibraryFrame>
  );
}

/** An item's icon as a store tile. LegalWork's own each have a colour of their own. */
function ItemTile({ item, size, assistantIcon }: { item: StoreItem; size: AppTileSize; assistantIcon?: AssistantIcon }) {
  if (item.kind === "builtin") return <GlyphTile color={BUILTIN_COLORS[item.builtin.key]} size={size}><BuiltinAppIcon appKey={item.builtin.key} assistantIcon={assistantIcon} className="size-full" /></GlyphTile>;
  const app = itemApp(item);
  return app ? <AppTile app={app} seed={app.id} size={size} /> : <GlyphTile seed={item.key} size={size}><AppWindow /></GlyphTile>;
}

/** Where an item comes from, in a word or two. */
function itemSource(item: StoreItem): string {
  if (item.kind === "builtin") return t("apps.builtin_title");
  if (item.kind === "firm") return item.firm.own ? t("apps.firm_published_by_you") : item.firm.sharedBy ? t("apps.firm_published_by", { name: item.firm.sharedBy }) : t("apps.store.featured_firm");
  return t("apps.store.from_here");
}

/** The line under an item's name: what the member should know at a glance, else what it is for, else where it is from. */
function itemCaption(item: StoreItem): string {
  if (item.kind === "preview") return t("apps.preview.badge");
  if (item.kind === "local" && item.draft) return t("apps.preview.unsaved_changes");
  if (item.kind === "local" && item.app.health === "failing") return t("apps.health_failing");
  if (item.kind === "local" && publication(item.app) === "changed") return t("apps.publish.changed_caption");
  if (item.kind === "firm" && !item.firm.installed && item.firm.issues.length) return t("apps.firm_refused");
  return item.description || itemSource(item);
}

/** The one thing an item's button does: the store's "Get". On the item's own page, an app with nothing to do there has no button. */
function PrimaryAction({ item, actions, size = "sm", prominent, onItsPage }: { item: StoreItem; actions: StoreActions; size?: "sm" | "default"; prominent?: boolean; onItsPage?: boolean }) {
  const pill = cn("rounded-full font-semibold", size === "sm" ? "h-7 min-w-16 px-3.5 text-xs" : "h-9 min-w-24 px-5");
  const variant = prominent ? "default" : "secondary";
  const busy = actions.busy(item);
  const spinner = busy ? <Loader2 className="animate-spin" /> : null;
  if (item.kind === "preview")
    return <Button variant={variant} className={pill} disabled={busy} aria-busy={busy} onClick={() => actions.save(item.draft)}>{spinner}{t("apps.store.save")}</Button>;
  if (item.kind === "firm" && item.firm.installation === "optional" && !item.firm.added && !item.firm.own)
    return <Button variant={variant} className={pill} disabled={busy} aria-busy={busy} onClick={() => actions.setAdded(item, true)}>{spinner}{t("common.add")}</Button>;
  const open = actions.open(item);
  if (open) return <Button variant={variant} className={pill} onClick={open}>{t("apps.open")}</Button>;
  return onItsPage ? null : <Button variant={variant} className={pill} onClick={() => actions.show(item)}>{t("apps.store.view")}</Button>;
}

/** An app as the store lists it: its tile, its name and what it is, and its one button. The rest of the row opens its page. */
function AppRow({ item, actions, extra }: { item: StoreItem; actions: StoreActions; extra?: ReactNode }) {
  return (
    <li className="group relative flex items-center gap-3.5 rounded-2xl px-2 transition-colors hover:bg-muted/50">
      <ItemTile item={item} size="md" assistantIcon={actions.assistantIcon} />
      <div className="flex min-w-0 flex-1 items-center gap-3 border-b border-border/60 py-3.5">
        <div className="min-w-0 flex-1">
          <button type="button" onClick={() => actions.show(item)} className="block max-w-full truncate text-left text-[15px] font-medium leading-5 outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring/40">
            {item.name}
          </button>
          <p className={cn("truncate text-[13px] leading-5", needsAttention(item) ? "font-medium text-amber-11" : "text-muted-foreground")}>{itemCaption(item)}</p>
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-1.5">{extra}<PrimaryAction item={item} actions={actions} /></div>
      </div>
    </li>
  );
}

function Shelf({ title, description, items, actions, empty, more, columns = 3, extra }: {
  title?: string;
  description?: string;
  items: readonly StoreItem[];
  actions: StoreActions;
  empty?: string;
  /** Beside the title: the way to the rest of the shelf. */
  more?: ReactNode;
  columns?: 2 | 3;
  /** Something more in each row, before its button. */
  extra?: (item: StoreItem) => ReactNode;
}) {
  return (
    <section className="grid gap-2">
      {title ? (
        <div className="flex items-baseline justify-between gap-4 border-t border-border/70 px-1 pt-5">
          <div className="min-w-0">
            <h2 className="text-xl font-semibold leading-snug tracking-[-0.025em]">{title}</h2>
            {description ? <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
          </div>
          {more}
        </div>
      ) : null}
      {items.length ? (
        <ul className={cn("-mx-2 grid grid-cols-1 gap-x-6", extra ? "@5xl:grid-cols-2" : "@2xl:grid-cols-2", columns === 3 && "@5xl:grid-cols-3")}>
          {items.map((item) => <AppRow key={item.key} item={item} actions={actions} extra={extra?.(item)} />)}
        </ul>
      ) : empty ? <p className="px-1 text-sm text-muted-foreground">{empty}</p> : null}
    </section>
  );
}

/** Whether one of LegalWork's own apps sits in the sidebar, as a switch in its row. */
function SidebarPill({ item }: { item: StoreItem }) {
  const { config, update } = useShellConfig();
  if (item.kind !== "builtin") return null;
  const key = item.builtin.key;
  const on = config[key];
  const label = t(on ? "apps.sidebar_remove" : "apps.sidebar_add");
  return (
    <Button variant="ghost" aria-pressed={on} aria-label={label} title={label} onClick={() => update({ [key]: !on })}
      className={cn("h-7 gap-1 rounded-full px-2.5 text-xs font-medium", on ? "text-foreground" : "text-muted-foreground")}>
      {on ? <Check /> : <Plus />}{t(on ? "apps.sidebar_in" : "apps.sidebar_add")}
    </Button>
  );
}

/** The wide panel at the top: a wash of the app's colour, lit from above. */
function Stage({ color, children }: { color: AppTileColor; children: ReactNode }) {
  const [top, bottom] = appTileStops(color);
  return (
    <section className="relative isolate overflow-hidden rounded-[28px] border border-border bg-background">
      <div aria-hidden className="absolute inset-0 -z-10 opacity-[0.14] dark:opacity-[0.24]"
        style={{ backgroundImage: `radial-gradient(120% 140% at 0% 0%, ${top}, transparent 60%), radial-gradient(90% 120% at 100% 100%, ${bottom}, transparent 62%)` }} />
      <div aria-hidden className="absolute inset-x-0 top-0 -z-10 h-px bg-white/70 dark:bg-white/15" />
      {children}
    </section>
  );
}

const eyebrow = "text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground";

/** Where there is nothing to show yet: what will be here, and how to get it. */
function Invitation({ eyebrow: label, title, body, children }: { eyebrow: string; title: string; body: string; children?: ReactNode }) {
  return (
    <Stage color="blue">
      <div className="flex flex-wrap-reverse items-center gap-x-10 gap-y-6 p-7 @3xl:p-10">
        <div className="min-w-64 flex-1">
          <p className={eyebrow}>{label}</p>
          <h2 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-[-0.035em]">{title}</h2>
          <p className="mt-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground">{body}</p>
          {children ? <div className="mt-5 flex flex-wrap items-center gap-2">{children}</div> : null}
        </div>
        <GlyphTile size="xl" color="blue"><Sparkles /></GlyphTile>
      </div>
    </Stage>
  );
}

/** One figure of the strip under an app's name. */
function Fact({ label, children, note }: { label: string; children: ReactNode; note?: string }) {
  return (
    <div className="flex min-w-28 flex-1 flex-col items-center gap-1 border-e border-border/70 px-4 text-center last:border-e-0">
      <dt className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">{label}</dt>
      <dd className="flex min-h-7 max-w-full items-center gap-1.5 text-[17px] font-semibold leading-tight text-foreground/75 [&_svg]:size-6 [&_svg]:stroke-[1.6]">{children}</dd>
      {note ? <dd className="max-w-full truncate text-xs text-muted-foreground">{note}</dd> : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-3 border-t border-border/70 pt-6">
      <h2 className="text-xl font-semibold leading-snug tracking-[-0.025em]">{title}</h2>
      {children}
    </section>
  );
}

/** A question asked where the member is looking, in place of a dialog over the page. */
function Confirm({ title, body, action, destructive, onConfirm, onCancel, children }: { title: string; body: string; action: string; destructive?: boolean; onConfirm: () => void; onCancel: () => void; children?: ReactNode }) {
  return (
    <div role="group" aria-label={title} className="rounded-2xl border border-border bg-muted/40 p-4">
      <p className="text-sm font-medium">{title}</p>
      <p className="mt-1 max-w-prose text-sm leading-relaxed text-muted-foreground">{body}</p>
      {children}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button autoFocus variant={destructive ? "destructive" : "default"} size="sm" className="rounded-full px-4" onClick={onConfirm}>{action}</Button>
        <Button variant="ghost" size="sm" className="rounded-full px-4" onClick={onCancel}>{t("common.cancel")}</Button>
      </div>
    </div>
  );
}

function SidebarToggle({ item }: { item: StoreItem }) {
  const { config, update } = useShellConfig();
  const pill = "h-9 rounded-full px-4";
  if (item.kind === "builtin") {
    const key = item.builtin.key;
    return <Button variant="outline" className={pill} aria-pressed={config[key]} onClick={() => update({ [key]: !config[key] })}>{t(config[key] ? "apps.sidebar_remove" : "apps.sidebar_add")}</Button>;
  }
  const app = item.kind === "preview" ? null : itemApp(item);
  if (!app?.surfaces.includes("page")) return null;
  const pinned = isAppPinned(config, app.id);
  return <Button variant="outline" className={pill} aria-pressed={pinned} onClick={() => update(pinned ? unpinApp(config, app.id) : pinApp(config, app.id))}>{t(pinned ? "apps.sidebar_remove" : "apps.sidebar_add")}</Button>;
}

/** The names of the Back Office objects an app works with: its own by their label, the firm's by their ID. */
function objectNames(app: AppSummary, ids: readonly string[]): string {
  return ids.map((id) => app.data.objects.find((object) => object.id === id)?.plural ?? id).join(", ");
}

/**
 * Whether the firm has the member's own app, and the way to give it the
 * version saved here: Publish puts it into the Firm App Store, Republish gives
 * the firm the version saved since, Unpublish takes it out again. Saving never
 * publishes; publishing is the member's choice, each time.
 */
const PUBLICATION = {
  none: () => t("apps.publish.none"),
  current: (version: string) => t("apps.publish.current", { version }),
  changed: (version: string) => t("apps.publish.changed", { version }),
  unknown: (version: string) => t("apps.publish.unknown", { version }),
} satisfies Record<ReturnType<typeof publication>, (version: string) => string>;

function Publishing({ app, actions, busy, asking, ask }: { app: AppSummary; actions: StoreActions; busy: boolean; asking: boolean; ask: (yes: boolean) => void }) {
  const state = publication(app);
  const { secrets } = useAppSecrets(actions.client, app.secrets.length ? app.id : null);
  // The member chooses each time; what the firm already has is ticked.
  const [sharing, setSharing] = useState<string[] | null>(null);
  const ticked = sharing ?? app.hub?.secrets ?? [];
  const close = () => { setSharing(null); ask(false); };
  if (asking) {
    return (
      <Section title={t("apps.publish.title")}>
        <Confirm title={t(app.hub ? "apps.republish_confirm_title" : "apps.publish_confirm_title", { name: app.name })}
          body={t(app.hub ? "apps.republish_confirm_body" : "apps.publish_confirm_body", { version: app.version })} action={t(app.hub ? "apps.republish" : "apps.publish")}
          onConfirm={() => { actions.publish(app, ticked.filter((name) => secrets.some((secret) => secret.name === name && secret.source === "own"))); close(); }} onCancel={close}>
          {secrets.length ? (
            <fieldset className="mt-3 grid gap-2">
              <legend className="text-sm font-medium">{t("apps.publish.secrets_title")}</legend>
              <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{t("apps.publish.secrets_body")}</p>
              {secrets.map((secret) => {
                const entered = secret.source === "own";
                return (
                  <label key={secret.name} className={cn("flex items-center gap-2.5 text-sm", !entered && "text-muted-foreground")}>
                    <Checkbox checked={entered && ticked.includes(secret.name)} disabled={!entered}
                      onCheckedChange={(checked) => setSharing(checked ? [...ticked, secret.name] : ticked.filter((name) => name !== secret.name))} />
                    <span className="font-mono text-[13px]">{secret.name}</span>
                    {entered ? null : <span className="text-xs">{t("apps.publish.secret_not_entered")}</span>}
                  </label>
                );
              })}
            </fieldset>
          ) : null}
        </Confirm>
      </Section>
    );
  }
  return (
    <Section title={t("apps.publish.title")}>
      <p className={cn("max-w-prose text-sm leading-relaxed", state === "none" && "text-muted-foreground")}>{PUBLICATION[state](app.version)}</p>
      <div className="flex flex-wrap gap-2">
        {state === "current" ? null : (
          <Button variant={state === "changed" ? "default" : "outline"} size="sm" className="rounded-full px-4" disabled={busy} onClick={() => ask(true)}>
            <Upload />{t(state === "none" ? "apps.publish" : "apps.republish")}
          </Button>
        )}
        {app.hub ? <Button variant="ghost" size="sm" className="rounded-full px-4" disabled={busy} onClick={() => actions.unpublish(app)}><Undo2 />{t("apps.unpublish")}</Button> : null}
      </div>
    </Section>
  );
}

/** An app's own page in the library: everything about it, and everything that can be done with it. */
function ProductPage({ item, actions, onBack }: { item: StoreItem; actions: StoreActions; onBack: () => void }) {
  const [asking, setAsking] = useState<"publish" | "remove" | null>(null);
  // The name as the member types it, while they give their app another one.
  const [naming, setNaming] = useState<string | null>(null);
  const app = itemApp(item);
  const local = item.kind === "local" ? item.app : null;
  const draft = item.kind === "preview" || item.kind === "local" ? item.draft : null;
  const checked = draft ?? local;
  const opensPage = item.kind === "builtin" || Boolean(app?.surfaces.includes("page"));
  const issues = item.kind === "firm" ? (item.firm.installed ? [] : item.firm.issues) : checked?.health === "failing" ? checked.issues : [];
  const reads = app ? app.permissions.backOffice.read.filter((id) => !app.permissions.backOffice.write.includes(id)) : [];
  const writes = app?.permissions.backOffice.write ?? [];
  const busy = actions.busy(item);
  const CategoryIcon = item.kind === "builtin" ? null : CATEGORY_ICONS[item.category];
  // Only the member's own apps are theirs to name: the saved ones and the previews an assistant built for them.
  const own = item.kind === "local" ? item.app : item.kind === "preview" ? item.draft : null;
  // The app whose access keys the member enters here: their own, or the firm's they installed.
  const keyed = own ?? (item.kind === "firm" ? app : null);
  const name = actions.renaming(item) ?? item.name;
  const giveName = () => {
    const given = (naming ?? "").trim();
    if (own && given && given !== item.name) actions.rename(own, given);
    setNaming(null);
  };
  return (
    <article className="flex flex-col gap-7">
      <div><LibraryBack onBack={onBack} /></div>
      <header className="flex flex-wrap items-start gap-x-7 gap-y-5">
        <ItemTile item={item} size="xl" assistantIcon={actions.assistantIcon} />
        <div className="min-w-64 flex-1">
          {own && naming !== null ? (
            <form className="-my-1 flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); giveName(); }}>
              <Input autoFocus aria-label={t("apps.rename.label")} value={naming} maxLength={APP_NAME_MAX} onChange={(event) => setNaming(event.target.value)}
                onFocus={(event) => event.currentTarget.select()} onKeyDown={(event) => { if (event.key === "Escape") setNaming(null); }}
                className="h-[43px] min-w-56 max-w-md flex-1 rounded-xl px-3 text-[22px] font-semibold tracking-[-0.03em] md:text-[22px]" />
              <Button type="submit" size="sm" className="rounded-full px-4" disabled={!naming.trim()}>{t("common.save")}</Button>
              <Button type="button" variant="ghost" size="sm" className="rounded-full px-4" onClick={() => setNaming(null)}>{t("common.cancel")}</Button>
            </form>
          ) : (
            <div className="flex items-start gap-1">
              <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.035em]">{name}</h1>
              {own ? (
                <Button variant="ghost" size="icon-sm" className="mt-0.5 shrink-0 rounded-full text-muted-foreground" aria-label={t("apps.rename")} title={t("apps.rename")}
                  disabled={busy} onClick={() => setNaming(item.name)}><Pencil /></Button>
              ) : null}
            </div>
          )}
          <p className="mt-1 text-[15px] text-muted-foreground">{itemSource(item)}</p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <PrimaryAction item={item} actions={actions} size="default" prominent onItsPage />
            <SidebarToggle item={item} />
            {item.kind === "firm" && item.firm.installation === "optional" && item.firm.added && !item.firm.own ? (
              <Button variant="ghost" className="h-9 rounded-full px-4" disabled={busy} onClick={() => actions.setAdded(item, false)}>{t("common.remove")}</Button>
            ) : null}
          </div>
        </div>
      </header>

      <dl className="flex flex-wrap gap-y-4 border-t border-border/70 pt-5">
        {item.kind !== "builtin" && CategoryIcon ? <Fact label={t("apps.store.fact_category")} note={categoryLabel(item.category)}><CategoryIcon aria-hidden /></Fact> : null}
        <Fact label={t("apps.store.fact_opens")}>{t(opensPage ? (item.kind === "builtin" ? "apps.store.opens_page" : "apps.store.opens_both") : "apps.store.opens_project")}</Fact>
        {app ? <Fact label={t("apps.store.fact_version")}>{app.version}</Fact> : null}
        {app?.permissions.internet ? <Fact label={t("apps.store.access_internet")} note={t("apps.store.internet_note")}><Globe aria-hidden /></Fact> : null}
        {checked ? (
          <Fact label={t("apps.store.fact_status")}>
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", checked.health === "ok" ? "bg-green-9" : checked.health === "failing" ? "bg-amber-9" : "bg-muted-foreground/40")} />
            {t(checked.health === "ok" ? "apps.health_ok" : checked.health === "failing" ? "apps.health_failing" : "apps.health_unchecked")}
          </Fact>
        ) : null}
        {item.kind === "firm" ? (
          <Fact label={t("apps.firm_title")}>{t(item.firm.own ? "apps.firm_published_by_you" : item.firm.installation === "automatic" ? "apps.firm_automatic" : item.firm.added ? "apps.store.firm_added" : "apps.store.firm_offered")}</Fact>
        ) : null}
      </dl>

      {draft ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-border bg-muted/40 px-4 py-3">
          <p className="min-w-0 flex-1 text-sm leading-relaxed">{t(local ? "apps.preview.changed" : "apps.preview.new")} <span className="text-muted-foreground">{t("apps.preview.open_hint")}</span></p>
          {local ? <Button size="sm" className="rounded-full px-4" disabled={busy} onClick={() => actions.save(draft)}>{t("apps.preview.save_version")}</Button> : null}
          <Button variant="ghost" size="sm" className="rounded-full px-4" disabled={busy} onClick={() => actions.discard(draft)}>{t("apps.preview.discard")}</Button>
        </div>
      ) : null}

      {item.description || !opensPage ? (
        <Section title={t("apps.store.about")}>
          {item.description ? <p className="max-w-prose text-[15px] leading-relaxed">{item.description}</p> : null}
          {opensPage ? null : <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{t("apps.project_only")}</p>}
        </Section>
      ) : null}

      {app && (reads.length || writes.length || app.permissions.tasks !== "none" || app.permissions.calendar !== "none" || app.permissions.project !== "none" || app.permissions.internet) ? (
        <Section title={t("apps.store.access")}>
          <dl className="grid grid-cols-[minmax(6.5rem,auto)_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm leading-relaxed">
            {reads.length || writes.length ? (
              <>
                <dt className="text-muted-foreground">{t("apps.store.fact_data")}</dt>
                <dd className="grid gap-0.5">
                  {writes.length ? <span>{t("apps.store.data_writes", { objects: objectNames(app, writes) })}</span> : null}
                  {reads.length ? <span>{t("apps.store.data_reads", { objects: objectNames(app, reads) })}</span> : null}
                </dd>
              </>
            ) : null}
            {app.permissions.tasks !== "none" ? (
              <>
                <dt className="text-muted-foreground">{t("apps.store.access_tasks")}</dt>
                <dd>{t(app.permissions.tasks === "write" ? "apps.store.tasks_write" : "apps.store.tasks_read")}</dd>
              </>
            ) : null}
            {app.permissions.calendar !== "none" ? (
              <>
                <dt className="text-muted-foreground">{t("apps.store.access_calendar")}</dt>
                <dd>{t(app.permissions.calendar === "write" ? "apps.store.calendar_write" : "apps.store.calendar_read")}</dd>
              </>
            ) : null}
            {app.permissions.project !== "none" ? (
              <>
                <dt className="text-muted-foreground">{t("apps.store.access_project")}</dt>
                <dd>{t("apps.store.project_read")}</dd>
              </>
            ) : null}
            {app.permissions.internet ? (
              <>
                <dt className="text-muted-foreground">{t("apps.store.access_internet")}</dt>
                <dd>{t("apps.store.internet")}</dd>
              </>
            ) : null}
          </dl>
        </Section>
      ) : null}

      {keyed ? <AppSecrets app={keyed} actions={actions} published={Boolean(local?.hub)} /> : null}

      {issues.length ? (
        <Section title={t("apps.health_failing")}>
          {item.kind === "firm" ? <p className="text-sm text-muted-foreground">{t("apps.firm_refused")}</p> : null}
          <div className="max-w-2xl"><AppIssueList issues={issues} /></div>
        </Section>
      ) : null}

      {local && actions.canPublish ? <Publishing app={local} actions={actions} busy={busy} asking={asking === "publish"} ask={(yes) => setAsking(yes ? "publish" : null)} /> : null}

      {local ? (
        <Section title={t("apps.nav.computer")}>
          {asking === "remove" ? (
            <Confirm destructive title={t("apps.remove_confirm_title", { name: local.name })} body={t("apps.remove_confirm_body")} action={t("common.remove")}
              onConfirm={() => { setAsking(null); actions.remove(local); }} onCancel={() => setAsking(null)} />
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" size="sm" className="rounded-full px-4 text-destructive hover:text-destructive" disabled={busy} onClick={() => setAsking("remove")}><Trash2 />{t("common.remove")}</Button>
            </div>
          )}
        </Section>
      ) : null}
    </article>
  );
}

/**
 * The access keys an app uses to reach other services, by name: whether there
 * is a value, whose it is and where it may be sent. The member enters, changes
 * and removes values here, and shares the ones of a published app with the
 * firm or takes them back. A value goes to LegalWork's server and is never
 * shown again, here or anywhere.
 */
function AppSecrets({ app, actions, published }: { app: Pick<AppSummary, "id" | "secrets">; actions: StoreActions; published: boolean }) {
  const { secrets } = useAppSecrets(actions.client, app.secrets.length ? app.id : null);
  const mutations = useAppSecretMutations(actions.client, app.id);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  if (!app.secrets.length) return null;
  const busy = mutations.set.isPending || mutations.remove.isPending || mutations.share.isPending;
  return (
    <Section title={t("apps.secrets.title")}>
      <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{t("apps.secrets.intro")}</p>
      <ul className="grid max-w-2xl gap-2">
        {secrets.map((secret) => (
          <li key={secret.name} className="rounded-2xl border border-border px-4 py-3">
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
              <KeyRound aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-48 flex-1">
                <p className="font-mono text-[13px] font-medium">{secret.name}</p>
                {secret.description ? <p className="text-sm leading-relaxed">{secret.description}</p> : null}
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {[
                    t(secret.source === "own" ? "apps.secrets.own" : secret.source === "firm" ? "apps.secrets.firm" : "apps.secrets.not_set"),
                    t("apps.secrets.sent_to", { hosts: (secret.approved ?? secret.hosts).join(", ") }),
                    ...(secret.shared ? [t("apps.secrets.shared")] : []),
                  ].join(" · ")}
                </p>
              </div>
              {editing === secret.name || removing === secret.name || secret.source === "firm" ? null : (
                <div className="flex flex-wrap gap-1.5">
                  <Button variant={secret.source ? "ghost" : "secondary"} size="sm" className="rounded-full px-3.5" disabled={busy} onClick={() => setEditing(secret.name)}>
                    {t(secret.source ? "apps.secrets.change" : "common.add")}
                  </Button>
                  {secret.source && published ? (
                    <Button variant="ghost" size="sm" className="rounded-full px-3.5" disabled={busy}
                      onClick={() => mutations.share.mutate({ name: secret.name, shared: !secret.shared }, {
                        onSuccess: () => toast.success(t(secret.shared ? "apps.secrets.unshared_done" : "apps.secrets.shared_done", { name: secret.name })), onError: failed,
                      })}>
                      {t(secret.shared ? "apps.secrets.unshare" : "apps.secrets.share")}
                    </Button>
                  ) : null}
                  {secret.source ? (
                    <Button variant="ghost" size="sm" className="rounded-full px-3.5 text-destructive hover:text-destructive" disabled={busy} onClick={() => setRemoving(secret.name)}>
                      {t("common.remove")}
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
            {editing === secret.name ? (
              <SecretForm secret={secret} busy={busy} onCancel={() => setEditing(null)}
                onSave={(value, hosts) => mutations.set.mutate({ name: secret.name, value, hosts }, {
                  onSuccess: () => { setEditing(null); toast.success(t("apps.secrets.saved", { name: secret.name })); }, onError: failed,
                })} />
            ) : null}
            {removing === secret.name ? (
              <div className="mt-3">
                <Confirm destructive title={t("apps.secrets.remove_title", { name: secret.name })}
                  body={t(secret.shared ? "apps.secrets.remove_body_shared" : "apps.secrets.remove_body")} action={t("common.remove")} onCancel={() => setRemoving(null)}
                  onConfirm={() => mutations.remove.mutate(secret.name, {
                    onSuccess: () => { setRemoving(null); toast.success(t("apps.secrets.removed", { name: secret.name })); }, onError: failed,
                  })} />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** Where the member types a value, and ticks where it may be sent: only to addresses the app names. */
function SecretForm({ secret, busy, onSave, onCancel }: { secret: AppSecretState; busy: boolean; onSave: (value: string | undefined, hosts: string[]) => void; onCancel: () => void }) {
  const [value, setValue] = useState("");
  const [hosts, setHosts] = useState<string[]>(secret.approved ?? secret.hosts);
  const changing = secret.source === "own";
  const ready = (value !== "" || changing) && hosts.length > 0;
  return (
    <form className="mt-3 grid gap-3 border-t border-border/70 pt-3" onSubmit={(event) => { event.preventDefault(); if (ready) onSave(value === "" ? undefined : value, hosts); }}>
      <Input autoFocus type="password" autoComplete="off" spellCheck={false} aria-label={t("apps.secrets.value_label", { name: secret.name })}
        placeholder={changing ? t("apps.secrets.value_keep") : t("apps.secrets.value_label", { name: secret.name })}
        value={value} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") onCancel(); }} className="max-w-md font-mono" />
      <fieldset className="grid gap-1.5">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("apps.secrets.hosts_label")}</legend>
        {secret.hosts.map((host) => (
          <label key={host} className="flex items-center gap-2.5 text-sm">
            <Checkbox checked={hosts.includes(host)} onCheckedChange={(checked) => setHosts(checked ? [...hosts, host] : hosts.filter((each) => each !== host))} />
            <span className="font-mono text-[13px]">{host}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" className="rounded-full px-4" disabled={busy || !ready}>{busy ? <Loader2 className="animate-spin" /> : null}{t("common.save")}</Button>
        <Button type="button" variant="ghost" size="sm" className="rounded-full px-4" onClick={onCancel}>{t("common.cancel")}</Button>
      </div>
    </form>
  );
}
