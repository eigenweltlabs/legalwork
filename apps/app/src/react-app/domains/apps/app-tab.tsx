import { useCallback, useEffect, useMemo, useRef } from "react";
import { Loader2 } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { z } from "@legalwork/types/back-office";

import type { AppBuild, AppDraft } from "@legalwork/types/apps";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { useControlAction, type LegalworkControlAction } from "../../shell/control/control-provider";
import { workspaceSessionRoute } from "../../shell/workspace-routes";
import { appPanelTab, usePanelTabStore, workspacePanelKey, type AppPanelTab } from "../session/panel/panel-tab-store";
import { AppFrame } from "./app-frame";
import { useAppMutations, useApps } from "./app-queries";

/**
 * An app as a tab of a project. The tab is named by the app, or after it.
 * While the app has a preview (an agent built or changed it and the member has
 * not saved that yet), the tab shows the preview, with the way to save it,
 * and follows it while the agent changes it.
 */
export function AppProjectTab({ client, scope, tab, project }: {
  client: LegalworkServerClient;
  scope: string;
  tab: AppPanelTab;
  project: { id: string; name: string } | null;
}) {
  const { apps, drafts, builds } = useApps(client);
  const draft = drafts.find((app) => app.id === tab.appId);
  const saved = apps.find((app) => app.id === tab.appId);
  const build = builds.find((each) => each.id === tab.appId && each.workspaceId === workspaceOfPanel(scope));
  const name = (draft ?? saved)?.name;
  // A preview that is discarded (here, in the App library or by another window) takes its tab with it, unless a
  // saved version is left to show: an empty tab that says the app is not available helps nobody.
  const previewed = useRef(false);
  useEffect(() => {
    if (draft) previewed.current = true;
    else if (previewed.current && !saved) usePanelTabStore.getState().closeTab(scope, tab.id);
  }, [draft, saved, scope, tab.id]);
  const titled = useRef(false);
  useEffect(() => {
    if (name && !titled.current) usePanelTabStore.getState().updateTabLabel(scope, tab.id, name);
  }, [name, scope, tab.id]);
  const onTitle = useCallback((title: string) => {
    titled.current = title !== "";
    if (title || name) usePanelTabStore.getState().updateTabLabel(scope, tab.id, title || name || "");
  }, [name, scope, tab.id]);
  return (
    <div className="flex size-full min-h-0 flex-col">
      {draft ? <AppPreviewBar client={client} draft={draft} update={saved !== undefined} build={build} /> : null}
      <div className="min-h-0 flex-1">
        <AppFrame client={client} appId={tab.appId} surface="project" project={project} workspaceId={workspaceOfPanel(scope)} draft={draft !== undefined} onTitle={onTitle} />
      </div>
    </div>
  );
}

/**
 * Above a preview: what the member is looking at, and Save, which makes it
 * their app or its new version. While the agent changes the app, a quiet word
 * of the build under way, or of a change that does not build yet (the
 * preview shows the state before it).
 */
function AppPreviewBar({ client, draft, update, build }: { client: LegalworkServerClient; draft: AppDraft; update: boolean; build: AppBuild | undefined }) {
  const { saveDraft, discardDraft } = useAppMutations(client);
  const busy = saveDraft.isPending || discardDraft.isPending;
  const failed = (error: unknown) => toast.error(error instanceof Error ? error.message : t("apps.action_failed"));
  const errors = build?.issues.filter((issue) => issue.severity === "error").length ?? 0;
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border bg-muted/40 px-3 py-1.5 text-[13px]">
      <span className="min-w-0 flex-1 text-muted-foreground">
        {t(update ? "apps.preview.changed" : "apps.preview.new")}
        {build?.state === "building"
          ? <span className="ml-2 inline-flex items-center gap-1"><Loader2 className="size-3 animate-spin" />{t("apps.preview.building")}</span>
          : build?.state === "failed" ? <span className="ml-2">{t("apps.preview.build_failed", { count: errors })}</span> : null}
      </span>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => discardDraft.mutate(draft.id, { onSuccess: () => toast(t("apps.preview.discarded")), onError: failed })}>{t("apps.preview.discard")}</Button>
      <Button size="sm" disabled={busy} aria-busy={saveDraft.isPending}
        onClick={() => saveDraft.mutate(draft.id, { onSuccess: () => toast.success(t("apps.preview.saved", { name: draft.name })), onError: failed })}>
        {t(update ? "apps.preview.save_version" : "apps.preview.save")}
      </Button>
    </div>
  );
}

/** The project whose workbench a panel belongs to; null for any other panel. */
const workspaceOfPanel = (scope: string) => (scope.startsWith("workspace:") ? scope.slice("workspace:".length) : null);

/** The previews of `here` that are new since `before` was noted; none when nothing was noted yet. */
export function previewsToShow<T extends Pick<AppDraft, "id">>(before: ReadonlySet<string> | null, here: readonly T[]): T[] {
  return before ? here.filter((draft) => !before.has(draft.id)) : [];
}

/**
 * A preview an agent just made in this project opens beside the chat. A
 * change to it does not bring it to the front again: LegalWork builds it anew
 * after every change the agent makes, and the member may be reading something
 * else meanwhile (the chat's card opens it again). Previews that were already
 * there when the project was opened stay as the member left them.
 */
export function useAppPreviewTabs(client: LegalworkServerClient | null, workspaceId: string | null, onShow: () => void) {
  const { drafts, isLoading } = useApps(client);
  const shown = useRef<{ workspaceId: string; states: Set<string> } | null>(null);
  const show = useRef(onShow);
  show.current = onShow;
  useEffect(() => {
    if (!workspaceId || isLoading) return;
    const here = drafts.filter((draft) => draft.workspaceId === workspaceId);
    const before = shown.current?.workspaceId === workspaceId ? shown.current.states : null;
    shown.current = { workspaceId, states: new Set(here.map((draft) => draft.id)) };
    for (const draft of previewsToShow(before, here)) {
      usePanelTabStore.getState().openTab(workspacePanelKey(workspaceId), appPanelTab(draft.id, draft.name), undefined, undefined, { besideChat: true });
      show.current();
    }
  }, [drafts, isLoading, workspaceId]);
}

const openAppArgs = z.object({ appId: z.string().trim().min(1), workspaceId: z.string().trim().min(1).optional() });

/**
 * Lets an agent show an app it registered: on a page of its own, or as a tab
 * of a project. `shownWorkspaceId` is the project whose workbench this window
 * shows, and `onShow` brings its tabs to the front.
 */
export function useOpenAppAction(client: LegalworkServerClient | null, shownWorkspaceId: string, onShow: () => void) {
  const navigate = useNavigate();
  const location = useLocation();
  const latest = useRef({ client, shownWorkspaceId, onShow, pathname: location.pathname });
  latest.current = { client, shownWorkspaceId, onShow, pathname: location.pathname };
  const available = client !== null;
  const action = useMemo<LegalworkControlAction | null>(() => available ? {
    id: "apps.open",
    label: t("apps.open_action"),
    description: "Open a LegalWork app. With the ID of a project it opens as a tab in that project (a preview that is not saved yet opens only this way); without, on a page of its own.",
    sideEffect: "navigation",
    requiresArgs: true,
    args: [
      { name: "appId", type: "string", required: true, description: "The app's ID, as in its app.json." },
      { name: "workspaceId", type: "string", description: "The project to open the app in, as a tab." },
    ],
    execute: async (args) => {
      const current = latest.current;
      const input = openAppArgs.safeParse(args);
      if (!current.client || !input.success) throw new Error("Pass appId: the ID of a registered app.");
      const { appId, workspaceId } = input.data;
      // The registry itself: the agent may have registered the app a moment ago.
      const registry = await current.client.listAppsAndDrafts();
      const saved = registry.apps.find((item) => item.id === appId);
      const app = registry.drafts.find((item) => item.id === appId) ?? saved;
      if (!app) throw new Error(`No app "${appId}" is registered. Register its folder first.`);
      if (!workspaceId) {
        if (!saved) throw new Error(`The app "${appId}" is a preview the user has not saved yet. Pass workspaceId to open it in a project.`);
        if (!app.surfaces.includes("page")) throw new Error(`The app "${appId}" only opens inside a project. Pass workspaceId.`);
        navigate(`/apps/${encodeURIComponent(app.id)}`);
        return { opened: true, appId: app.id, surface: "page", health: app.health };
      }
      if (!(await current.client.listWorkspaces()).items.some((workspace) => workspace.id === workspaceId))
        throw new Error(`There is no project "${workspaceId}" on this computer.`);
      const tab = appPanelTab(app.id, app.name);
      usePanelTabStore.getState().openTab(workspacePanelKey(workspaceId), tab, undefined, undefined, { besideChat: true });
      const workbench = workspaceSessionRoute(workspaceId);
      if (workspaceId === current.shownWorkspaceId && latest.current.pathname.startsWith(workbench)) current.onShow();
      else navigate(`${workbench}?view=workspace`);
      return { opened: true, appId: app.id, surface: "project", workspaceId, tabId: tab.id, health: app.health };
    },
  } : null, [available, navigate]);
  useControlAction(action);
}
