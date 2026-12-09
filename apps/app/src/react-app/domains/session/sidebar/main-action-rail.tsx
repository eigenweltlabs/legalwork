import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { useRequestsAvailable } from "../../requests/requests-access";
import { Grid2x2Plus, Settings } from "lucide-react";
import { toast } from "sonner";
import { desktopBridge } from "@/app/lib/desktop";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isElectronRuntime } from "@/app/utils";
import { timePage } from "../../back-office/time-routes";
import { useLocation, useNavigate } from "react-router-dom";
import type { AssistantProfile } from "@legalwork/types/main-assistant";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useShellConfig, type RailKey, type ShellNavKey, type ShellWindowNavKey } from "../../../shell/shell-config";
import { AppIcon } from "../../apps/app-icon";
import { useApps } from "../../apps/app-queries";
import { isAppRailKey, railAppId } from "../../apps/app-rail";
import { useUnavailableBuiltinApps } from "../../apps/builtin-apps";
import { SupportMenu } from "./support-menu";
import { AssistantAvatar } from "./assistant-appearance";
import { SIDEBAR_ITEMS } from "./sidebar-customization";
import { useControlAction, type LegalworkControlAction } from "../../../shell/control/control-provider";

const RAIL_BUTTON_CLASS = "relative size-9 cursor-pointer rounded-lg text-muted-foreground hover:bg-foreground/10 hover:text-foreground active:bg-foreground/15";
const RAIL_BUTTON_ACTIVE_CLASS = "bg-sidebar-accent text-foreground";

type MainRailAction = {
  onClick: () => void;
  active?: boolean;
  available?: boolean;
  disabled?: boolean;
};

// Every screen that shows the rail must say what each entry does, so none drops out.
// Back Office, Time tracking and pinned apps open the same way everywhere: the rail knows them itself.
export type MainRailActions = Record<ShellWindowNavKey, MainRailAction> & {
  navAssistant: MainRailAction & { profile?: AssistantProfile; unread?: boolean };
};

const WINDOW_PAGES = {
  navHome: "home", navScheduled: "scheduled", navCalendar: "calendar", navProjects: "projects", navWorkflows: "workflows",
  navTasks: "tasks", navRecorder: "recorder", navWikis: "wikis", navEvaluations: "evals",
} satisfies Record<ShellWindowNavKey, Parameters<typeof desktopBridge.openAppWindow>[0]["page"]>;

function opensInNewWindow(key: ShellNavKey): key is ShellWindowNavKey {
  return Object.hasOwn(WINDOW_PAGES, key);
}

function openNavWindow(key: ShellWindowNavKey) {
  void desktopBridge.openAppWindow({ page: WINDOW_PAGES[key] }).catch(() => {
    toast.error(t("projects.open_in_new_window_failed"));
  });
}

export function MainActionRail({ client, workspaceId, actions, onOpenSettings, settingsActive = false, unreadTasks = 0, children }: {
  client: LegalworkServerClient | null;
  workspaceId: string;
  actions: MainRailActions;
  onOpenSettings?: () => void;
  settingsActive?: boolean;
  unreadTasks?: number;
  children: ReactNode;
}) {
  const { config } = useShellConfig();
  const requestsAvailable = useRequestsAvailable(client, workspaceId);
  const { apps } = useApps(client);
  const navigate = useNavigate();
  const location = useLocation();
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const openSettings = useCallback(() => {
    if (onOpenSettings) onOpenSettings();
    else navigate("/settings/general");
  }, [navigate, onOpenSettings]);
  const settingsAction = useMemo<LegalworkControlAction>(() => ({
    id: "navigation.settings.open",
    label: t("status.settings"),
    description: "Open Settings using the button above the account button in the navigation rail.",
    sideEffect: "navigation",
    targetRef: settingsButtonRef,
    execute: openSettings,
  }), [openSettings]);
  useControlAction(settingsAction);
  // An open app lights its own entry; the App library lights its link. An app that is not pinned lights nothing.
  const openAppId = /^\/apps\/([^/]+)/.exec(location.pathname)?.[1];
  const navigation: Partial<Record<ShellNavKey, MainRailAction>> = {
    ...actions,
    navRequests: { onClick: () => navigate("/requests"), active: location.pathname === "/requests", available: requestsAvailable },
    navBackOffice: { onClick: () => navigate("/back-office/matters"), active: location.pathname.startsWith("/back-office") && !timePage(location.pathname) },
    navFiles: { onClick: () => navigate("/files"), active: location.pathname === "/files" },
    navTimeTracking: { onClick: () => navigate("/time"), active: Boolean(timePage(location.pathname)) },
  };
  // What the firm switched off, or this member cannot use, leaves the rail.
  const unavailable = useUnavailableBuiltinApps(client, workspaceId);
  // LegalWork's own entries and pinned apps are one kind of thing on the rail: the same button, icon size and tint.
  const entry = (key: RailKey): { action: MainRailAction; label: string; icon: ReactNode } | null => {
    if (isAppRailKey(key)) {
      // Pinned, but not on this computer (yet, or any more): it keeps its place for when it is back.
      const app = apps.find(item => item.id === railAppId(key));
      return app ? { action: { onClick: () => navigate(`/apps/${app.id}`), active: openAppId === app.id }, label: app.name, icon: <AppIcon app={app} /> } : null;
    }
    const action = navigation[key];
    if (!action || !config[key] || action.available === false || unavailable[key]) return null;
    const Icon = key === "navAssistant" ? null : SIDEBAR_ITEMS[key].icon;
    return {
      action,
      label: (key === "navAssistant" ? actions.navAssistant.profile?.name : undefined) ?? t(SIDEBAR_ITEMS[key].label),
      icon: Icon ? <Icon className="size-[18px]" strokeWidth={1.6} /> : <AssistantAvatar icon={actions.navAssistant.profile?.icon} />,
    };
  };
  return (
    <nav aria-label={t("sidebar.main_actions")} className="flex w-[var(--lw-window-left-rail-width)] shrink-0 flex-col items-center gap-1.5 px-1 py-2 mac:titlebar-no-drag">
      {/* Pinned apps make the list as long as the member likes: it scrolls, and Help, Settings and the account stay in reach. */}
      <div className="no-scrollbar -my-0.5 flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto py-0.5">
      {config.navOrder.map(key => {
        const shown = entry(key);
        if (!shown) return null;
        const { action, label, icon } = shown;
        const assistant = key === "navAssistant" ? actions.navAssistant : undefined;
        return (
          <Tooltip key={key}>
            <TooltipTrigger render={<Button variant="ghost" size="icon"
              className={cn(RAIL_BUTTON_CLASS, action.active && RAIL_BUTTON_ACTIVE_CLASS)}
              aria-label={label} aria-pressed={assistant ? undefined : Boolean(action.active)} aria-current={assistant?.active ? "page" : undefined}
              disabled={action.disabled} onClick={action.onClick} onDoubleClick={isElectronRuntime() && !isAppRailKey(key) && opensInNewWindow(key) ? () => openNavWindow(key) : undefined} />}>
              {icon}
              {assistant?.unread && <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-green-9" role="img" aria-label={t("assistant.unread_activity")} title={t("assistant.unread_activity")} />}
              {key === "navTasks" && unreadTasks > 0 && !action.active && <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />}
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={10}>{label}</TooltipContent>
          </Tooltip>
        );
      })}
      {/* The way to every app, LegalWork's and the member's: not one of them, so it always ends the list. */}
      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="icon" className={cn(RAIL_BUTTON_CLASS, location.pathname === "/apps" && RAIL_BUTTON_ACTIVE_CLASS)}
          aria-label={t("apps.title")} aria-pressed={location.pathname === "/apps"} onClick={() => navigate("/apps")} />}>
          <Grid2x2Plus className="size-[18px]" strokeWidth={1.6} />
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={10}>{t("apps.title")}</TooltipContent>
      </Tooltip>
      </div>
      <div className="mt-auto flex shrink-0 flex-col items-center gap-1.5 pt-4">
        <SupportMenu client={client} workspaceId={workspaceId} onAsk={() => navigate("/home", { state: { askLegalWork: true } })} />
        <Tooltip>
          <TooltipTrigger render={<Button ref={settingsButtonRef} variant="ghost" size="icon" className={cn("size-9 rounded-lg text-muted-foreground hover:bg-foreground/10 hover:text-foreground active:bg-foreground/15", settingsActive && "bg-sidebar-accent text-foreground")} aria-label={t("status.settings")} aria-pressed={settingsActive} onClick={openSettings} />}>
            <Settings className="size-[18px]" strokeWidth={1.6} />
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={10}>{t("status.settings")}</TooltipContent>
        </Tooltip>
        {children}
      </div>
    </nav>
  );
}
