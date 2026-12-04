import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AppWindow, FolderPlus, FolderSync, Loader2, MoreHorizontal, Share2, Trash2, Undo2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { AppDraft, AppSummary, FirmApp } from "@legalwork/types/apps";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import { pickDirectory } from "@/app/lib/desktop";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { IconTile, SectionHeading, Surface } from "@/react-app/design-system/surface";
import { isAppPinned, pinApp, unpinApp, useShellConfig, type ShellNavKey } from "../../shell/shell-config";
import { AppIcon } from "./app-icon";
import { BuiltinAppIcon } from "./app-picker";
import { refreshApps, useAppMutations, useApps, useFirmApps } from "./app-queries";
import { useRegisterApp } from "./app-register";
import { AppIssueDetails } from "./app-states";
import { BUILTIN_APPS, useUnavailableBuiltinApps } from "./builtin-apps";

const failed = (error: Error) => toast.error(t("apps.action_failed"), { description: error.message });

/** How each of LegalWork's own apps opens: what its button in the navigation rail does. */
export type BuiltinAppOpeners = Partial<Record<ShellNavKey, () => void>>;

/** Every app this member can use: LegalWork's, their firm's and their own, and what of it sits in the sidebar. */
export function AppLibrary({ client, assistantIcon, openBuiltin }: { client: LegalworkServerClient | null; assistantIcon?: AssistantIcon; openBuiltin: BuiltinAppOpeners }) {
  const register = useRegisterApp(client);
  const addFromFolder = async () => {
    const selection = await pickDirectory({ title: t("apps.add_folder_title") }).catch(() => null);
    const folder = Array.isArray(selection) ? selection[0] : selection;
    if (typeof folder === "string" && folder) register.run(folder);
  };
  return (
    <div className="@container h-full overflow-auto bg-background">
      <div className="lw-page-content lw-page-top flex flex-col gap-10 pb-10">
        <SectionHeading size="page" title={t("apps.title")} description={t("apps.subtitle")}
          action={isDesktopRuntime() && client ? (
            <Button variant="outline" disabled={register.pending} aria-busy={register.pending} onClick={() => void addFromFolder()}>
              {register.pending ? <Loader2 className="animate-spin" /> : <FolderPlus />}{t("apps.add_folder")}
            </Button>
          ) : null} />
        <BuiltinApps client={client} assistantIcon={assistantIcon} openBuiltin={openBuiltin} />
        <FirmApps client={client} />
        <LocalApps client={client} register={register} />
      </div>
    </div>
  );
}

function LibraryRow({ icon, name, meta, description, actions, children }: {
  icon: ReactNode;
  name: string;
  meta?: ReactNode;
  description?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3.5">
      <IconTile size="sm">{icon}</IconTile>
      <div className="grid min-w-48 flex-1 gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate text-sm font-medium">{name}</span>
          {meta}
        </div>
        {description ? <p className="text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
        {children}
      </div>
      {actions ? <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-1">{actions}</div> : null}
    </li>
  );
}

function LibraryList({ children }: { children: ReactNode }) {
  return <Surface><ul className="divide-y divide-border">{children}</ul></Surface>;
}

/** Adds an app to the navigation rail, or takes it off. */
function SidebarButton({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  return <Button variant="ghost" size="sm" aria-pressed={pinned} onClick={onToggle}>{t(pinned ? "apps.sidebar_remove" : "apps.sidebar_add")}</Button>;
}

function SidebarToggle({ appId }: { appId: string }) {
  const { config, update } = useShellConfig();
  const pinned = isAppPinned(config, appId);
  return <SidebarButton pinned={pinned} onToggle={() => update(pinned ? unpinApp(config, appId) : pinApp(config, appId))} />;
}

function OpenButton({ onOpen }: { onOpen: () => void }) {
  return <Button variant="outline" size="sm" onClick={onOpen}>{t("apps.open")}</Button>;
}

function HealthBadge({ health }: { health: AppSummary["health"] }) {
  return (
    <Badge variant="outline" className="gap-1.5 font-normal text-muted-foreground">
      <span aria-hidden className={cn("size-1.5 rounded-full", health === "ok" ? "bg-green-9" : health === "failing" ? "bg-amber-9" : "bg-muted-foreground/40")} />
      {t(health === "ok" ? "apps.health_ok" : health === "failing" ? "apps.health_failing" : "apps.health_unchecked")}
    </Badge>
  );
}

/** Save a preview to the library, or drop it. */
function PreviewActions({ client, draft, update }: { client: LegalworkServerClient | null; draft: AppDraft; update: boolean }) {
  const { saveDraft, discardDraft } = useAppMutations(client);
  const busy = saveDraft.isPending || discardDraft.isPending;
  return (
    <>
      <Button variant="outline" size="sm" disabled={busy} aria-busy={saveDraft.isPending}
        onClick={() => saveDraft.mutate(draft.id, { onSuccess: () => toast.success(t("apps.preview.saved", { name: draft.name })), onError: failed })}>
        {t(update ? "apps.preview.save_version" : "apps.preview.save")}
      </Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => discardDraft.mutate(draft.id, { onSuccess: () => toast(t("apps.preview.discarded")), onError: failed })}>{t("apps.preview.discard")}</Button>
    </>
  );
}

function LocalApps({ client, register }: { client: LegalworkServerClient | null; register: ReturnType<typeof useRegisterApp> }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { config, update } = useShellConfig();
  const { apps, drafts, isLoading, error } = useApps(client);
  const firm = useFirmApps(client);
  const { remove, share, unshare } = useAppMutations(client);
  const [confirm, setConfirm] = useState<{ action: "remove" | "share"; app: AppSummary } | null>(null);
  const local = apps.filter((app) => app.origin === "local");
  // What an agent built that was never saved: listed, so that it is not lost with its tab.
  const unsaved = drafts.filter((draft) => !apps.some((app) => app.id === draft.id));
  const confirmed = () => {
    if (!confirm) return;
    const { action, app } = confirm;
    setConfirm(null);
    if (action === "share") share.mutate(app.id, { onSuccess: () => toast.success(t("apps.share_done", { name: app.name })), onError: failed });
    else remove.mutate(app.id, {
      onSuccess: () => {
        update(unpinApp(config, app.id));
        toast.success(t("apps.remove_done", { name: app.name }));
      },
      onError: failed,
    });
  };
  return (
    <section className="grid gap-4">
      <SectionHeading title={t("apps.mine_title")} description={t("apps.mine_description")} />
      {register.refused}
      {local.length || unsaved.length ? (
        <LibraryList>
          {unsaved.map((draft) => (
            <LibraryRow key={`preview:${draft.id}`} icon={<AppIcon svg={draft.icon} className="size-4" />} name={draft.name} description={draft.description}
              meta={<Badge variant="outline">{t("apps.preview.badge")}</Badge>}
              actions={<PreviewActions client={client} draft={draft} update={false} />}>
              <p className="text-xs leading-5 text-muted-foreground">{t("apps.preview.open_hint")}</p>
              <AppIssueDetails issues={draft.health === "failing" ? draft.issues : []} align="start" />
            </LibraryRow>
          ))}
          {local.map((app) => {
            const page = app.surfaces.includes("page");
            const sourcePath = app.sourcePath;
            const draft = drafts.find((item) => item.id === app.id);
            return (
              <LibraryRow key={app.id} icon={<AppIcon svg={app.icon} className="size-4" />} name={app.name} description={app.description}
                meta={<><span className="text-xs tabular-nums text-muted-foreground">v{app.version}</span><HealthBadge health={app.health} /></>}
                actions={<>
                  {page ? <OpenButton onOpen={() => navigate(`/apps/${encodeURIComponent(app.id)}`)} /> : null}
                  {page ? <SidebarToggle appId={app.id} /> : null}
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("apps.more", { name: app.name })} title={t("apps.more", { name: app.name })} />}><MoreHorizontal /></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {firm.available ? <>
                        {/* The summary does not say whether the firm has this version, so sharing again is always offered. */}
                        <DropdownMenuItem onClick={() => setConfirm({ action: "share", app })}><Share2 />{t(app.hub ? "apps.share_again" : "apps.share")}</DropdownMenuItem>
                        {app.hub ? <DropdownMenuItem onClick={() => unshare.mutate(app.id, { onSuccess: () => toast.success(t("apps.unshare_done", { name: app.name })), onError: failed })}><Undo2 />{t("apps.unshare")}</DropdownMenuItem> : null}
                        <DropdownMenuSeparator />
                      </> : null}
                      {sourcePath ? <DropdownMenuItem disabled={register.pending} onClick={() => register.run(sourcePath)}><FolderSync />{t("apps.register_again")}</DropdownMenuItem> : null}
                      <DropdownMenuItem variant="destructive" onClick={() => setConfirm({ action: "remove", app })}><Trash2 />{t("common.remove")}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>}>
                {page ? null : <p className="text-xs leading-5 text-muted-foreground">{t("apps.project_only")}</p>}
                {draft ? (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <p className="text-xs leading-5 text-muted-foreground">{t("apps.preview.unsaved_changes")} · {t("apps.preview.open_hint")}</p>
                    <PreviewActions client={client} draft={draft} update />
                  </div>
                ) : null}
                {app.hub && firm.available ? <p className="text-xs leading-5 text-muted-foreground">{t("apps.shared_with_firm", { version: app.hub.version })} · {t("apps.shared_visibility")}</p> : null}
                {/* Registration warnings stay on an app that runs fine (data it asked for and got): only a failing app shows them. */}
                <AppIssueDetails issues={app.health === "failing" ? app.issues : []} align="start" />
              </LibraryRow>
            );
          })}
        </LibraryList>
      ) : isLoading ? (
        <div role="status" aria-label={t("common.loading")} className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
      ) : error ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{t("apps.load_failed")}</EmptyTitle>
            <EmptyDescription>{error instanceof Error ? error.message : null}</EmptyDescription>
          </EmptyHeader>
          {client ? <Button variant="outline" size="sm" onClick={() => void refreshApps(queryClient, client.baseUrl)}>{t("apps.frame.retry")}</Button> : null}
        </Empty>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><AppWindow /></EmptyMedia>
            <EmptyTitle>{t("apps.mine_empty_title")}</EmptyTitle>
            <EmptyDescription>{t("apps.mine_empty_body")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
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
    </section>
  );
}

function FirmApps({ client }: { client: LegalworkServerClient | null }) {
  const navigate = useNavigate();
  const { apps } = useApps(client);
  const firm = useFirmApps(client);
  const { setFirmAppAdded } = useAppMutations(client);
  if (!firm.available) return null;
  const sharedBy = (app: FirmApp) => app.own ? t("apps.firm_shared_by_you") : app.sharedBy ? t("apps.firm_shared_by", { name: app.sharedBy }) : null;
  return (
    <section className="grid gap-4">
      <SectionHeading title={t("apps.firm_title")} description={t("apps.firm_description")} />
      {firm.apps.length ? (
        <LibraryList>
          {firm.apps.map((item) => {
            // What this computer registered of it: its name and icon, and what opens.
            const app = item.installed ? apps.find((candidate) => candidate.hub?.id === item.hubId) : undefined;
            const page = app?.surfaces.includes("page");
            const changing = setFirmAppAdded.isPending && setFirmAppAdded.variables?.hubId === item.hubId;
            return (
              <LibraryRow key={item.hubId} icon={app ? <AppIcon svg={app.icon} className="size-4" /> : <AppWindow />} name={app?.name ?? item.id} description={item.description}
                meta={item.installation === "automatic" ? <Badge variant="outline" className="font-normal text-muted-foreground">{t("apps.firm_automatic")}</Badge> : null}
                actions={<>
                  {app && page ? <OpenButton onOpen={() => navigate(`/apps/${encodeURIComponent(app.id)}`)} /> : null}
                  {app && page ? <SidebarToggle appId={app.id} /> : null}
                  {item.installation === "optional" ? (
                    <Button variant={item.added ? "ghost" : "outline"} size="sm" disabled={changing} aria-busy={changing}
                      onClick={() => setFirmAppAdded.mutate({ hubId: item.hubId, added: !item.added }, { onError: failed })}>
                      {changing ? <Loader2 className="animate-spin" /> : null}{t(item.added ? "common.remove" : "common.add")}
                    </Button>
                  ) : null}
                </>}>
                {sharedBy(item) ? <p className="text-xs leading-5 text-muted-foreground">{sharedBy(item)}</p> : null}
                {app && !page ? <p className="text-xs leading-5 text-muted-foreground">{t("apps.project_only")}</p> : null}
                {!item.installed && item.issues.length ? <p className="text-xs leading-5 text-muted-foreground">{t("apps.firm_refused")}</p> : null}
                <AppIssueDetails issues={item.installed ? [] : item.issues} align="start" />
              </LibraryRow>
            );
          })}
        </LibraryList>
      ) : <p className="text-sm text-muted-foreground">{t("apps.firm_empty")}</p>}
    </section>
  );
}

/** LegalWork's own apps, as the same cards as the others: open, and in the sidebar or not. */
function BuiltinApps({ client, assistantIcon, openBuiltin }: { client: LegalworkServerClient | null; assistantIcon?: AssistantIcon; openBuiltin: BuiltinAppOpeners }) {
  const { config, update } = useShellConfig();
  const unavailable = useUnavailableBuiltinApps(client);
  return (
    <section className="grid gap-4">
      <SectionHeading title={t("apps.builtin_title")} description={t("apps.builtin_description")} />
      <LibraryList>
        {BUILTIN_APPS.filter((app) => !unavailable[app.key]).map((app) => {
          const open = openBuiltin[app.key];
          return (
            <LibraryRow key={app.key} icon={<BuiltinAppIcon appKey={app.key} assistantIcon={assistantIcon} />} name={t(app.labelKey)} description={t(app.descriptionKey)}
              actions={<>
                {open ? <OpenButton onOpen={open} /> : null}
                <SidebarButton pinned={config[app.key]} onToggle={() => update({ [app.key]: !config[app.key] })} />
              </>} />
          );
        })}
      </LibraryList>
    </section>
  );
}
