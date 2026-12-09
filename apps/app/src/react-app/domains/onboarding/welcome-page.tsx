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
import { StepDots } from "./onboarding-cover";

export type ProjectCreatePhase = "project" | "engine";

type WelcomePageProps = {
  client?: LegalworkServerClient | null;
  onRetryConnection?: () => void;
  onCreateProject: (input: CreateProjectInput) => Promise<void>;
  busy?: boolean;
  busyPhase?: ProjectCreatePhase | null;
  error?: string | null;
  totalSteps: number;
  analyticsEnabled: boolean;
  onAnalyticsChange: (enabled: boolean) => void;
};

export function WelcomePage(props: WelcomePageProps) {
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
      <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col px-6 pb-6 pt-12 sm:pb-8">
        <main className="mx-auto flex w-full max-w-[400px] flex-1 items-center py-12">
          <div className="w-full">
            <div aria-label={t("welcome.project_step", { total: String(props.totalSteps) })}>
              <StepDots step={1} total={props.totalSteps} />
            </div>
            <h1 className="text-[32px] font-medium leading-[1.15] tracking-[-0.04em]">{t("welcome.project_title")}</h1>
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
              {error ? <p role="alert" className="text-sm leading-relaxed text-destructive">{error}{!props.client && props.onRetryConnection ? <Button type="button" variant="link" onClick={props.onRetryConnection}>{t("projects.templates.reload")}</Button> : null}</p> : null}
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
        <footer className="flex justify-center">
          <label className="flex cursor-pointer items-start gap-3 text-xs leading-5 text-muted-foreground">
            <Switch aria-label={t("welcome.analytics_aria")} checked={props.analyticsEnabled} onCheckedChange={props.onAnalyticsChange} disabled={disabled} className="data-checked:border-transparent data-checked:bg-foreground" />
            {t("welcome.analytics_body")}
          </label>
        </footer>
      </div>
    </Page>
  );
}
