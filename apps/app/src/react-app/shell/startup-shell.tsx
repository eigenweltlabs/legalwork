/** @jsxImportSource react */
import { useEffect } from "react";
import { BookOpen, Clock, FolderOpen, Pin } from "lucide-react";

import { getDisplaySessionTitle } from "@/app/lib/session-title";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { useSessionManagementStore } from "../domains/session/sidebar/session-management-store";
import { OwDotTicker } from "./dot-ticker";
import { setStartupIntent, takeOverStaticStartView, useStartupIntentStore, type StartupSnapshot, type StartupSnapshotProject } from "./startup-snapshot";

type ChatRow = { project: StartupSnapshotProject; id: string; title: string; updated: number };

/**
 * Home and the sidebar as they were when LegalWork was last used, shown while
 * the server starts. Nothing here is live and nothing runs: a click only
 * remembers what to open, and the app opens it once the live project list
 * has confirmed it.
 */
export function StartupShell({ snapshot }: { snapshot: StartupSnapshot }) {
  const intent = useStartupIntentStore(state => state.intent);
  const storedPinnedIds = useSessionManagementStore(state => state.pinnedIds);
  // The same pinned list the page's own start view drew, so the takeover does not move anything.
  const pinnedIds = snapshot.pinnedIds ?? storedPinnedIds;
  const chats: ChatRow[] = snapshot.projects.flatMap(project => project.chats.map(chat => ({ project, ...chat })));
  const pinned = pinnedIds.flatMap(id => chats.find(chat => chat.id === id) ?? []);
  const recent = chats.filter(chat => !pinnedIds.includes(chat.id)).sort((a, b) => b.updated - a.updated).slice(0, 8);
  const pending = intent && snapshot.projects.find(project => project.id === intent.workspaceId);
  // Start-up measurements read when the saved view was first on screen.
  // The page's own start view is replaced one frame after this one is on screen.
  useEffect(() => { requestAnimationFrame(() => { performance.mark("legalwork:startup-shell"); requestAnimationFrame(takeOverStaticStartView); }); }, []);

  const chatRow = (chat: ChatRow) => {
    const waiting = intent?.sessionId === chat.id;
    return <li key={chat.id}>
      <button type="button" className={cn("flex w-full min-w-0 flex-col rounded-lg px-3 py-1.5 text-start text-[13px] hover:bg-sidebar-accent", waiting && "bg-sidebar-accent")}
        onClick={() => setStartupIntent({ workspaceId: chat.project.id, sessionId: chat.id })} aria-busy={waiting}>
        <span className="truncate">{getDisplaySessionTitle(chat.title)}</span>
        <span className="truncate text-xs text-muted-foreground">{waiting ? t("startup.opens_when_ready") : chat.project.name}</span>
      </button>
    </li>;
  };

  return (
    <div className="flex h-full w-full text-left" data-startup-snapshot="true" aria-busy="true">
      <nav className="flex w-64 shrink-0 flex-col gap-3 overflow-y-auto bg-sidebar px-2 pb-4 pt-12 text-sidebar-foreground" aria-label={t("sidebar.main_navigation")}>
        {pinned.length > 0 && <section>
          <h2 className="flex h-8 items-center gap-1.5 px-3 text-xs text-muted-foreground"><Pin className="size-3" />{t("sidebar.pinned_sessions")}</h2>
          <ul className="grid gap-0.5">{pinned.map(chatRow)}</ul>
        </section>}
        <section>
          <h2 className="flex h-8 items-center gap-1.5 px-3 text-xs text-muted-foreground"><FolderOpen className="size-3" />{t("projects.plural")}</h2>
          <ul className="grid gap-0.5">
            {snapshot.projects.map(project => {
              const waiting = intent?.workspaceId === project.id && !intent.sessionId;
              const Icon = project.wiki ? BookOpen : FolderOpen;
              return <li key={project.id} data-sidebar-project={project.id}>
                <button type="button" data-sidebar="menu-button" aria-busy={waiting}
                  className={cn("flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-sm hover:bg-sidebar-accent",
                    (waiting || !intent && snapshot.selectedProjectId === project.id) && "bg-sidebar-accent font-medium")}
                  onClick={() => setStartupIntent({ workspaceId: project.id, sessionId: null })}>
                  <Icon className="size-4 shrink-0" strokeWidth={1.5} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{project.name || t("session.workspace_fallback")}</span>
                    {waiting && <span className="block text-xs font-normal text-muted-foreground">{t("startup.opens_when_ready")}</span>}
                  </span>
                </button>
              </li>;
            })}
          </ul>
        </section>
      </nav>
      <main className="flex min-w-0 flex-1 flex-col gap-6 overflow-y-auto px-8 pb-8 pt-14">
        <div role="status" aria-live="polite" className="flex items-center gap-3 rounded-lg border border-dls-border px-4 py-3 text-[13px] text-dls-secondary">
          <OwDotTicker size="sm" />
          <span>{pending
            ? t("startup.opening_project", { name: pending.name || t("session.workspace_fallback") })
            : t("startup.last_saved_state")}</span>
        </div>
        {recent.length > 0 && <section className="max-w-xl">
          <h2 className="flex h-8 items-center gap-1.5 px-3 text-xs text-muted-foreground"><Clock className="size-3" />{t("sidebar.recent_sessions")}</h2>
          <ul className="grid gap-0.5">{recent.map(chatRow)}</ul>
        </section>}
      </main>
    </div>
  );
}
