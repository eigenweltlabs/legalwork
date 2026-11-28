import type { ComponentProps } from "react";
import { t } from "@/i18n";
import { WorkspaceFilesPanel } from "../session/panel/workspace-files-panel";
import { LegalMemoryFilesPanel } from "../session/panel/legalmemory-files-panel";
import { ProjectFoldersPanel } from "./project-folders-panel";
import { useProjectFiles } from "./project-file-context";
import { ProjectFileDropTarget } from "./project-file-transfer";
import { FileSelectionProvider } from "./file-selection";

export function ProjectFilesPage({ local, connected }: {
  local: ComponentProps<typeof WorkspaceFilesPanel>;
  connected: ComponentProps<typeof LegalMemoryFilesPanel>;
}) {
  const access = useProjectFiles();
  const project = access?.projects.find(project => project.workspaceId === local.workspaceId && project.client.baseUrl === local.client?.baseUrl);
  return <FileSelectionProvider key={`${local.client?.baseUrl}:${local.workspaceId}`} scope={project?.projectId ?? ""}>{selectionToolbar => <ProjectFileDropTarget projectId={project?.projectId ?? ""} className="min-h-0 flex-1"><section data-file-explorer className="@container/files flex h-full min-h-0 flex-col overflow-auto">
    <div className="lw-project-page-content lw-project-page-top flex min-h-full flex-col pb-6">
      <header className="shrink-0 pb-5">
        <h1 className="text-2xl font-semibold tracking-tight">{t("projects.files")}</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">{t("project_browser.files_description")}</p>
      </header>
      {selectionToolbar}
      <section className="min-h-[32rem] min-w-0 flex-1 overflow-hidden rounded-xl border border-border/70" aria-label={t("folders.title")}>
        <ProjectFoldersPanel local={{ ...local, searchable: true, uploadPlacement: "header" }} onOpenStorageFile={connected.onOpenStorageFile} />
      </section>
    </div>
  </section></ProjectFileDropTarget>}</FileSelectionProvider>;
}
