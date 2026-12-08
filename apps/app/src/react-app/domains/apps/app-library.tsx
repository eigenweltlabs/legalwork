import { useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AppWindow, BookOpen, Briefcase, Building2, Calculator, CalendarClock, ClipboardList, FileText, FolderPlus, FolderSync, LayoutGrid, Loader2,
  MoreHorizontal, Receipt, Search, Share2, ShieldCheck, Sparkles, Trash2, Undo2, Users, type LucideIcon,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { AppCategory, AppDraft, AppSummary } from "@legalwork/types/apps";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import { pickDirectory } from "@/app/lib/desktop";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { isAppPinned, pinApp, unpinApp, useShellConfig, type ShellNavKey } from "../../shell/shell-config";
import { AppTile, GlyphTile, appTileHue, type AppTileSize } from "./app-icon";
import { BuiltinAppIcon } from "./app-picker";
import { refreshApps, useAppMutations, useApps, useFirmApps } from "./app-queries";
import { useRegisterApp } from "./app-register";
import { AppIssueDetails } from "./app-states";
import { categoriesOf, featuredItem, itemApp, matchesSearch, storeItems, type StoreItem } from "./app-store";
import { BUILTIN_APPS, useUnavailableBuiltinApps } from "./builtin-apps";

const failed = (error: Error) => toast.error(t("apps.action_failed"), { description: error.message });

/** How each of LegalWork's own apps opens: what its button in the navigation rail does. */
export type BuiltinAppOpeners = Partial<Record<ShellNavKey, () => void>>;

const CATEGORY_ICONS: Record<AppCategory, LucideIcon> = {
  intake: ClipboardList, matters: Briefcase, deadlines: CalendarClock, documents: FileText, compliance: ShieldCheck, billing: Receipt,
  clients: Users, calculators: Calculator, knowledge: BookOpen, firm: Building2, other: LayoutGrid,
};
const categoryLabel = (category: AppCategory) => t(`apps.category.${category}`);

/** What the library can do with an item; the cards, the featured app and the detail view all act through this. */
type StoreActions = {
  client: LegalworkServerClient | null;
  assistantIcon?: AssistantIcon;
  open: (item: StoreItem) => (() => void) | null;
  show: (item: StoreItem) => void;
  busy: (item: StoreItem) => boolean;
  save: (draft: AppDraft) => void;
  discard: (draft: AppDraft) => void;
  setAdded: (item: Extract<StoreItem, { kind: "firm" }>, added: boolean) => void;
  ask: (action: "remove" | "share", app: AppSummary) => void;
  unshare: (app: AppSummary) => void;
  registerAgain: ((path: string) => void) | null;
  canShare: boolean;
};

/**
 * Every app this member can use, laid out like a store: one app up front,
 * categories to browse by, and shelves for their own apps, their firm's and
 * LegalWork's. An app's card opens its details, where everything else about
 * it is done.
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
  const { config, update } = useShellConfig();
  const { apps, drafts, isLoading, error } = useApps(client);
  const firm = useFirmApps(client);
  const unavailable = useUnavailableBuiltinApps(client, workspaceId);
  const register = useRegisterApp(client);
  const { remove, share, unshare, saveDraft, discardDraft, setFirmAppAdded } = useAppMutations(client);
  const [category, setCategory] = useState<AppCategory | null>(null);
  const [query, setQuery] = useState("");
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ action: "remove" | "share"; app: AppSummary } | null>(null);

  const items = useMemo(() => storeItems({
    apps, drafts, firm: firm.available ? firm.apps : [],
    builtin: BUILTIN_APPS.filter((app) => !unavailable[app.key]).map((app) => ({ ...app, name: t(app.labelKey), description: t(app.descriptionKey) })),
  }), [apps, drafts, firm.available, firm.apps, unavailable]);
  const categories = categoriesOf(items);
  const chosen = category && categories.includes(category) ? category : null;
  const searching = query.trim() !== "";
  const found = items.filter((item) => (chosen === null || item.category === chosen) && matchesSearch(item, query));
  const shown = items.find((item) => item.key === shownKey) ?? null;

  const addFromFolder = async () => {
    const selection = await pickDirectory({ title: t("apps.add_folder_title") }).catch(() => null);
    const folder = Array.isArray(selection) ? selection[0] : selection;
    if (typeof folder === "string" && folder) register.run(folder);
  };
  const confirmed = () => {
    if (!confirm) return;
    const { action, app } = confirm;
    setConfirm(null);
    if (action === "share") share.mutate(app.id, { onSuccess: () => toast.success(t("apps.share_done", { name: app.name })), onError: failed });
    else remove.mutate(app.id, {
      onSuccess: () => {
        update(unpinApp(config, app.id));
        setShownKey(null);
        toast.success(t("apps.remove_done", { name: app.name }));
      },
      onError: failed,
    });
  };
  const actions: StoreActions = {
    client, assistantIcon,
    open: (item) => {
      if (item.kind === "builtin") return openBuiltin[item.builtin.key] ?? null;
      const app = item.kind === "preview" ? null : itemApp(item);
      return app?.surfaces.includes("page") ? () => navigate(`/apps/${encodeURIComponent(app.id)}`) : null;
    },
    show: (item) => setShownKey(item.key),
    busy: (item) => (item.kind === "firm" ? setFirmAppAdded.isPending && setFirmAppAdded.variables?.hubId === item.firm.hubId
      : item.kind === "preview" || item.kind === "local" ? (saveDraft.isPending && saveDraft.variables === (item.draft?.id ?? "")) || (discardDraft.isPending && discardDraft.variables === (item.draft?.id ?? "")) : false),
    save: (draft) => saveDraft.mutate(draft.id, { onSuccess: () => toast.success(t("apps.preview.saved", { name: draft.name })), onError: failed }),
    discard: (draft) => discardDraft.mutate(draft.id, { onSuccess: () => toast(t("apps.preview.discarded")), onError: failed }),
    setAdded: (item, added) => setFirmAppAdded.mutate({ hubId: item.firm.hubId, added }, { onError: failed }),
    ask: (action, app) => setConfirm({ action, app }),
    unshare: (app) => unshare.mutate(app.id, { onSuccess: () => toast.success(t("apps.unshare_done", { name: app.name })), onError: failed }),
    registerAgain: register.pending ? null : register.run,
    canShare: firm.available,
  };

  const of = (kind: StoreItem["kind"]) => items.filter((item) => item.kind === kind);
  const mine = [...of("preview"), ...of("local")];
  const featured = featuredItem(items);
  return (
    <div className="@container h-full overflow-auto bg-background">
      <div className="lw-page-content lw-page-top flex flex-col gap-8 pb-12">
        <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
          <div className="min-w-0">
            <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.035em]">{t("apps.title")}</h1>
            <p className="mt-1 max-w-prose text-sm leading-relaxed text-muted-foreground">{t("apps.subtitle")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("apps.search")} aria-label={t("apps.search")}
                className="h-9 w-56 rounded-full ps-9" />
            </div>
            {isDesktopRuntime() && client ? (
              <Button variant="outline" className="rounded-full" disabled={register.pending} aria-busy={register.pending} onClick={() => void addFromFolder()}>
                {register.pending ? <Loader2 className="animate-spin" /> : <FolderPlus />}{t("apps.add_folder")}
              </Button>
            ) : null}
          </div>
        </header>

        <nav aria-label={t("apps.categories")} className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
          <CategoryPill active={chosen === null} onSelect={() => setCategory(null)} icon={Sparkles} label={t("apps.discover")} />
          {categories.map((each) => <CategoryPill key={each} active={chosen === each} onSelect={() => setCategory(each)} icon={CATEGORY_ICONS[each]} label={categoryLabel(each)} />)}
        </nav>

        {register.refused}

        {chosen === null && !searching ? (
          <>
            {featured ? <Featured item={featured} actions={actions} /> : <FirstApp />}
            {isLoading && !mine.length ? <div role="status" aria-label={t("common.loading")} className="flex justify-center py-6"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div> : null}
            {error && !mine.length ? (
              <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border px-4 py-3 text-sm">
                <span className="min-w-0 flex-1">{t("apps.load_failed")}</span>
                {client ? <Button variant="outline" size="sm" onClick={() => void refreshApps(queryClient, client.baseUrl)}>{t("apps.frame.retry")}</Button> : null}
              </div>
            ) : null}
            {mine.length ? <Shelf title={t("apps.mine_title")} description={t("apps.mine_description")} items={mine} actions={actions} /> : null}
            {firm.available ? (
              <Shelf title={t("apps.firm_title")} description={t("apps.firm_description")} items={of("firm")} actions={actions} empty={t("apps.firm_empty")} />
            ) : null}
            <Shelf title={t("apps.builtin_title")} description={t("apps.builtin_description")} items={of("builtin")} actions={actions} />
          </>
        ) : (
          <Shelf title={searching ? t("apps.search_results", { count: found.length }) : categoryLabel(chosen ?? "other")} items={found} actions={actions} empty={t("apps.search_empty")} />
        )}
      </div>

      <AppDetail item={shown} actions={actions} onClose={() => setShownKey(null)} />
      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm ? t(confirm.action === "share" ? "apps.share_confirm_title" : "apps.remove_confirm_title", { name: confirm.app.name }) : null}</AlertDialogTitle>
            <AlertDialogDescription>{t(confirm?.action === "share" ? "apps.share_confirm_body" : "apps.remove_confirm_body")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant={confirm?.action === "share" ? "default" : "destructive"} onClick={confirmed}>{t(confirm?.action === "share" ? "apps.share" : "common.remove")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function CategoryPill({ active, onSelect, icon: Icon, label }: { active: boolean; onSelect: () => void; icon: LucideIcon; label: string }) {
  return (
    <button type="button" aria-pressed={active} onClick={onSelect}
      className={cn(
        "inline-flex h-9 shrink-0 items-center gap-2 rounded-full border px-3.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/30",
        active ? "border-foreground bg-foreground text-background" : "border-border bg-background text-muted-foreground hover:border-foreground/20 hover:text-foreground",
      )}>
      <Icon aria-hidden className="size-4" strokeWidth={1.7} />{label}
    </button>
  );
}

/** An item's icon as a store tile. */
function ItemTile({ item, size, assistantIcon }: { item: StoreItem; size: AppTileSize; assistantIcon?: AssistantIcon }) {
  if (item.kind === "builtin") return <GlyphTile size={size}><BuiltinAppIcon appKey={item.builtin.key} assistantIcon={assistantIcon} className="size-1/2" /></GlyphTile>;
  const app = itemApp(item);
  return app ? <AppTile app={app} seed={app.id} size={size} /> : <GlyphTile tone="tint" seed={item.key} size={size}><AppWindow /></GlyphTile>;
}

/** Where an item comes from, in a word or two. */
function itemSource(item: StoreItem): string {
  if (item.kind === "builtin") return t("apps.builtin_title");
  if (item.kind === "firm") return item.firm.own ? t("apps.firm_shared_by_you") : item.firm.sharedBy ? t("apps.firm_shared_by", { name: item.firm.sharedBy }) : t("apps.firm_title");
  return t("apps.store.from_here");
}

/** The small line under an item's name: what the member should know at a glance, else its category and where it is from. */
function itemCaption(item: StoreItem): string {
  if (item.kind === "preview") return t("apps.preview.badge");
  if (item.kind === "local" && item.draft) return t("apps.preview.unsaved_changes");
  if (item.kind === "local" && item.app.health === "failing") return t("apps.health_failing");
  if (item.kind === "firm" && !item.firm.installed && item.firm.issues.length) return t("apps.firm_refused");
  return item.category === "other" ? itemSource(item) : categoryLabel(item.category);
}
const needsAttention = (item: StoreItem) => item.kind === "preview" || (item.kind === "local" && (item.draft !== null || item.app.health === "failing"));

/** The one thing an item's button does: the store's "Get". */
function PrimaryAction({ item, actions, size = "sm", prominent }: { item: StoreItem; actions: StoreActions; size?: "sm" | "default"; prominent?: boolean }) {
  const pill = cn("rounded-full font-semibold", size === "sm" ? "h-7 min-w-16 px-3.5 text-xs" : "h-9 min-w-24 px-5");
  const variant = prominent ? "default" : "secondary";
  const busy = actions.busy(item);
  const spinner = busy ? <Loader2 className="animate-spin" /> : null;
  if (item.kind === "preview")
    return <Button variant={variant} className={pill} disabled={busy} aria-busy={busy} onClick={() => actions.save(item.draft)}>{spinner}{t("apps.store.save")}</Button>;
  if (item.kind === "firm" && item.firm.installation === "optional" && !item.firm.added)
    return <Button variant={variant} className={pill} disabled={busy} aria-busy={busy} onClick={() => actions.setAdded(item, true)}>{spinner}{t("common.add")}</Button>;
  const open = actions.open(item);
  if (open) return <Button variant={variant} className={pill} onClick={open}>{t("apps.open")}</Button>;
  return <Button variant={variant} className={pill} onClick={() => actions.show(item)}>{t("apps.store.view")}</Button>;
}

/** An app as the store lists it: its tile, its name and what it is, and its one button. The rest of the card opens its details. */
function AppCard({ item, actions }: { item: StoreItem; actions: StoreActions }) {
  return (
    <li className="group relative flex items-center gap-3.5 rounded-2xl p-2.5 transition-colors hover:bg-muted/50">
      <ItemTile item={item} size="md" assistantIcon={actions.assistantIcon} />
      <div className="min-w-0 flex-1 border-b border-border/60 py-1.5 group-last:border-transparent @2xl:border-transparent">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <button type="button" onClick={() => actions.show(item)} className="block max-w-full truncate text-left text-[15px] font-medium leading-5 outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring/40">
              {item.name}
            </button>
            <p className={cn("truncate text-xs leading-5", needsAttention(item) ? "font-medium text-amber-11" : "text-muted-foreground")}>{itemCaption(item)}</p>
          </div>
          <div className="relative z-10 shrink-0"><PrimaryAction item={item} actions={actions} /></div>
        </div>
        {item.description ? <p className="mt-0.5 line-clamp-1 text-[13px] leading-5 text-muted-foreground">{item.description}</p> : null}
      </div>
    </li>
  );
}

function Shelf({ title, description, items, actions, empty }: { title: string; description?: string; items: readonly StoreItem[]; actions: StoreActions; empty?: string }) {
  return (
    <section className="grid gap-3">
      <div className="px-1">
        <h2 className="text-xl font-semibold leading-snug tracking-[-0.025em]">{title}</h2>
        {description ? <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {items.length ? (
        <ul className="-mx-1.5 grid grid-cols-1 gap-x-4 gap-y-0.5 @2xl:grid-cols-2 @5xl:grid-cols-3">
          {items.map((item) => <AppCard key={item.key} item={item} actions={actions} />)}
        </ul>
      ) : empty ? <p className="px-1 text-sm text-muted-foreground">{empty}</p> : null}
    </section>
  );
}

/** The wide panel at the top: a wash of the app's colour, lit from above. */
function Stage({ seed, children }: { seed: string; children: ReactNode }) {
  const hue = appTileHue(seed);
  return (
    <section className="relative isolate overflow-hidden rounded-[28px] border border-border bg-background shadow-[0_1px_2px_rgb(0_0_0/0.04),0_18px_40px_-24px_rgb(0_0_0/0.25)]">
      <div aria-hidden className="absolute inset-0 -z-10 opacity-[0.16] dark:opacity-[0.26]"
        style={{ backgroundImage: `radial-gradient(120% 140% at 0% 0%, hsl(${hue} 85% 60%), transparent 60%), radial-gradient(90% 120% at 100% 100%, hsl(${(hue + 40) % 360} 80% 58%), transparent 62%)` }} />
      <div aria-hidden className="absolute inset-x-0 top-0 -z-10 h-px bg-white/70 dark:bg-white/15" />
      {children}
    </section>
  );
}

const eyebrow = "text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground";

function Featured({ item, actions }: { item: StoreItem; actions: StoreActions }) {
  const label = item.kind === "preview" ? t("apps.store.featured_preview") : item.kind === "local" && item.draft ? t("apps.store.featured_changed")
    : item.kind === "local" ? t("apps.store.featured_mine") : t("apps.store.featured_firm");
  return (
    <Stage seed={itemApp(item)?.id ?? item.key}>
      <div className="flex flex-wrap items-center gap-x-8 gap-y-6 p-7 @3xl:p-9">
        <ItemTile item={item} size="xl" assistantIcon={actions.assistantIcon} />
        <div className="min-w-64 flex-1">
          <p className={eyebrow}>{label}</p>
          <h2 className="mt-1.5 text-3xl font-semibold leading-tight tracking-[-0.035em]">{item.name}</h2>
          {item.description ? <p className="mt-2 line-clamp-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground">{item.description}</p> : null}
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <PrimaryAction item={item} actions={actions} size="default" prominent />
            <Button variant="ghost" className="h-9 rounded-full px-4" onClick={() => actions.show(item)}>{t("apps.store.details")}</Button>
            {item.category === "other" ? null : <CategoryNote category={item.category} />}
          </div>
        </div>
      </div>
    </Stage>
  );
}

function CategoryNote({ category }: { category: AppCategory }) {
  const Icon = CATEGORY_ICONS[category];
  return <span className="ms-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Icon aria-hidden className="size-3.5" strokeWidth={1.7} />{categoryLabel(category)}</span>;
}

/** Nothing of the member's own yet: how to get the first app. */
function FirstApp() {
  return (
    <Stage seed="legalwork">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-6 p-7 @3xl:p-9">
        <GlyphTile size="xl"><Sparkles /></GlyphTile>
        <div className="min-w-64 flex-1">
          <p className={eyebrow}>{t("apps.store.first_eyebrow")}</p>
          <h2 className="mt-1.5 text-3xl font-semibold leading-tight tracking-[-0.035em]">{t("apps.mine_empty_title")}</h2>
          <p className="mt-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground">{t("apps.mine_empty_body")}</p>
        </div>
      </div>
    </Stage>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 border-t border-border/70 py-3 text-sm first:border-t-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 leading-relaxed">{children}</dd>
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

/** Everything about one app, and everything that can be done with it. */
function AppDetail({ item, actions, onClose }: { item: StoreItem | null; actions: StoreActions; onClose: () => void }) {
  return (
    <Dialog open={item !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-4rem)] gap-0 overflow-y-auto p-0 sm:max-w-xl">
        {item ? <AppDetailBody item={item} actions={actions} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function AppDetailBody({ item, actions }: { item: StoreItem; actions: StoreActions }) {
  const app = itemApp(item);
  const local = item.kind === "local" ? item.app : null;
  const draft = item.kind === "preview" || item.kind === "local" ? item.draft : null;
  const sourcePath = local?.sourcePath ?? null;
  const from = item.kind === "builtin" ? t("apps.store.from_legalwork") : itemSource(item);
  const page = item.kind === "builtin" || Boolean(app?.surfaces.includes("page"));
  const issues = item.kind === "firm" ? (item.firm.installed ? [] : item.firm.issues) : (draft ?? local)?.health === "failing" ? (draft ?? local)?.issues ?? [] : [];
  const reads = app ? app.permissions.backOffice.read.filter((id) => !app.permissions.backOffice.write.includes(id)) : [];
  const writes = app?.permissions.backOffice.write ?? [];
  return (
    <>
      <div className="relative isolate overflow-hidden px-7 pb-6 pt-8">
        <div aria-hidden className="absolute inset-0 -z-10 opacity-[0.14] dark:opacity-[0.24]"
          style={{ backgroundImage: `radial-gradient(130% 150% at 0% 0%, hsl(${appTileHue(app?.id ?? item.key)} 85% 60%), transparent 62%)` }} />
        <div className="flex items-start gap-5">
          <ItemTile item={item} size="lg" assistantIcon={actions.assistantIcon} />
          <div className="min-w-0 flex-1 pe-8">
            <DialogTitle className="text-2xl font-semibold leading-tight tracking-[-0.03em]">{item.name}</DialogTitle>
            <p className="mt-1 text-sm text-muted-foreground">{[item.category === "other" ? null : categoryLabel(item.category), from, app && item.kind !== "firm" ? `v${app.version}` : null].filter(Boolean).join(" · ")}</p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <PrimaryAction item={item} actions={actions} size="default" prominent />
              <SidebarToggle item={item} />
              {item.kind === "firm" && item.firm.installation === "optional" && item.firm.added ? (
                <Button variant="ghost" className="h-9 rounded-full px-4" disabled={actions.busy(item)} onClick={() => actions.setAdded(item, false)}>{t("common.remove")}</Button>
              ) : null}
              {local ? (
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="rounded-full" aria-label={t("apps.more", { name: local.name })} title={t("apps.more", { name: local.name })} />}><MoreHorizontal /></DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    {actions.canShare ? <>
                      {/* The summary does not say whether the firm has this version, so sharing again is always offered. */}
                      <DropdownMenuItem onClick={() => actions.ask("share", local)}><Share2 />{t(local.hub ? "apps.share_again" : "apps.share")}</DropdownMenuItem>
                      {local.hub ? <DropdownMenuItem onClick={() => actions.unshare(local)}><Undo2 />{t("apps.unshare")}</DropdownMenuItem> : null}
                      <DropdownMenuSeparator />
                    </> : null}
                    {sourcePath ? <DropdownMenuItem disabled={!actions.registerAgain} onClick={() => actions.registerAgain?.(sourcePath)}><FolderSync />{t("apps.register_again")}</DropdownMenuItem> : null}
                    <DropdownMenuItem variant="destructive" onClick={() => actions.ask("remove", local)}><Trash2 />{t("common.remove")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <div className="grid gap-5 border-t border-border/70 px-7 py-6">
        {item.description
          ? <DialogDescription className="text-[15px] leading-relaxed text-foreground">{item.description}</DialogDescription>
          : <DialogDescription className="sr-only">{item.name}</DialogDescription>}
        {draft ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-border bg-muted/40 px-4 py-3">
            <p className="min-w-0 flex-1 text-sm leading-relaxed">{t(local ? "apps.preview.changed" : "apps.preview.new")} <span className="text-muted-foreground">{t("apps.preview.open_hint")}</span></p>
            {local ? <Button size="sm" disabled={actions.busy(item)} onClick={() => actions.save(draft)}>{t("apps.preview.save_version")}</Button> : null}
            <Button variant="ghost" size="sm" disabled={actions.busy(item)} onClick={() => actions.discard(draft)}>{t("apps.preview.discard")}</Button>
          </div>
        ) : null}
        <dl>
          <Fact label={t("apps.store.fact_opens")}>{t(page ? (item.kind === "builtin" ? "apps.store.opens_page" : "apps.store.opens_both") : "apps.project_only")}</Fact>
          {app && (reads.length || writes.length) ? (
            <Fact label={t("apps.store.fact_data")}>
              {writes.length ? <p>{t("apps.store.data_writes", { objects: objectNames(app, writes) })}</p> : null}
              {reads.length ? <p className="text-muted-foreground">{t("apps.store.data_reads", { objects: objectNames(app, reads) })}</p> : null}
            </Fact>
          ) : null}
          {local || (item.kind === "preview") ? (
            <Fact label={t("apps.store.fact_status")}>
              <span className="inline-flex items-center gap-2">
                <span aria-hidden className={cn("size-1.5 rounded-full", (draft ?? local)?.health === "ok" ? "bg-green-9" : (draft ?? local)?.health === "failing" ? "bg-amber-9" : "bg-muted-foreground/40")} />
                {t((draft ?? local)?.health === "ok" ? "apps.health_ok" : (draft ?? local)?.health === "failing" ? "apps.health_failing" : "apps.health_unchecked")}
              </span>
            </Fact>
          ) : null}
          {local?.hub && actions.canShare ? <Fact label={t("apps.store.fact_shared")}>{t("apps.shared_with_firm", { version: local.hub.version })} <span className="text-muted-foreground">{t("apps.shared_visibility")}</span></Fact> : null}
          {item.kind === "firm" ? (
            <Fact label={t("apps.firm_title")}>{t(item.firm.installation === "automatic" ? "apps.firm_automatic" : item.firm.added ? "apps.store.firm_added" : "apps.store.firm_offered")}</Fact>
          ) : null}
        </dl>
        {item.kind === "firm" && !item.firm.installed && item.firm.issues.length ? <p className="text-sm text-muted-foreground">{t("apps.firm_refused")}</p> : null}
        <AppIssueDetails issues={issues} align="start" />
      </div>
    </>
  );
}
