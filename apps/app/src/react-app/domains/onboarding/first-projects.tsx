import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, FileText, FolderPlus, ListChecks, Loader2, PenLine, Plus, X } from "lucide-react";
import type { FirstProjectSuggestion, ProjectField } from "@legalwork/types/workspace";
import type { EigenweltEntitlementsView, LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { currentLocale, t } from "@/i18n";
import { useOrgPolicyForbids, useOrgPolicy } from "../connections/org-policy";
import type { CreateProjectInput } from "../workspace/create-project-modal";

export type FirstProjectState =
  | { kind: "pending" }
  | { kind: "projects"; projects: FirstProjectSuggestion[] }
  | { kind: "actions"; projectId: string; actions: string[] };

export function suggestedProjectInput(project: FirstProjectSuggestion): CreateProjectInput {
  // Names belong to this project only. Never create or guess shared Back Office records.
  const projectFields: ProjectField[] = [];
  if (project.client) projectFields.push({ id: "client", type: "text", label: t("onboarding.client"), value: project.client });
  if (project.matter) projectFields.push({ id: "matter", type: "text", label: t("onboarding.matter"), value: project.matter });
  return { name: project.name, templateLanguage: currentLocale(), folderMode: "default", projectFields };
}

/** A single request on leaving storage. Never replay it on Home visits, focus or reload. */
export function useFirstProjects(client: LegalworkServerClient | null, view: EigenweltEntitlementsView | undefined, promptSuggestions = true) {
  const personalOff = useOrgPolicyForbids("storage.allowPersonal");
  const suggestionsOn = useOrgPolicy("chat.promptSuggestions")?.value ?? promptSuggestions;
  const available = Boolean(client?.hasHostAccess && view?.connected && view.account &&
    view.entitlements?.features.includes("premium_models") && suggestionsOn);
  const scope = available ? JSON.stringify([client?.baseUrl, view?.account?.orgId, view?.account?.userId, personalOff]) : null;
  const [enabled, setEnabled] = useState(true);
  const [result, setResult] = useState<{ scope: string; state: FirstProjectState } | null>(null);
  const active = useRef<AbortController | null>(null);
  const clear = () => {
    active.current?.abort();
    active.current = null;
    setResult(null);
  };
  useEffect(() => {
    setResult(null);
    return () => { active.current?.abort(); };
  }, [scope]);
  const prepare = async () => {
    clear();
    if (!client || !enabled || !scope) return;
    const controller = new AbortController();
    active.current = controller;
    setResult({ scope, state: { kind: "pending" } });
    try {
      const { projects } = await client.firstProjectSuggestions(currentLocale(), controller.signal);
      if (!controller.signal.aborted) setResult(projects.length ? { scope, state: { kind: "projects", projects } } : null);
    } catch { if (!controller.signal.aborted) setResult(null); }
  };
  return {
    option: available ? { enabled, setEnabled } : undefined,
    state: result && result.scope === scope ? result.state : null,
    prepare, clear,
    created: (projectId: string, actions: string[]) => {
      active.current?.abort();
      setResult(scope && actions.length ? { scope, state: { kind: "actions", projectId, actions } } : null);
    },
  };
}

export type FirstProjectPanelProps = {
  state: FirstProjectState;
  busy?: boolean;
  error?: string | null;
  onDismiss: () => void;
  onChoose: (project: FirstProjectSuggestion) => void;
};

export function FirstProjectPanel({ state, busy, error, onDismiss, onChoose, onNew, onPrompt }: FirstProjectPanelProps & {
  onNew: () => void; onPrompt: (text: string) => void;
}) {
  const title = t(state.kind === "actions" ? "onboarding.next_actions" : "welcome.project_title");
  return <section className="mx-2 mt-6 sm:mx-4" aria-label={title}>
    <div className="mb-1 flex items-center justify-between gap-3 text-xs font-medium text-muted-foreground">
      {state.kind === "pending" ? <span className="inline-flex items-center gap-2" role="status">
        <Loader2 className="size-3.5 animate-spin" />{t("onboarding.finding_projects")}
      </span> : title}
      <Button variant="ghost" size="icon-sm" className="size-7" disabled={busy} onClick={onDismiss} aria-label={t("onboarding.dismiss_projects")}><X className="size-4" /></Button>
    </div>
    {state.kind === "projects" && <ul className="-mx-2">
      {state.projects.map(project => {
        const description = [project.client, project.matter].filter(Boolean).join(" · ");
        return <li key={project.name}>
          <button type="button" className="group flex min-h-12 w-full items-center gap-3 rounded-xl px-2 py-2 text-left enabled:hover:bg-muted/70 focus-visible:bg-muted/70 disabled:opacity-60"
            disabled={busy} onClick={() => onChoose(project)}>
            <FolderPlus className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.7} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-medium">{project.name}</span>
              {description && <span className="block truncate text-[13px] text-muted-foreground">{description}</span>}
            </span>
            <span className="flex items-center gap-1 text-xs font-medium text-muted-foreground group-hover:text-foreground">
              {t("welcome.project_create")}<ArrowUpRight className="size-3.5" />
            </span>
          </button>
        </li>;
      })}
    </ul>}
    {state.kind !== "actions" && <Button variant="ghost" onClick={onNew} disabled={busy} className="-ml-2 mt-1 gap-3 px-2 text-sm font-medium">
      <Plus className="size-[18px]" />{t("onboarding.create_own")}
    </Button>}
    {state.kind === "actions" && <ul className="lw-task-list">
      {state.actions.map((action, index) => {
        const Icon = [FileText, PenLine, ListChecks][index];
        return <li key={action} className="min-w-0 max-w-full">
          <Button variant="ghost" className="lw-task-row" data-task-kind={["summary", "redline", "grid"][index]}
            title={action} disabled={busy} onClick={() => onPrompt(action)}>
            <Icon className="lw-task-row-icon shrink-0" strokeWidth={1.8} /><span className="truncate">{action}</span>
          </Button>
        </li>;
      })}
    </ul>}
    {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
  </section>;
}
