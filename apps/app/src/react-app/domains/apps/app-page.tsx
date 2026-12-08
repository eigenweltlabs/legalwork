import { useState } from "react";
import { FolderSync, LayoutGrid, Loader2, MoreHorizontal, RotateCw } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { t } from "@/i18n";
import { PanelHeader } from "@/react-app/design-system/panel-chrome";
import { appPageId } from "../../shell/workspace-routes";
import { AppFrame } from "./app-frame";
import { AppIcon } from "./app-icon";
import { AppLibrary, type BuiltinAppOpeners } from "./app-library";
import { useApps } from "./app-queries";
import { useRegisterApp } from "./app-register";
import { AppNotice, AppsLoadFailed, AppUnavailable } from "./app-states";

/** What `/apps` shows: the App library, or under `/apps/:appId` that app. */
export function AppsPage({ client, workspaceId, assistantIcon, openBuiltin }: { client: LegalworkServerClient | null; workspaceId: string; assistantIcon?: AssistantIcon; openBuiltin: BuiltinAppOpeners }) {
  const appId = appPageId(useLocation().pathname);
  return appId ? <AppPage key={appId} client={client} appId={appId} /> : <AppLibrary client={client} workspaceId={workspaceId} assistantIcon={assistantIcon} openBuiltin={openBuiltin} />;
}

/** An app on a page of its own. */
export function AppPage({ client, appId }: { client: LegalworkServerClient | null; appId: string }) {
  const navigate = useNavigate();
  const { apps, isLoading, error } = useApps(client);
  const register = useRegisterApp(client);
  const [reloads, setReloads] = useState(0);
  // The title the app gave its page, for the version of the app that gave it.
  const [titled, setTitled] = useState<{ digest: string; title: string } | null>(null);
  const app = apps.find((item) => item.id === appId);
  if (!client || (!app && isLoading)) {
    return (
      <div role="status" aria-label={t("apps.frame.loading")} className="flex h-full items-center justify-center bg-background">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (!app) return <div className="flex h-full flex-col bg-background">{error ? <AppsLoadFailed baseUrl={client.baseUrl} /> : <AppUnavailable />}</div>;
  if (!app.surfaces.includes("page"))
    return <div className="flex h-full flex-col bg-background"><AppNotice title={t("apps.project_only_title", { name: app.name })} description={t("apps.project_only")} /></div>;
  const sourcePath = app.origin === "local" ? app.sourcePath : null;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PanelHeader title={(titled?.digest === app.digest && titled.title) || app.name} icon={<AppIcon app={app} className="size-4 text-muted-foreground" />}>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("apps.page.menu")} title={t("apps.page.menu")} />}><MoreHorizontal /></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => setReloads((count) => count + 1)}><RotateCw />{t("apps.page.reload")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => navigate("/apps")}><LayoutGrid />{t("apps.page.open_library")}</DropdownMenuItem>
            {sourcePath ? <DropdownMenuItem disabled={register.pending} onClick={() => register.run(sourcePath)}><FolderSync />{t("apps.register_again")}</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </PanelHeader>
      {register.refused ? <div className="border-b border-border/70 p-4">{register.refused}</div> : null}
      <AppFrame key={reloads} client={client} appId={appId} surface="page" className="min-h-0 flex-1"
        onTitle={(title) => setTitled({ digest: app.digest, title })} />
    </div>
  );
}
