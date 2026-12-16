import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useRequestsAvailable } from "../../requests/requests-access";
import { ChevronRight, Ellipsis, LayoutGrid, Pin, PinOff, Settings } from "lucide-react";
import { toast } from "sonner";
import { desktopBridge } from "@/app/lib/desktop";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isElectronRuntime } from "@/app/utils";
import { timePage } from "../../back-office/time-routes";
import { useLocation, useNavigate } from "react-router-dom";
import type { AssistantProfile } from "@legalwork/types/main-assistant";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { isAppPinned, isFixedNavKey, pinApp, reorderRail, unpinApp, useShellConfig, type RailKey, type ShellNavKey, type ShellWindowNavKey } from "../../../shell/shell-config";
import { AppIcon } from "../../apps/app-icon";
import { useApps } from "../../apps/app-queries";
import { appRailKey, isAppRailKey, railAppId } from "../../apps/app-rail";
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

/** Keep the buttons in place during the gesture so pointer capture survives
 * fast moves. Commit once on release, even if several slots were crossed. */
function ReorderableRail({ items, onReorder, children }: {
  items: RailKey[]; onReorder: (items: RailKey[]) => void; children: (key: RailKey) => ReactNode;
}) {
  const start = useRef<{ key: RailKey; y: number; pointer: number; pitch: number } | null>(null);
  const dragged = useRef(false);
  const [drag, setDrag] = useState<{ from: number; to: number; offset: number; pitch: number } | null>(null);
  const move = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || to >= items.length) return;
    const next = [...items];
    next.splice(to, 0, ...next.splice(from, 1));
    onReorder(next);
  };
  const position = (pointer: number, y: number) => {
    const origin = start.current;
    if (!origin || origin.pointer !== pointer) return null;
    const from = items.indexOf(origin.key);
    const offset = y - origin.y;
    if (from < 0 || (!dragged.current && Math.abs(offset) < 5)) return null;
    dragged.current = true;
    const pitch = origin.pitch;
    const to = Math.max(0, Math.min(items.length - 1, from + Math.round(offset / pitch)));
    return { from, to, offset, pitch };
  };
  return <div className="flex shrink-0 flex-col items-center gap-1.5" onKeyDownCapture={() => { dragged.current = false; }}
    onPointerMove={event => {
      const cursor = position(event.pointerId, event.clientY);
      if (cursor) setDrag(cursor);
    }}
    onPointerUp={event => {
      const cursor = position(event.pointerId, event.clientY);
      if (cursor) move(cursor.from, cursor.to);
      start.current = null;
      setDrag(null);
    }}
    onPointerCancel={() => { start.current = null; setDrag(null); }}
    onClickCapture={event => {
      if (dragged.current && event.detail > 0) { event.preventDefault(); event.stopPropagation(); }
    }}>
    {items.map((key, index) => {
      const held = drag?.from === index;
      const shift = !drag ? 0 : held ? drag.offset
        : index > drag.from && index <= drag.to ? -drag.pitch
        : index < drag.from && index >= drag.to ? drag.pitch : 0;
      return <div key={key} className={cn("relative flex size-9 touch-none select-none items-center justify-center rounded-lg",
        held ? "z-10 bg-sidebar shadow-md" : drag && "transition-transform duration-150")}
        style={{ transform: shift ? "translateY(" + shift + "px)" : undefined }}
        onKeyDown={event => {
          if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          move(index, index + (event.key === "ArrowUp" ? -1 : 1));
        }}
        onPointerDownCapture={event => {
          dragged.current = false;
          const item = event.currentTarget;
          if (!event.isPrimary || event.button !== 0 || !item.parentElement || !(event.target instanceof Element) || !item.contains(event.target)) return;
          const pitch = item.offsetHeight + (parseFloat(getComputedStyle(item.parentElement).rowGap) || 0);
          start.current = { key, pointer: event.pointerId, y: event.clientY, pitch };
          event.target.setPointerCapture(event.pointerId);
        }}>
        {children(key)}
      </div>;
    })}
  </div>;
}

function RailAction({ unpin, children }: { unpin?: () => void; children: ReactNode }) {
  if (!unpin) return children;
  return <ContextMenu>
    <ContextMenuTrigger className="flex">{children}</ContextMenuTrigger>
    <ContextMenuContent>
      <ContextMenuItem onClick={unpin}><PinOff />{t("apps.sidebar_remove")}</ContextMenuItem>
    </ContextMenuContent>
  </ContextMenu>;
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
  const { config, update } = useShellConfig();
  const [moreOpen, setMoreOpen] = useState(false);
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
  const openAppId = /^\/apps\/([^/]+)/.exec(location.pathname)?.[1];
  const navigation: Partial<Record<ShellNavKey, MainRailAction>> = {
    ...actions,
    navStore: { onClick: () => navigate("/apps"), active: location.pathname === "/apps" },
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
      return app?.surfaces.includes("page") ? { action: { onClick: () => navigate(`/apps/${app.id}`), active: openAppId === app.id }, label: app.name, icon: <AppIcon app={app} /> } : null;
    }
    const action = navigation[key];
    if (!action || action.available === false || unavailable[key]) return null;
    const Icon = key === "navAssistant" ? null : SIDEBAR_ITEMS[key].icon;
    return {
      action,
      label: (key === "navAssistant" ? actions.navAssistant.profile?.name : undefined) ?? t(SIDEBAR_ITEMS[key].label),
      icon: Icon ? <Icon className="size-[18px]" strokeWidth={1.6} /> : <AssistantAvatar icon={actions.navAssistant.profile?.icon} />,
    };
  };
  const pinned = (key: RailKey) => isAppRailKey(key) ? isAppPinned(config, railAppId(key)) : config[key];
  const visible = config.navOrder.filter(key => pinned(key) && entry(key));
  const moreKeys = config.navOrder.filter(key => !isAppRailKey(key) && key !== "navStore" && !pinned(key) && entry(key));
  const personal = apps.filter(app => app.surfaces.includes("page") && !isAppPinned(config, app.id)).map(app => appRailKey(app.id));
  const togglePin = (key: RailKey) => {
    if (isAppRailKey(key)) {
      update(pinned(key) ? unpinApp(config, railAppId(key)) : pinApp(config, railAppId(key)));
    } else {
      update(config[key] ? { [key]: false } : { [key]: true, navOrder: [...config.navOrder.filter(item => item !== key), key] });
    }
  };
  const menuRow = (key: RailKey) => {
    const item = entry(key);
    if (!item || pinned(key)) return null;
    const { action, label, icon } = item;
    const pinLabel = t("sidebar.pin_app", { name: label });
    return (
      <div key={key} className="flex items-center rounded-lg hover:bg-muted/70 focus-within:bg-muted/70">
        <button type="button" className="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left disabled:opacity-50"
          disabled={action.disabled} aria-current={action.active ? "page" : undefined} onClick={() => { setMoreOpen(false); action.onClick(); }}>
          <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">{icon}</span>
          <span className="truncate">{label}</span>
          {key === "navTasks" && unreadTasks > 0 && <span className="text-xs text-muted-foreground">{unreadTasks}</span>}
        </button>
        <Button size="icon" variant="ghost" className="mr-0.5 size-8 text-muted-foreground"
          aria-label={pinLabel} title={pinLabel} onClick={() => togglePin(key)}>
          <Pin className="size-3.5" />
        </Button>
      </div>
    );
  };
  const hiddenActive = [...moreKeys, ...personal, "navStore" as const].some(key => !pinned(key) && entry(key)?.action.active);
  return (
    <nav aria-label={t("sidebar.main_actions")} className="flex w-[var(--lw-window-left-rail-width)] shrink-0 flex-col items-center gap-1.5 px-1 py-2 mac:titlebar-no-drag">
      {/* Pinned apps make the list as long as the member likes: it scrolls, and Help, Settings and the account stay in reach. */}
      <div className="no-scrollbar -my-0.5 flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto py-0.5">
      <ReorderableRail items={visible}
        onReorder={order => update({ navOrder: reorderRail(config.navOrder, order) })}>
      {key => {
        const shown = entry(key);
        if (!shown) return null;
        const { action, label, icon } = shown;
        const assistant = key === "navAssistant" ? actions.navAssistant : undefined;
        return (
          <RailAction unpin={isFixedNavKey(key) ? undefined : () => togglePin(key)}>
            <Tooltip>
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
          </RailAction>
        );
      }}
      </ReorderableRail>
      <Popover open={moreOpen} onOpenChange={setMoreOpen}>
        <PopoverTrigger render={<Button variant="ghost" size="icon" aria-label={t("sidebar.more_apps")} aria-pressed={hiddenActive} title={t("sidebar.more_apps")}
          className={cn(RAIL_BUTTON_CLASS, (hiddenActive || moreOpen) && RAIL_BUTTON_ACTIVE_CLASS)} />}>
          <Ellipsis className="size-5" />
          {!config.navTasks && !unavailable.navTasks && unreadTasks > 0 && <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />}
        </PopoverTrigger>
        <PopoverContent side="right" align="start" sideOffset={10} aria-label={t("sidebar.more_apps")} className="max-h-[min(80dvh,var(--available-height))] w-64 gap-0 overflow-y-auto p-1.5">
          <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{t("sidebar.more_apps")}</div>
          {moreKeys.map(menuRow)}
          {(personal.length > 0 || !config.navStore) && <div className="mt-1 border-t border-border pt-1">
            {personal.length > 0 && <Popover>
              <PopoverTrigger render={<button type="button" className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left hover:bg-muted/70 data-popup-open:bg-muted" />}>
                <span className="grid size-5 place-items-center text-muted-foreground"><LayoutGrid className="size-[18px]" strokeWidth={1.6} /></span>
                <span className="flex-1">{t("sidebar.your_apps")}</span><ChevronRight className="mr-1.5 size-4 text-muted-foreground" />
              </PopoverTrigger>
              <PopoverContent side="right" align="start" sideOffset={10} aria-label={t("sidebar.your_apps")}
                className="max-h-[min(80dvh,var(--available-height))] w-64 gap-0 overflow-y-auto p-1.5">
                {personal.map(menuRow)}
              </PopoverContent>
            </Popover>}
            {menuRow("navStore")}
          </div>}
          {!moreKeys.length && !personal.length && config.navStore && <p className="p-2 text-xs text-muted-foreground">{t("sidebar.all_pinned")}</p>}
        </PopoverContent>
      </Popover>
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
