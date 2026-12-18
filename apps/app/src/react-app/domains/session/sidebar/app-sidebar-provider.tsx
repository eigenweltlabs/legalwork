import type { ProjectView } from "../panel/project-view";
/** @jsxImportSource react */
import * as React from "react";
import type { WorkspaceConnectionState, WorkspaceSessionGroup } from "../../../../app/types";

export type SidebarContextValue = {
  workspaceSessionGroups: WorkspaceSessionGroup[];
  selectedWorkspaceId: string;
  selectedSessionId: string | null;
  activeProjectFeature: "workspace" | ProjectView | null;
  onOpenWorkspace: (workspaceId: string) => Promise<void>;
  /** Opens a project page as a tab in the project's workspace. */
  onOpenProjectTab: (workspaceId: string, page: ProjectView, label: string) => Promise<void>;
  /** A new chat: the project's Home tab, with the cursor in its composer. */
  onStartChat: (workspaceId: string) => void;
  onOpenProjectFiles: (workspaceId: string) => void;
  projectFilesOpen?: boolean;
  onOpenProjectWindow?: (workspaceId: string, page: "workspace" | "home" | "calendar" | "reviews" | "tasks" | "files") => void;
  developerMode: boolean;
  showSessionActions?: boolean;
  sessionStatusById?: Record<string, string>;
  connectingWorkspaceId: string | null;
  workspaceConnectionStateById: Record<string, WorkspaceConnectionState>;
  onSelectWorkspace: (workspaceId: string, options?: { navigate?: boolean }) => Promise<boolean> | boolean | void;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
  onOpenSessionWindow?: (workspaceId: string, sessionId: string) => void;
  onPrefetchSession?: (workspaceId: string, sessionId: string) => void;
  onOpenRenameSession?: (sessionId: string) => void;
  onOpenDeleteSession?: (sessionId: string) => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => void;
  onOpenCreateGroupModal?: (workspaceId: string) => void;
  onOpenRenameWorkspace: (workspaceId: string) => void;
  onRevealWorkspace: (workspaceId: string) => void;
  onForgetWorkspace: (workspaceId: string) => void;
  expandWorkspace: (workspaceId: string) => void;
  toggleWorkspaceExpanded: (workspaceId: string) => void;
  toggleSessionExpanded: (sessionId: string) => void;
  expandedWorkspaceIds: Set<string>;
  expandedSessionIds: Set<string>;
};

export const SidebarContext = React.createContext<SidebarContextValue | null>(null);

export function useSidebarContext() {
  const context = React.use(SidebarContext);
  if (!context) throw new Error("useSidebarContext must be used within SidebarProvider");
  return context;
}
