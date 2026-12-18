import { createContext, use, useCallback, useMemo, useState, type ReactNode } from "react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { WorkspaceSessionGroup } from "@/app/types";
import { resolveWorkspaceEndpoint } from "@/app/lib/workspace-endpoint";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { ProjectPersonalisationSection } from "../settings/pages/project-personalisation-section";
import { workspaceLabel } from "../session/sidebar/utils";

/** Opens a project's instructions; from a side panel's row, out of that row. */
const ProjectPersonalisationContext = createContext<((projectId: string, from?: HTMLElement) => void) | null>(null);

export function useProjectPersonalisation() {
  const open = use(ProjectPersonalisationContext);
  if (!open) throw new Error("Project personalization must be used within ProjectPersonalisationProvider");
  return open;
}

export function ProjectPersonalisationProvider(props: {
  children: ReactNode;
  groups: WorkspaceSessionGroup[];
  client: LegalworkServerClient | null;
}) {
  const [opened, setOpened] = useState<{ projectId: string; from?: HTMLElement } | null>(null);
  const projectId = opened?.projectId ?? null;
  const open = useCallback((projectId: string, from?: HTMLElement) => setOpened({ projectId, from }), []);
  const workspace = props.groups.find((group) => group.workspace.id === projectId)?.workspace;
  const endpoint = useMemo(() => resolveWorkspaceEndpoint(workspace, {
    baseUrl: props.client?.baseUrl, token: props.client?.token,
  }), [workspace?.id, workspace?.workspaceType, workspace?.baseUrl, props.client?.baseUrl, props.client?.token]);

  return <ProjectPersonalisationContext.Provider value={open}>
    {props.children}
    {workspace ? <Dialog open onOpenChange={(open) => { if (!open) setOpened(null); }}>
      <DialogContent flyout={opened?.from} className="max-h-[85vh] overflow-y-auto rounded-2xl sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("personalisation.project_prompt_menu")}</DialogTitle>
          <DialogDescription>{workspaceLabel(workspace)}</DialogDescription>
        </DialogHeader>
        <ProjectPersonalisationSection
          key={workspace.id}
          client={endpoint?.client ?? null}
          workspaceId={endpoint?.workspaceId ?? workspace.id}
          projectName={workspaceLabel(workspace)}
          active
        />
      </DialogContent>
    </Dialog> : null}
  </ProjectPersonalisationContext.Provider>;
}
