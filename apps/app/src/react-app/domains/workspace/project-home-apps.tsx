import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Grid2x2Plus, LayoutGrid, Pin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useWorkspaceOpenItems, type WorkspaceOpenItem } from "../session/panel/workspace-open-items";
import { HOME_APP_SLOTS, homeAppRow, useHomeAppsStore } from "./home-apps-store";

/** The order of LegalWork's own apps on Home and in More. Apps from the App Store follow. */
const ORDER = ["browser", "folders", "back-office", "reviews", "calendar", "tasks", "notes", "recordings", "dashboards", "wiki", "wiki-graph"];
const rank = (item: WorkspaceOpenItem) => item.group === "app" || !ORDER.includes(item.id) ? ORDER.length : ORDER.indexOf(item.id);

/** The apps under Home's chat box: pins, then what the project used lately. More lists every app, and pins them. */
export function ProjectHomeApps({ projectId, label, own }: { projectId: string; label: string; own: WorkspaceOpenItem[] }) {
  const shared = useWorkspaceOpenItems();
  const recent = useHomeAppsStore(state => state.recent[projectId]);
  const pinned = useHomeAppsStore(state => state.pinned);
  const togglePin = useHomeAppsStore(state => state.togglePin);
  const [moreOpen, setMoreOpen] = useState(false);
  const navigate = useNavigate();
  // Files… only asks for one file; Folders & files already opens them all.
  const apps = [...own, ...shared.filter(item => !own.some(entry => entry.id === item.id))].filter(item => item.id !== "files").sort((a, b) => rank(a) - rank(b));
  const usable = apps.flatMap(app => app.disabled ? [] : [app.id]);
  const row = homeAppRow(usable, recent ?? [], pinned).flatMap(id => apps.filter(app => app.id === id));
  const full = pinned.filter(id => usable.includes(id)).length >= HOME_APP_SLOTS;
  const open = (app: WorkspaceOpenItem) => {
    useHomeAppsStore.getState().use(projectId, app.id);
    app.open();
  };
  const entry = (app: WorkspaceOpenItem) => {
    const isPinned = pinned.includes(app.id);
    const pinLabel = t(isPinned ? "projects.unpin_home_app" : "projects.pin_home_app", { name: app.label });
    return <div key={app.id} className="flex items-center rounded-lg hover:bg-muted/70 focus-within:bg-muted/70">
      <button type="button" className="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left disabled:opacity-50" disabled={app.disabled}
        onClick={() => { setMoreOpen(false); open(app); }}>
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>*]:size-4">{app.icon}</span>
        <span className="truncate">{app.label}</span>
        {app.preview && <span className="ml-auto pl-3 text-xs text-muted-foreground">{t("apps.preview.badge")}</span>}
      </button>
      <Button size="icon" variant="ghost" className="mr-0.5 size-8 text-muted-foreground" aria-label={pinLabel} title={pinLabel} aria-pressed={isPinned}
        disabled={!isPinned && (full || app.disabled)} onClick={() => togglePin(app.id)}>
        <Pin className={cn("size-3.5", isPinned && "fill-current text-foreground")} />
      </Button>
    </div>;
  };
  const yours = apps.filter(app => app.group === "app");

  return <nav className="lw-project-home-shortcuts" aria-label={label}>
    {row.map(app => <button key={app.id} type="button" title={app.label} onClick={() => open(app)}>
      <span className="lw-home-app-icon">{app.icon}</span><span>{app.label}</span>
    </button>)}
    <Popover open={moreOpen} onOpenChange={setMoreOpen}>
      <PopoverTrigger render={<button type="button" />}>
        <span className="lw-home-app-icon"><LayoutGrid /></span><span>{t("projects.more_apps")}</span>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t("projects.all_apps")} className="max-h-[min(70dvh,var(--available-height))] w-64 gap-0 overflow-y-auto p-1.5">
        <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{t("projects.all_apps")}</div>
        {apps.filter(app => app.group === "page").map(entry)}
        <div className="mt-1 border-t border-border pt-1">
          <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{t("sidebar.your_apps")}</div>
          {yours.map(entry)}
          {yours.length === 0 && <p className="px-2 pb-1.5 text-xs text-muted-foreground">{t("apps.tab_menu_empty")}</p>}
          <button type="button" className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left hover:bg-muted/70" onClick={() => { setMoreOpen(false); navigate("/apps"); }}>
            <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"><Grid2x2Plus className="size-4" /></span>
            <span className="truncate">{t("sidebar.app_store")}</span>
          </button>
        </div>
        {full && <p className="px-2 pb-1 pt-2 text-xs text-muted-foreground">{t("projects.home_apps_full")}</p>}
      </PopoverContent>
    </Popover>
  </nav>;
}
