import { useRef, useState, type ChangeEvent, type ReactNode } from "react";
import type { AssistantIcon } from "@legalwork/types/main-assistant";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { useRequestsAvailable } from "../../requests/requests-access";
import { AssistantAvatar } from "./assistant-appearance";
import { ArrowDownAZ, BriefcaseBusiness, Timer, BookOpen, CalendarDays, Check, Clock, Files, FlaskConical, Folder, FolderOpen, GripVertical, House, Inbox, LayoutGrid, ListTodo, Loader2, MailOpen, MessageSquare, Mic, PenLine, Pin, Plus, SquarePen, Table2, TableProperties, Upload, Users, Workflow, X } from "lucide-react";
import { LazyMotion, Reorder, domMax, useDragControls } from "motion/react";
import { useNavigate } from "react-router-dom";
import { toast } from "@/components/ui/sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import legalworkMarkDark from "@/assets/legalwork-mark-dark.svg";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { DEFAULT_SHELL_CONFIG, isFixedNavKey, reorderRail, unpinApp, useShellConfig, type RailKey, type ShellNavKey, type ChatSectionKey, type ProjectNavKey } from "../../../shell/shell-config";
import { AppIcon } from "../../apps/app-icon";
import { useApps } from "../../apps/app-queries";
import { isAppRailKey, railAppId } from "../../apps/app-rail";
import { readSidebarBrandLogo } from "../../../shell/sidebar-branding";
import { changeOrgPolicySetting, useOrgPolicy } from "../../connections/org-policy";

export const SIDEBAR_ITEMS = {
  navRequests: { label: "requests.title", icon: MailOpen },
  navBackOffice: { label: "sidebar.backOffice", icon: BriefcaseBusiness },
  navTimeTracking: { label: "timesheets.workspace_title", icon: Timer },
  navHome: { label: "home.nav_label", icon: House },
  navAssistant: { label: "assistant.title" },
  navScheduled: { label: "scheduled.title", icon: Clock },
  navCalendar: { label: "calendar.title", icon: CalendarDays },
  navProjects: { label: "projects.plural", icon: LayoutGrid },
  navFiles: { label: "files.title", icon: Folder },
  sectionPinned: { label: "sidebar.pinned_sessions", icon: Pin },
  sectionPinnedProjects: { label: "sidebar.pinned_projects", icon: FolderOpen },
  sectionProjects: { label: "projects.plural", icon: FolderOpen },
  sectionSharedProjects: { label: "projects.shared", icon: Users },
  sectionRecent: { label: "sidebar.recent_sessions", icon: Clock },
  projectCalendar: { label: "calendar.title", icon: CalendarDays },
  projectHome: { label: "projects.home", icon: House },
  projectReviews: { label: "projects.tab_review", icon: TableProperties },
  projectTasks: { label: "projects.tasks", icon: ListTodo },
  projectFiles: { label: "projects.files", icon: Files },
  projectSessions: { label: "sidebar.collapse_sessions", icon: MessageSquare },
  navNewChat: { label: "projects.new_chat", icon: SquarePen },
  navTasks: { label: "sidebar.tasks", icon: Inbox },
  navWorkflows: { label: "sidebar.workflows", icon: Workflow },
  navRecorder: { label: "recorder.nav_label", icon: Mic },
  navWikis: { label: "wiki.title", icon: BookOpen },
  navEvaluations: { label: "sidebar.evals", icon: FlaskConical },
};

export function SidebarCustomization({ client, workspaceId, assistantIcon, onDone }: {
  client: LegalworkServerClient | null;
  workspaceId: string;
  assistantIcon?: AssistantIcon;
  onDone: () => void;
}) {
  const { config, update } = useShellConfig();
  const { apps } = useApps(client);
  const navigate = useNavigate();
  const requestsAvailable = useRequestsAvailable(client, workspaceId);
  // LegalWork's own entries and pinned apps are one list. What cannot be used right now (a pinned app this computer
  // does not have, Requests without access) is not listed, and keeps its place.
  const rail = config.navOrder.filter(key => isAppRailKey(key) ? apps.some(app => app.id === railAppId(key)) : key !== "navRequests" || requestsAvailable);
  const option = (key: RailKey | ChatSectionKey | ProjectNavKey, onMove: (direction: number) => void) => {
    // Home, Projects, Workflows, Scheduled and Back Office are always on the rail: they move, and cannot be switched off.
    if (!isAppRailKey(key)) return <NavigationOption key={key} navKey={key} assistantIcon={assistantIcon} locked={isFixedNavKey(key)} checked={key === "projectSessions" ? config.collapseProjectSessions : config[key]} onCheckedChange={checked => update(key === "projectSessions" ? { collapseProjectSessions: checked } : { [key]: checked })} onMove={onMove} />;
    const app = apps.find(item => item.id === railAppId(key));
    // Switching a pinned app off takes it off the rail; "Add apps…" leads to the App library, which pins it again.
    return app ? <OptionRow key={key} value={key} label={app.name} icon={<AppIcon app={app} />} checked onCheckedChange={() => update(unpinApp(config, app.id))} onMove={onMove} /> : null;
  };
  const options = <K extends RailKey | ChatSectionKey | ProjectNavKey>(keys: K[], change: (keys: K[]) => void, label: string, extra?: ReactNode, more?: ReactNode) => (
    <div className="mt-3">
      <h3 className="px-2 pb-1 text-xs text-muted-foreground">{label}</h3>
      {extra}
      <Reorder.Group axis="y" values={keys} onReorder={change} aria-label={label}>
        {keys.map(key => option(key, direction => {
          const next = [...keys], index = next.indexOf(key), target = index + direction;
          if (target < 0 || target >= next.length) return;
          next.splice(index, 1); next.splice(target, 0, key); change(next);
        }))}
      </Reorder.Group>
      {more}
    </div>
  );

  return (
    <section aria-label={t("projects.customize_nav")} className="flex min-h-0 w-full flex-1 flex-col p-2 mac:titlebar-no-drag" onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDone();
      }
    }}>
      <div className="lw-sidebar-brand flex shrink-0 items-center gap-2.5 px-3 pb-3 pt-2">
        <SidebarBrandEditor onDone={onDone} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-border bg-background p-2 shadow-sm">
        <div className="flex shrink-0 items-center justify-between px-2 pb-1">
          <h2 className="text-sm font-normal text-muted-foreground">{t("projects.customize")}</h2>
          <Button autoFocus variant="ghost" size="sm" className="h-8 px-2 font-normal text-blue-11 hover:text-blue-12" onClick={onDone}>{t("projects.customize_done")}</Button>
        </div>
        <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto">
        <LazyMotion features={domMax}>
          {options(rail, shown => update({ navOrder: reorderRail(config.navOrder, shown) }), t("sidebar.main_actions"), undefined,
            <Button variant="ghost" className="h-10 w-full justify-start gap-2.5 px-2 font-normal text-muted-foreground" onClick={() => { onDone(); navigate("/apps"); }}>
              <Plus className="size-4 shrink-0" strokeWidth={1.5} /><span className="truncate">{t("sidebar.add_apps")}</span>
            </Button>)}
          {options(config.chatSectionOrder.filter(key => key !== "navNewChat"), chatSectionOrder => update({ chatSectionOrder: ["navNewChat", ...chatSectionOrder] }), t("sidebar.chat_sections"),
            <VisibilityToggle checked={config.navNewChat} onCheckedChange={navNewChat => update({ navNewChat })}>
              <SquarePen className="size-[18px] shrink-0" strokeWidth={1.5} /><span className="truncate">{t("projects.new_chat")}</span>
            </VisibilityToggle>,
            <VisibilityToggle checked={config.sortProjectsByName} onCheckedChange={sortProjectsByName => update({ sortProjectsByName })}>
              <ArrowDownAZ className="size-[18px] shrink-0" strokeWidth={1.5} /><span className="truncate">{t("sidebar.sort_projects_by_name")}</span>
            </VisibilityToggle>)}
          {options(config.projectNavOrder, projectNavOrder => update({ projectNavOrder }), t("sidebar.project_items"))}
        </LazyMotion>
        </div>
      </div>
    </section>
  );
}

function SidebarBrandEditor({ onDone }: { onDone: () => void }) {
  const { config, update } = useShellConfig();
  const logoInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  // The firm's branding: locked while it enforces it; otherwise a change takes it back first.
  const locked = useOrgPolicy("branding")?.locked === true;
  const lockedText = locked ? t("org_policy.set_branding") : undefined;
  const updateBranding = (patch: Parameters<typeof update>[0]) => changeOrgPolicySetting("branding", () => update(patch));

  const uploadLogo = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const logo = await readSidebarBrandLogo(file);
      await updateBranding({ sidebarBrandLogoDataUrl: logo });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings.customization.logo_error_load"));
    } finally {
      setUploading(false);
    }
  };

  return (
    <>
      <div className="group/brand-logo relative size-8 shrink-0">
        <Button variant="ghost" size="icon" className="size-8 overflow-hidden rounded-md p-0" disabled={uploading || locked} aria-label={t("settings.customization.upload_logo")} title={lockedText ?? t("settings.customization.upload_logo")} onClick={() => logoInput.current?.click()}>
          <img src={config.sidebarBrandLogoDataUrl || legalworkMarkDark} alt="" className="size-8 object-contain" />
          <span className={cn("absolute inset-0 flex items-center justify-center bg-background/85 transition-opacity group-hover/brand-logo:opacity-100 group-focus-within/brand-logo:opacity-100", !uploading && "opacity-0", locked && "hidden")}>
            {uploading ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
          </span>
        </Button>
        {config.sidebarBrandLogoDataUrl && !locked ? <Button variant="outline" size="icon-xs" className="absolute -right-1 -top-1 size-3.5 rounded-full opacity-0 group-hover/brand-logo:opacity-100 group-focus-within/brand-logo:opacity-100" disabled={uploading} aria-label={t("settings.customization.use_default")} title={t("settings.customization.use_default")} onClick={() => void updateBranding({ sidebarBrandLogoDataUrl: "" })}><X className="size-2.5" /></Button> : null}
        <input ref={logoInput} type="file" accept="image/*" className="hidden" onChange={uploadLogo} />
      </div>
      <Input aria-label={t("settings.customization.sidebar_name_label")} title={lockedText} disabled={locked} className="h-8 min-w-0 flex-1 rounded-md px-1.5 text-[15px] font-semibold tracking-[-0.02em] md:text-[15px]" value={config.sidebarBrandName} placeholder={DEFAULT_SHELL_CONFIG.sidebarBrandName} onChange={(event) => void updateBranding({ sidebarBrandName: event.currentTarget.value })} onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onDone();
      }} />
    </>
  );
}

function NavigationOption(props: {
  navKey: ShellNavKey | ChatSectionKey | ProjectNavKey;
  assistantIcon?: AssistantIcon;
  checked: boolean;
  /** Always shown: the row says so and cannot be switched. */
  locked?: boolean;
  onCheckedChange: (checked: boolean) => void;
  onMove?: (direction: number) => void;
}) {
  const Icon = props.navKey === "navAssistant" ? null : SIDEBAR_ITEMS[props.navKey].icon;
  return <OptionRow value={props.navKey} label={t(SIDEBAR_ITEMS[props.navKey].label)} checked={props.checked} locked={props.locked} onCheckedChange={props.onCheckedChange} onMove={props.onMove}
    icon={Icon ? <Icon className="size-[18px] shrink-0" strokeWidth={1.5} /> : <AssistantAvatar icon={props.assistantIcon} className="size-[18px]" />} />;
}

function OptionRow(props: {
  value: string;
  label: string;
  icon: ReactNode;
  checked: boolean;
  locked?: boolean;
  onCheckedChange: (checked: boolean) => void;
  onMove?: (direction: number) => void;
}) {
  const dragControls = useDragControls();
  const label = props.label;

  return (
    <Reorder.Item value={props.value} dragListener={false} dragControls={dragControls} dragElastic={0} className="relative flex h-10 items-center gap-1 rounded-lg bg-background pr-1" whileDrag={{ boxShadow: "0 3px 12px rgb(0 0 0 / 0.12)" }}>
      <VisibilityToggle checked={props.checked} locked={props.locked} onCheckedChange={props.onCheckedChange}>
        {props.icon}
        <span className="truncate">{label}</span>
      </VisibilityToggle>
      {props.onMove ? <Button variant="ghost" size="icon-xs" className="touch-none cursor-grab text-muted-foreground/50 hover:text-muted-foreground active:cursor-grabbing" aria-label={t("projects.reorder_nav", { name: label })} title={t("projects.reorder_nav_hint")}
        onPointerDown={(event) => dragControls.start(event)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          props.onMove?.(event.key === "ArrowUp" ? -1 : 1);
        }}
      ><GripVertical className="size-3.5" /></Button> : null}
    </Reorder.Item>
  );
}

function VisibilityToggle({ checked, locked = false, onCheckedChange, children }: { checked: boolean; locked?: boolean; onCheckedChange: (checked: boolean) => void; children: ReactNode }) {
  return <Button variant="ghost" role="checkbox" aria-checked={locked || checked} aria-disabled={locked || undefined} title={locked ? t("sidebar.always_shown") : undefined}
    onClick={locked ? undefined : () => onCheckedChange(!checked)}
    className={cn("h-10 w-full min-w-0 flex-1 justify-start gap-2.5 px-2 font-normal text-foreground", locked && "cursor-default hover:bg-transparent active:bg-transparent")}>
    <span aria-hidden="true" className={cn("flex size-4 shrink-0 items-center justify-center rounded-full border", locked ? "border-transparent bg-muted-foreground/35 text-white" : checked ? "border-blue-9 bg-blue-9 text-white" : "border-muted-foreground/60 bg-transparent")}>
      {locked || checked ? <Check className="size-3" strokeWidth={3} /> : null}
    </span>
    {children}
  </Button>;
}
