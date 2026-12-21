/** @jsxImportSource react */
import { useId, useState } from "react";
import { FolderPlus, Loader2, X } from "lucide-react";

import { currentLocale, t } from "@/i18n";
import { Page, PageTitlebarRegion } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { CreateProjectInput } from "../workspace/create-project-modal";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { FolderKindIcon, driveOf, useFolderPicker, type PickedFolder } from "../workspace/project-folder-picker";
import { useProjectTemplateCatalog } from "../workspace/project-template-catalog";
import { ProjectTemplateSelect } from "../workspace/project-template-select";
import { useProjectDefaultsStore } from "../workspace/project-defaults-store";
import { CoverBackButton, CoverSkipButton, StepDots } from "./onboarding-cover";
import type { OnboardingProgress } from "./onboarding-steps";

export type ProjectCreatePhase = "project" | "engine";

/** The first screen: what follows, and the analytics choice. */
export function WelcomePage(props: {
  onStart: () => Promise<void>;
  onRetryConnection?: () => void;
  connected: boolean;
  busy?: boolean;
  error?: string | null;
  progress: OnboardingProgress;
  analyticsEnabled: boolean;
  onAnalyticsChange: (enabled: boolean) => void;
}) {
  return (
    <Page className="fixed inset-0 z-40 h-dvh overflow-y-auto bg-background" data-testid="welcome-onboarding">
      <PageTitlebarRegion />
      <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col px-6 pb-6 pt-12 sm:pb-8">
        <main className="mx-auto flex w-full max-w-[400px] flex-1 items-center py-12">
          <div className="w-full">
            <StepDots step={props.progress.step} total={props.progress.total} />
            <h1 className="text-[32px] font-medium leading-[1.15] tracking-[-0.04em]">{t("welcome.title")}</h1>
            <p className="mt-3 text-[14px] leading-[1.6] text-dls-secondary">{t("welcome.intro")}</p>
            {props.error ? <p role="alert" className="mt-6 text-sm leading-relaxed text-destructive">{props.error}{!props.connected && props.onRetryConnection ? <Button type="button" variant="link" onClick={props.onRetryConnection}>{t("projects.templates.reload")}</Button> : null}</p> : null}
            <div className="mt-8">
              <Button type="button" size="lg" className="h-11 w-full justify-center rounded-lg" disabled={props.busy} onClick={() => void props.onStart()}>
                {props.busy ? <><Loader2 className="animate-spin" />{t("welcome.preparing")}</> : t("welcome.get_started")}
              </Button>
              <p role="status" aria-live="polite" className={props.busy ? "mt-3 text-center text-xs leading-5 text-muted-foreground" : "sr-only"}>
                {props.busy ? t("welcome.project_preparing") : null}
              </p>
            </div>
          </div>
        </main>
        <footer className="flex justify-center">
          <label className="flex cursor-pointer items-start gap-3 text-xs leading-5 text-muted-foreground">
            <Switch aria-label={t("welcome.analytics_aria")} checked={props.analyticsEnabled} onCheckedChange={props.onAnalyticsChange} disabled={props.busy} className="data-checked:border-transparent data-checked:bg-foreground" />
            {t("welcome.analytics_body")}
          </label>
        </footer>
      </div>
    </Page>
  );
}

type ProjectStepProps = {
  client?: LegalworkServerClient | null;
  onCreateProject: (input: CreateProjectInput) => Promise<void>;
  onBack?: () => void;
  busy?: boolean;
  busyPhase?: ProjectCreatePhase | null;
  error?: string | null;
  progress?: OnboardingProgress;
  onSkip?: () => void;
};

/** First visit to an empty Projects page. */
export function ProjectStep(props: ProjectStepProps) {
  const id = useId();
  const catalog = useProjectTemplateCatalog(props.client ?? null);
  const defaultTemplateId = useProjectDefaultsStore((state) => state.defaultTemplateId);
  const [selection, setTemplateId] = useState<string | null | undefined>();
  const templateId = selection === undefined ? defaultTemplateId : selection;
  const [name, setName] = useState("");
  // As in Create project: Legal storage, drives and sync folders, connected storage or this computer. A new pick replaces the folder.
  const [folder, setFolder] = useState<PickedFolder | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const picker = useFolderPicker({ client: props.client ?? null, workspaceId: null, onPick: setFolder });
  const disabled = Boolean(props.busy);
  const error = pickError || props.error;
  const pickFolder = () => {
    setPickError(null);
    picker.choose().catch(() => setPickError(t("welcome.project_pick_failed")));
  };

  return (
    <Page className="fixed inset-0 z-40 h-dvh overflow-y-auto bg-background" data-testid="project-onboarding">
      <PageTitlebarRegion />
      <div className="mx-auto flex min-h-full w-full max-w-[448px] flex-col px-6 pb-6 pt-12 sm:pb-8">
        <main className="flex w-full flex-1 items-center py-12">
          <div className="w-full">
            {props.progress && <StepDots {...props.progress} />}
            <h1 className="text-[32px] font-medium leading-[1.15] tracking-[-0.04em]">{t("welcome.project_title")}</h1>
            <p className="mt-3 text-[14px] leading-[1.6] text-dls-secondary">{t("welcome.project_description")}</p>
            <form className="mt-8 space-y-6" aria-busy={props.busy} onSubmit={(event) => {
              event.preventDefault();
              if (disabled || !catalog.ready || !name.trim()) return;
              setPickError(null);
              void props.onCreateProject({
                name: name.trim(),
                templateId,
                templateLanguage: currentLocale(),
                // A project with folder connections: the folder picked, or the default new folder.
                ...(folder ? { folders: [folder.input] } : { folderMode: "default" }),
              });
            }}>
              <div className="space-y-2">
                <label htmlFor={`${id}-name`} className="text-[13px] font-medium">{t("projects.name")}</label>
                <Input id={`${id}-name`} name="projectName" autoFocus required maxLength={120} autoComplete="off" placeholder={t("welcome.project_name_placeholder")} value={name} disabled={disabled} onChange={(event) => setName(event.target.value)} className="h-11 rounded-lg bg-background px-3 text-sm" />
              </div>
              <div className="space-y-2">
                <div className="text-[13px] font-medium">{t("projects.templates.template")}</div>
                <ProjectTemplateSelect value={templateId} onChange={setTemplateId} disabled={disabled || !catalog.ready} />
              </div>
              <fieldset disabled={disabled}>
                <legend className="mb-2 text-[13px] font-medium">{t("welcome.project_folders")} <span className="ml-1 font-normal text-muted-foreground">{t("welcome.project_optional")}</span></legend>
                {folder ? (
                  <div className="flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 py-1.5">
                    <button type="button" disabled={disabled} onClick={pickFolder} title={folder.location} aria-label={`${t("projects.location")}: ${folder.name}`} className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-left text-sm hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
                      <FolderKindIcon kind={folder.kind} drive={folder.input.kind === "local" ? driveOf(picker.places.drives, folder.input.path) : undefined} provider={folder.provider} className="size-4 shrink-0" />
                      <span className="truncate">{folder.name}</span>
                    </button>
                    <Button type="button" size="icon-xs" variant="ghost" aria-label={t("projects.remove_source")} disabled={disabled} onClick={() => { setFolder(null); setPickError(null); }}><X /></Button>
                  </div>
                ) : picker.available ? (
                  <Button type="button" variant="outline" className="h-11 w-full justify-start gap-2 rounded-lg border-dashed bg-transparent px-3 font-normal text-muted-foreground" disabled={disabled} onClick={pickFolder}><FolderPlus />{t("welcome.project_add_folder")}</Button>
                ) : null}
              </fieldset>
              {props.client && picker.dialog}
              {catalog.isError ? <p role="alert" className="text-sm text-destructive">{t("projects.templates.load_failed")} <Button type="button" variant="link" onClick={() => void catalog.refetch()}>{t("projects.templates.reload")}</Button></p> : null}
              {error ? <p role="alert" className="text-sm leading-relaxed text-destructive">{error}</p> : null}
              <div className="pt-2">
                <Button type="submit" size="lg" className="h-11 w-full justify-center rounded-lg" disabled={disabled || !catalog.ready || !name.trim()}>
                  {props.busy ? <><Loader2 className="animate-spin" />{t("projects.creating")}</> : t("welcome.project_create")}
                </Button>
                <p role="status" aria-live="polite" className={props.busy ? "mt-3 text-center text-xs leading-5 text-muted-foreground" : "sr-only"}>
                  {props.busy ? t(props.busyPhase === "engine" ? "welcome.project_preparing" : "welcome.project_creating") : null}
                </p>
              </div>
            </form>
          </div>
        </main>
        {props.onSkip && <footer className="flex min-h-9 items-center justify-end"><CoverSkipButton label={t("onboarding.skip")} disabled={disabled} onClick={props.onSkip} /></footer>}
        {props.onBack ? (
          <footer className="flex min-h-9 items-center">
            <CoverBackButton label={t("onboarding.back")} disabled={disabled} onClick={props.onBack} />
          </footer>
        ) : null}
      </div>
    </Page>
  );
}
