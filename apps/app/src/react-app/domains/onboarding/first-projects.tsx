import { useEffect, useState } from "react";
import { ArrowRight, Folder, Loader2, Plus } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { connectorIsProjectSource } from "@legalwork/types/connectors";
import type { FirstProjectSuggestion } from "@legalwork/types/workspace";
import type { EigenweltEntitlementsView, LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { currentLocale, t } from "@/i18n";
import { useOrgPolicyForbids, useOrgPolicy } from "../connections/org-policy";
import { connectorStatusQuery } from "../settings/connector-status-query";
import type { CreateProjectInput } from "../workspace/create-project-modal";
import { CoverBackButton, CoverSkipButton, OnboardingCover, StepDots } from "./onboarding-cover";
import type { OnboardingProgress, OnboardingStage } from "./onboarding-steps";

export function suggestedProjectInput({ name, client, matter }: FirstProjectSuggestion): CreateProjectInput {
  return { name, templateLanguage: currentLocale(), folderMode: "default", firstProjectRecords: { client, matter } };
}

// A drive connecting must never interrupt the mail request, or vice versa.
function useReadyProjects(client: LegalworkServerClient | null, source: "mail" | "files", key: string | null) {
  const [ready, setReady] = useState<{ key: string; projects: FirstProjectSuggestion[] } | null>(null);
  const loaded = ready?.key === key;
  useEffect(() => {
    if (!key) {
      setReady(null);
      return;
    }
    if (loaded || !client) return;
    const controller = new AbortController();
    const finish = (projects: FirstProjectSuggestion[]) => {
      if (!controller.signal.aborted) setReady({ key, projects });
    };
    void client.firstProjectSuggestions(currentLocale(), controller.signal, source)
      .then(result => finish(result.projects), () => finish([]));
    return () => controller.abort();
  }, [client, source, key, loaded]);
  return { projects: loaded ? ready.projects : [], pending: Boolean(key && !loaded) };
}

export function useFirstProjects(client: LegalworkServerClient | null, view: EigenweltEntitlementsView | undefined,
  stage: OnboardingStage | "welcome" | "done", promptSuggestions = true) {
  const personalOff = useOrgPolicyForbids("storage.allowPersonal");
  const builtIn = useOrgPolicy("extensions.builtIn")?.value;
  const suggestionsOn = useOrgPolicy("chat.promptSuggestions")?.value ?? promptSuggestions;
  const available = Boolean(client?.hasHostAccess && view?.connected && view.account &&
    view.entitlements?.features.includes("premium_models") && suggestionsOn);
  // Keep the connection requests alive on the final step, even if the user
  // continued before a provider returned. Skip, sign-out and completion cancel them.
  const collecting = available && (stage === "mail" || stage === "storage" || stage === "office" || stage === "projects");
  // Share the connection steps' saved-status query. Never poll for suggestions on Home.
  const status = useQuery({ ...connectorStatusQuery(client), enabled: collecting });
  const accounts = status.data?.connectors.filter(item => connectorIsProjectSource(item, !personalOff) &&
    !Object.entries(builtIn ?? {}).some(([id, allowed]) => item.id === id && allowed === false));
  const keyFor = (mail: boolean) => {
    if (!collecting) return null;
    const ids = accounts?.filter(item => (item.id === "gmail" || item.id === "outlook") === mail)
      .map(item => JSON.stringify([item.id, item.connections[0].id])).sort();
    return ids?.length ? JSON.stringify([client?.baseUrl, view?.account?.orgId, view?.account?.userId, currentLocale(), ids]) : null;
  };
  const mail = useReadyProjects(client, "mail", keyFor(true));
  const files = useReadyProjects(client, "files", keyFor(false));
  const unique = new Map<string, FirstProjectSuggestion>();
  const priority = (project: FirstProjectSuggestion) => Number(Boolean(project.client)) + Number(Boolean(project.matter));
  for (const project of [...mail.projects, ...files.projects].sort((a, b) => priority(b) - priority(a))) {
    const key = project.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const existing = unique.get(key);
    if (!existing) unique.set(key, project);
    // Alternate complete suggestions in Luna's order when both sources identify the same matter.
    else if ((existing.client || existing.matter) && existing.client === project.client && existing.matter === project.matter) {
      const pairs = [existing.starters ?? [], project.starters ?? []];
      const ranked = [0, 1, 2].flatMap(index => pairs.flatMap(rows => rows[index] ?? []));
      const starters = ranked.filter((row, i) => !ranked.slice(0, i).some(other =>
        other.title === row.title || other.prompt === row.prompt)).slice(0, 3);
      unique.set(key, { ...existing, starters });
    }
  }
  const pending = collecting && (status.isLoading || mail.pending || files.pending);
  return { available, projects: [...unique.values()], pending };
}

function ProjectSearchStatus() {
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setDelayed(true), 300);
    return () => window.clearTimeout(timer);
  }, []);
  return <div role="status" className="flex min-h-16 items-center gap-3 px-4 py-3 text-sm text-muted-foreground">
    <span className="flex size-[18px] items-center justify-center">
      {delayed && <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
    </span>
    {t("onboarding.finding_projects")}
  </div>;
}

export function FirstProjectStep({ projects, progress, pending, busy, error, suggestManual, onBack, onSkip, onCreate }: {
  projects: FirstProjectSuggestion[];
  progress: OnboardingProgress;
  pending?: boolean;
  busy?: boolean;
  error?: string | null;
  onBack?: () => void;
  onSkip: () => void;
  suggestManual?: boolean;
  onCreate: (project: FirstProjectSuggestion, manual?: boolean) => void;
}) {
  const [manual, setManual] = useState(false);
  const [lockedNames, setLockedNames] = useState<string[]>([]);
  // Keep the same choice under the pointer or keyboard focus if another source finishes.
  // Refer only to current results so a disconnected source disappears immediately.
  const locked = lockedNames.flatMap(name => projects.filter(project => project.name === name));
  const choices = [...locked, ...projects.filter(project => !lockedNames.includes(project.name))].slice(0, 3);
  const lockChoices = () => setLockedNames(choices.map(project => project.name));
  const keepForm = () => setManual(true);
  const [name, setName] = useState("");
  const [client, setClient] = useState("");
  const [matter, setMatter] = useState("");
  const waiting = pending && !projects.length;
  const form = manual || (!waiting && !projects.length);
  const intro = form && suggestManual ? "onboarding.manual_starters"
    : form || waiting ? "onboarding.project_intro" : "onboarding.choose_matter";
  const back = manual && (waiting || projects.length) ? () => setManual(false) : onBack;
  return <OnboardingCover compact>
    <StepDots {...progress} />
    <h1 className="text-balance text-[32px] font-medium leading-[1.15] tracking-[-0.04em]">{t("welcome.project_title")}</h1>
    <p className="mt-3 text-sm leading-relaxed text-dls-secondary">{t(intro)}</p>
    {form ? <form className="mt-6 space-y-4" onPointerDownCapture={keepForm} onKeyDownCapture={keepForm}
      onChangeCapture={keepForm} onCompositionStartCapture={keepForm} onSubmit={event => {
      event.preventDefault();
      if (!busy && name.trim()) onCreate({ name: name.trim(), client: client.trim() || null, matter: matter.trim() || null }, true);
    }}>
      <label className="block text-sm font-medium">{t("projects.name")}
        <Input className="mt-1.5 h-10" required autoFocus disabled={busy} value={name} onChange={event => setName(event.target.value)} />
      </label>
      <label className="block text-sm font-medium">{t("onboarding.client")}
        <Input className="mt-1.5 h-10" disabled={busy} maxLength={120} placeholder={t("welcome.project_optional")} value={client} onChange={event => setClient(event.target.value)} />
      </label>
      <label className="block text-sm font-medium">{t("onboarding.matter")}
        <Input className="mt-1.5 h-10" disabled={busy} maxLength={120} placeholder={t("welcome.project_optional")} value={matter} onChange={event => setMatter(event.target.value)} />
      </label>
      <Button type="submit" className="mt-2 h-11 w-full rounded-lg" disabled={busy || !name.trim()}>
        {t(busy ? "welcome.project_creating" : "welcome.project_create")}
      </Button>
    </form> : <div className="mt-6 overflow-hidden rounded-xl border border-border"
      onPointerEnter={lockChoices} onFocusCapture={lockChoices}>
      {waiting && <ProjectSearchStatus />}
      {choices.map(project => {
        return <button key={project.name} type="button" disabled={busy} onClick={() => onCreate(project)}
          className="group flex min-h-16 w-full items-center gap-3 border-t border-border px-4 py-3 text-left first:border-0 enabled:hover:bg-muted/60 focus-visible:bg-muted/60 disabled:opacity-60">
          <Folder className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.7} />
          <span className="min-w-0 flex-1 break-words text-sm font-medium">
            {project.name}
            {(project.client || project.matter) && <span className="mt-0.5 flex flex-wrap gap-x-3 text-[13px] font-normal">
              {project.client && <span><span className="text-muted-foreground">{t("onboarding.client")}</span> {project.client}</span>}
              {project.matter && <span><span className="text-muted-foreground">{t("onboarding.matter")}</span> {project.matter}</span>}
            </span>}
          </span>
          <span className="flex items-center gap-1 text-xs font-medium text-muted-foreground group-hover:text-foreground">
            {t("welcome.project_create")}<ArrowRight className="size-3.5" />
          </span>
        </button>;
      })}
      <button type="button" disabled={busy} onClick={() => setManual(true)}
        className="flex min-h-14 w-full items-center gap-3 border-t border-border px-4 py-3 text-sm font-medium enabled:hover:bg-muted/60 focus-visible:bg-muted/60">
        <Plus className="size-[18px] text-muted-foreground" />{t("onboarding.create_own")}
      </button>
    </div>}
    {(form || choices.some(project => project.client || project.matter)) &&
      <p className="mt-3 text-xs leading-5 text-muted-foreground">{t("onboarding.back_office_links")}</p>}
    {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    <div className="mt-6 flex items-center justify-between">
      {back && <CoverBackButton label={t("onboarding.back")} disabled={busy} onClick={back} />}
      <CoverSkipButton label={t("onboarding.skip")} disabled={busy} onClick={onSkip} />
    </div>
  </OnboardingCover>;
}
