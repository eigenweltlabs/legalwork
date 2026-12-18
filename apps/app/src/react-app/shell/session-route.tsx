import { type FirstProjectSuggestion, workspaceFileRoot } from "@legalwork/types/workspace";
import { timePage } from "../domains/back-office/time-routes";
import { useRequestsAccess } from "../domains/requests/requests-access";
import { FirmRequestsPage } from "../domains/requests/firm-requests";
import { BackOfficePage } from "../domains/back-office/back-office-page";
import {ensureNativeCatalogReady} from "@/app/lib/opencode-catalog-ready";
import type { Client } from "@/app/types";
import { snapshotQueuedDraft } from "@/react-app/domains/session/surface/use-session-message-queue";
import { assistantOutgoingScope, moveAssistantOutgoingMessage } from "@/react-app/domains/session/surface/assistant-outgoing-messages";
import { readConfig } from "@/app/lib/opencode-config";
import { readMcpStatuses } from "@/react-app/domains/connections/native-mcp";
import { projectSession } from "@/app/lib/opencode-view";
import { sendSessionPrompt } from "@/app/lib/system-reminder";
import { sendSessionCommand } from "@/app/lib/system-reminder";
import { createSessionView, readSession } from "@/app/lib/opencode-read";
import { SessionViewDeleteDialog, type SessionViewDeleteRequest } from "@/react-app/domains/views/session-view-delete-dialog";
import { deleteOrReviewSession } from "@/react-app/domains/views/session-view-delete";
import { useDocumentProjectResolver } from "../domains/session/artifacts/document-runtime";
import { registerEmptySession } from "@/react-app/domains/session/sidebar/session-list-visibility";
import { projectViewFromPath } from "./workspace-routes";
import { visibleDashboardContext } from "@/react-app/domains/views/view-generation-sync";
import { openRequestsWorkspaceTab, usePanelTabStore, workspacePanelKey } from "@/react-app/domains/session/panel/panel-tab-store";
import type { QueueInput } from "@legalwork/types/session-queue";
import { buildFusionDelegationSystemPrompt } from "@/react-app/domains/session/fusion/fusion-prompt";
import type { AssistantAvatarIcon, AssistantProfile } from "@legalwork/types/main-assistant";
import { carryAssistantDraft } from "@/react-app/domains/session/surface/composer-state-store";
import { hasAssistantSubscription } from "@legalwork/types/main-assistant";
import { AssistantUpgradeModal } from "./assistant-upgrade";
import { currentAssistantQuery, resolveAssistantChat, savedAssistantQuery, seedSavedAssistant } from "./assistant-navigation";
import { useSessionInbox } from "./use-session-inbox";
import { ScheduledTasksPage } from "../domains/scheduled-tasks/scheduled-tasks-page";
import { CalendarView, ProjectCalendarView } from "../domains/calendar/calendar-view";
import { FilesPage } from "../domains/files/files-page";
import { sessionMainPage, workdayProjectForRoute } from "./workspace-routes";
import { AppsPage } from "../domains/apps/app-page";
import { projectErrorMessage } from "../domains/workspace/project-errors";
/** @jsxImportSource react */
import { useOrgPolicyForbids, useOrgPolicyStore } from "@/react-app/domains/connections/org-policy";
import { OrgPolicyFeatureOff } from "@/react-app/domains/connections/org-policy-ui";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { useDetachedWindow } from "./use-detached-window";
import { EvalsPane } from "./evals-route";
import { RecorderPane } from "../domains/recorder/recorder-pane";
import { TasksPane } from "../domains/tasks/tasks-pane";
import { openTaskProject } from "../domains/tasks/task-project-navigation";
import { useQuery } from "@tanstack/react-query";
import { WikiManager } from "../domains/wiki/wiki-manager";
import { useResearchWiki } from "../domains/wiki/use-research-wiki";
import { PageLoading, PageLoadingSpinner } from "@/components/page";
import type { WikiVault } from "@legalwork/types/wiki";
import { useComposerStateStore } from "../domains/session/surface/composer-state-store";
import {
  TASKS_PANE_OPEN_EVENT,
  takePendingTasksPaneRequest,
  type TasksPaneOpenDetail,
} from "../domains/tasks/tasks-pane-request";
import { requestRecordingTranscript, useAutoOpenRecordingTranscript } from "../domains/recorder/recording-transcript-tabs";
import { PremiumUpsellHost } from "../domains/recorder/premium-upsell-context";
import {
  isTranscriptionReady,
  registerRecorderCopilotContext,
  useRecorderStore,
} from "../domains/recorder/recorder-store";
import { toast } from "@/components/ui/sonner";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useUpdateCheckRequestStore } from "@/react-app/domains/settings/state/update-check-request";
import type { AgentPartInput, FilePartInput, TextPartInput } from "@/app/lib/opencode-view";
import type { ProviderListView as ProviderListResponse } from "@/app/types";

import { analyticsSurface, captureAnalyticsEvent, markTaskRunStart } from "@/app/lib/analytics";
import { createClient, unwrap } from "@/app/lib/opencode";
import { buildSessionPromptRequest, systemReminderPart, queuedNativePrompt, nativeModel, resolvePromptSkill } from "@/app/lib/system-reminder";
import { abortSessionSafe, forkSession, listCommands, revertSession, setSessionArchived, shellInSession } from "@/app/lib/opencode-session";
import { useSessionManagementStore as sessionManagementStore } from "@/react-app/domains/session/sidebar/session-management-store";
import {
  buildLegalworkWorkspaceBaseUrl,
  createLegalworkServerClient,
  LegalworkServerError,
  readLegalworkServerSettings,
  type LegalworkServerClient,
  type LegalworkWorkspaceInfo,
} from "@/app/lib/legalwork-server";
import {
  resolveWorkspaceEndpoint,
  workspaceServerId,
  type ResolvedWorkspaceEndpoint,
} from "@/app/lib/workspace-endpoint";
import { buildLegalworkEnvRuntimeKey } from "@/app/lib/legalwork-env-runtime";
import {
  revealDesktopItemInDir,
  pickDirectory,
  resolveWorkspaceListSelectedId,
  workspaceBootstrap,
  workspaceForget,
  workspaceSetRuntimeActive,
  workspaceSetSelected,
  openDesktopUrl,
  type LegalworkServerInfo,
  type WorkspaceInfo,
  type WorkspaceList,
} from "@/app/lib/desktop";
import type {
  ComposerAttachment,
  ComposerDraft,
  ComposerPart,
  ModelOption,
  ModelRef,
  SlashCommandOption,
  WorkspacePreset,
  WorkspaceConnectionState,
  ProviderListItem,
  WorkspaceDisplay,
  WorkspaceSessionGroup,
} from "@/app/types";
import {
  getWorkspaceTaskLoadErrorDisplay,
  isDesktopRuntime,
  isElectronRuntime,
  isOfficeAddinRuntime,
  normalizeDirectoryPath,
  normalizeSessionStatus,
  resolveModelDisplayName,
  safeStringify,
} from "@/app/utils";
import { currentLocale, t } from "@/i18n";
import {
  type RouteWorkspace,
  type RouteSession,
  describeRouteError,
  describeWorkspaceCreateError,
  downloadWorkspaceJson,
  folderNameFromPath,
  getSessionStatus,
  isActiveSessionStatus,
  isTransientStartupError,
  mapDesktopWorkspace,
  mergeRouteWorkspaces,
  orderRouteWorkspaces,
  toSessionGroups,
  workspaceExportFilename,
  workspaceLabel,
} from "@/react-app/shell/route-workspaces";
import { useLocal } from "@/react-app/kernel/local-provider";
import { useClassPicker } from "@/react-app/kernel/use-class-picker";
import { useChatModelPreferences } from "@/react-app/kernel/use-chat-model-preferences";
import { useNotificationStore } from "@/react-app/kernel/notification-store";
import { usePlatform } from "@/react-app/kernel/platform";
import { useCalendarReminderClaims } from "./use-calendar-reminder-claims";
import { onSyncPoke, useSyncEvents } from "@/react-app/kernel/sync-events";
import { SessionPage, type OpenSessionTab } from "@/react-app/domains/session/chat/session-page";
import { AppHome, type HomeDraftParts } from "@/react-app/domains/session/home/app-home";
import { buildComposerDraft } from "@/react-app/domains/session/surface/composer/composer-draft";
import { composerTools } from "@/react-app/domains/session/surface/composer/composer-tools";
import { submitHomeMessage, type PendingHomeMessage } from "@/react-app/domains/session/home/home-submission";
import type { HomeDraftAttachment } from "@/react-app/domains/session/home/home-attachments";
import { seedSubmittedMessage, snapshotKey } from "@/react-app/domains/session/sync/session-sync";
import type { ConnectAiAction } from "@/react-app/domains/session/surface/session-surface";
import { isInternalSession, isTimekeepingProject } from "@legalwork/types/session-visibility";
import { Button } from "@/components/ui/button";
import { timeTrackingProfile } from "../domains/back-office/time-tracking-profile";
import { useWorkdayRoute } from "./workday-activity";
import { ReactSessionRuntime } from "@/react-app/domains/session/sync/runtime-sync";
import { useSessionActivityStore } from "@/react-app/domains/session/status/session-activity-store";
import { buildLegalworkEnvSystemContext } from "@/react-app/domains/session/sync/env-context";
import {
  applySessionRevert,
} from "@/react-app/domains/session/sync/session-sync";
import { firstLineLocalFileParts } from "@/react-app/domains/session/sync/prompt-file-parts";
import { useSessionInteractions } from "@/react-app/domains/session/sync/use-session-interactions";
import { useQueryCacheState } from "@/react-app/infra/query-cache-state";
import { isAssistantConversation } from "@/react-app/domains/session/chat/assistant-conversation";
import { useHostApprovalSync } from "./use-host-approval-sync";
import { emptyInteractionSessions, interactionSessionsKey, seedInteractionSessions, type InteractionSessions } from "@/react-app/domains/session/sync/interaction-state";
import { useModelBehavior } from "@/react-app/domains/session/surface/use-model-behavior";
import { runFusionSend, buildFusionTraceSystemPrompt } from "@/react-app/domains/session/fusion/fusion-controller";
import { getFusionSelectedModels, isFusionEnabled } from "@/react-app/domains/session/fusion/fusion-store";
import { useModelPicker } from "@/react-app/domains/session/modals/use-model-picker";
import { appMentionInstruction } from "@/react-app/domains/session/surface/composer/app-mentions";
import { CreateProjectModal, type CreateProjectInput } from "@/react-app/domains/workspace/create-project-modal";
import { NewChatDialog } from "@/react-app/domains/session/sidebar/new-chat-dialog";
import { engineReloadInFlight } from "@/react-app/domains/connections/provider-auth/store";
import { useSessionProviderAuth } from "@/react-app/domains/connections/provider-auth/use-session-provider-auth";
import { useServedModelsReload } from "@/react-app/domains/connections/use-served-models-reload";
import { AiPlansOverlay } from "@/react-app/domains/onboarding/ai-plans-overlay";
import { EngineProjectRecovery } from "@/react-app/domains/workspace/engine-project-approval";
import { SyncProviderSetup } from "@/react-app/domains/connections/provider-auth/sync-provider-setup";
import { FirstProjectContext, type FirstProjectChat } from "@/components/chat/chat-workspace-context";
import { useShellConfig } from "./shell-config";
import { FirstProjectStep, suggestedProjectInput, useFirstProjects } from "@/react-app/domains/onboarding/first-projects";
import { ConnectionsStep } from "@/react-app/domains/onboarding/connections-step";
import { OfficeStep } from "@/react-app/domains/onboarding/office-step";
import { ResearchDatabasesStep } from "@/react-app/domains/onboarding/research-databases";
import { ProjectStep, WelcomePage, type ProjectCreatePhase } from "@/react-app/domains/onboarding/welcome-page";
import { resumeOnboardingStage, nextOnboardingStage, onboardingProgress, previousOnboardingStage, type OnboardingStage } from "@/react-app/domains/onboarding/onboarding-steps";
import { chooseCloudDictation } from "@/react-app/domains/onboarding/cloud-dictation";
import { captureAppError } from "@/app/lib/app-error";
import {
  ensureTemplateWorkflowWatcher,
  useHiddenTemplateWorkspaceIds,
  useTemplateWorkflowRun,
} from "@/react-app/domains/settings/state/template-workflow-generation";
import { RenameWorkspaceModal } from "@/react-app/domains/workspace/rename-workspace-modal";
import { useProjectSyncPoller } from "@/react-app/domains/workspace/project-sync-store";
import { refreshTaskQueries } from "@/react-app/domains/tasks/tasks-queries";
import { ProjectShareHost } from "@/react-app/domains/workspace/project-sync";
import { ModelPickerModal } from "@/react-app/domains/session/modals/model-picker-modal";
import { CommandPalette, type SearchWorkspace, type SessionOption as PaletteSessionOption } from "./command-palette";
import type { ContentSearchResult } from "@legalwork/types/search";
import { useSearchNavigation } from "./search-navigation";
import {
  eigenweltBillingUrl,
  hasEigenweltFeature,
  invalidateEigenweltEntitlements,
  useEigenweltEntitlements,
} from "@/react-app/domains/connections/eigenwelt-entitlements";
import { getDisplaySessionTitle } from "@/app/lib/session-title";
import { useBootState } from "./boot-state";
import { removeProjectFromSidebar } from "./project-removal";
import {
  forgetWorkspaceMemory,
  readLastProjectId,
  writeLastProjectId,
  readActiveWorkspaceId,
  readLastSessionFor,
  readLastWikiWorkspaceId,
  writeLastWikiWorkspaceId,
  readWorkspaceOrderIds,
  writeActiveWorkspaceId,
  writeLastSessionFor,
  writeWorkspaceOrderIds,
} from "./session-memory";
import {
  publishInspectorSlice,
  recordInspectorEvent,
} from "../../app/lib/app-inspector";
import { saveSessionDraft } from "@/react-app/domains/session/sync/draft-store";
import { useControlAction, type LegalworkControlAction } from "./control/control-provider";
import { useReactRenderWatchdog } from "./react-render-watchdog";

import { filterProviderList } from "@/app/utils/providers";
import {
  aiAccessState,
  forgetEigenweltAccount,
  isAiPlansVariant,
  readRememberedEigenweltAccount,
  rememberEigenweltAccount,
  type RememberedEigenweltAccount,
} from "@/app/lib/eigenwelt-access";
import { ensureDesktopLocalLegalworkConnection } from "./desktop-local-legalwork";
import { resolveLegalworkConnection } from "./legalwork-connection";
import { useReloadCoordinator } from "./reload-coordinator";
import { useShellShortcuts } from "./use-shell-shortcuts";
import { useStartChat } from "../domains/session/sidebar/start-chat";
import { useEngineReload } from "./use-engine-reload";
import { useSessionGroupSync } from "./use-session-group-sync";
import { useWorkspaceRouteState } from "./use-workspace-route-state";
import { getReactQueryClient } from "@/react-app/infra/query-client";
import { useSessionControlActions } from "@/react-app/domains/session/control/session-control-actions";
import { wikiWorkspaceRoute, composerSettingsPath, integrationsRoute, homeRoute, homeProjectIdFromSearch, isSessionIndexRoute, workspaceProjectRoute, workspaceSessionRoute, workspaceSettingsRoute, workspaceTasksRoute, type ComposerSettingsSection } from "./workspace-routes";
import { SettingsSurface } from "./settings-route";
import { loadPluginSelectionContext } from "@/react-app/domains/session/surface/composer/plugin-selection";
import { WorkspaceProvider } from "./workspace-provider";
import {
  countConnectedProviders,
  ensureProviderListQuery,
  getAvailableDefaultModel,
  getConnectedProviderItems,
  isModelAvailableInConnectedProviders,
  refreshProviderListQueries,
  useProviderListQuery,
} from "@/react-app/infra/provider-list-query";

/**
 * Serialize an SDK error value into a string that parseSessionError can parse.
 * Preserves the original shape (name, data, message) as JSON when possible,
 * so the session surface can detect ProviderModelNotFoundError and offer
 * recovery actions like "Change model".
 */
function serializeSDKError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    try {
      return JSON.stringify(error);
    } catch {
      const msg = (error as Record<string, unknown>).message;
      return typeof msg === "string" ? msg : String(error);
    }
  }
  return String(error);
}

function describeTaskCreateError(error: unknown) {
  const message = describeRouteError(error);
  const lower = message.toLowerCase();
  if (
    lower.includes("failed to fetch") ||
    lower.includes("connection") ||
    lower.includes("fetch failed") ||
    lower.includes("econnrefused") ||
    lower.includes("connection lost") ||
    lower.includes("internal_error") ||
    lower.includes("unexpected server error")
  ) {
    return t("session_route.opencode_unavailable_detail");
  }
  return message;
}

function focusPromptSoon() {
  if (typeof window === "undefined") return;
  const focus = () => window.dispatchEvent(new Event("legalwork:focusPrompt"));
  [0, 80, 240, 600].forEach((delay) => window.setTimeout(focus, delay));
}

// All workspace-scoped server URLs/clients/tokens come from
// `resolveWorkspaceEndpoint` in apps/app/src/app/lib/workspace-endpoint.ts.
// Don't compose `<baseUrl>/workspace/<id>` here.

async function fileToDataUrl(file: File, mimeType: string) {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read attachment: ${file.name}`));
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.readAsDataURL(new Blob([file], { type: mimeType }));
  });
}

function attachmentMime(attachment: ComposerAttachment) {
  if (attachment.kind === "image") return attachment.mimeType;
  if (attachment.mimeType === "application/pdf") return attachment.mimeType;
  // Everything else is sent as text; unsupported binary mimes poison
  // server-side session history (see sync/attachment-support.ts).
  return "text/plain";
}

async function draftToParts(draft: ComposerDraft, workspaceRoot: string, client:Client, contentRoot?: string) {
  const parts: import("@/app/lib/opencode-view").PromptPart[] = [];
  const root = workspaceRoot.trim();

  const toAbsolutePath = (path: string) => {
    const trimmed = path.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("/")) return trimmed;
    if (/^[a-zA-Z]:\\/.test(trimmed)) return trimmed;
    if (!root) return "";
    return `${workspaceFileRoot({path: root, contentPath: contentRoot}, trimmed)}/${trimmed}`.replace(/\/\/+/g, "/");
  };

  const filenameFromPath = (path: string) => {
    const normalized = path.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? "file";
  };

  for (const part of draft.parts) {
    if (part.type === "text") {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "paste") {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "agent") {
      parts.push({ type: "agent", name: part.name });
      continue;
    }
    if (part.type === "skill") {
      parts.push(await resolvePromptSkill(client,part.name,root));
      continue;
    }
    if (part.type === "plugin") {
      parts.push({ type: "text", text: `[plugin ${JSON.stringify(part.label)}]` });
      continue;
    }
    if (part.type === "app") {
      parts.push({ type: "text", text: appMentionInstruction(part.name) });
      continue;
    }
    if (part.type === "file") {
      const absolute = toAbsolutePath(part.path);
      if (!absolute) continue;
      parts.push({
        type: "file",
        mime: "text/plain",
        url: `file://${absolute}`,
        filename: filenameFromPath(part.path),
      });
    }
  }

  parts.push(...firstLineLocalFileParts(draft.resolvedText ?? draft.text, root));

  parts.push(
    ...(await Promise.all(
      draft.attachments.map(async (attachment) => {
        const mime = attachmentMime(attachment);
        return {
          type: "file" as const,
          url: await fileToDataUrl(attachment.file, mime),
          filename: attachment.name,
          mime,
        };
      }),
    )),
  );

  return parts;
}

export function SessionRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  const detached = useDetachedWindow();
  // Page content and sidebar layout must change with the same route render.
  // Mirroring the URL in state lets urgent updates reopen the chat sidebar
  // while React Router is still committing a top-level navigation.
  const mainPage = sessionMainPage(location.pathname);
  const timeSection = timePage(location.pathname);
  const backOfficePage = Boolean(timeSection) || location.pathname === "/back-office" || location.pathname.startsWith("/back-office/");
  const showWikis = mainPage === "wikis";
  const manageWikis = showWikis && new URLSearchParams(location.search).get("manage") === "1";
  const showEvals = mainPage === "evals";
  const showWorkflows = mainPage === "workflows";
  const showRecorder = mainPage === "recorder";
  const showTasks = mainPage === "tasks";
  const recorderOff = useOrgPolicyForbids("recorder.allow");
  const [recorderProject, setRecorderProject] = useState<{ id: string; name: string } | null>(null);
  const recordingSessionStarting = useRef(false);
  // A task a notification asked to show: a null id opens the task list.
  // Chat chips open their task in the side panel instead.
  const [openTask, setOpenTask] = useState<{ id: string | null; at: number } | null>(null);
  const showEvalsPane = () => navigate("/evals");
  const showWorkflowsPane = () => navigate("/workflows");
  const showRecorderPane = () => {
    setRecorderProject(null);
    navigate("/recorder");
  };
  const showTasksPane = useCallback(() => navigate("/tasks"), [navigate]);
  // The Tasks pane is where task announcements are read — once the user looks
  // at it: while it is open AND the window is in front, the counts next to
  // Tasks and on the app icon stay clear. An announcement that arrives while
  // the window is in the background stays counted until the window comes
  // back. Reading Tasks in any app window clears those announcements.
  useEffect(() => {
    if (!showTasks) return;
    const markRead = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const store = useNotificationStore.getState();
      if (store.notifications.some((notification) => notification.kind === "tasks" && notification.readAt === null)) {
        store.markKindRead("tasks");
      }
    };
    markRead();
    const unsubscribe = useNotificationStore.subscribe(markRead);
    window.addEventListener("focus", markRead);
    document.addEventListener("visibilitychange", markRead);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", markRead);
      document.removeEventListener("visibilitychange", markRead);
    };
  }, [showTasks]);
  useEffect(() => {
    const pending = takePendingTasksPaneRequest();
    if (pending) {
      setOpenTask({ id: pending.taskId, at: Date.now() });
    }
    const handleRequest = (event: Event) => {
      // useShowTasksPane owns navigation. Only consume the selection here,
      // so a notification does not add the same page to history twice.
      takePendingTasksPaneRequest();
      const taskId = (event as CustomEvent<Partial<TasksPaneOpenDetail>>).detail?.taskId ?? null;
      setOpenTask({ id: taskId, at: Date.now() });
    };
    window.addEventListener(TASKS_PANE_OPEN_EVENT, handleRequest);
    return () => window.removeEventListener(TASKS_PANE_OPEN_EVENT, handleRequest);
  }, []);
  const platform = usePlatform();
  const local = useLocal();
  const reloadCoordinator = useReloadCoordinator();
  const [timeChatWorkspace, setTimeChatWorkspace] = useState<import("./route-workspaces").RouteWorkspace | null>(null);
  const selectEmbeddedWorkspace = useCallback((workspace: import("@/app/lib/legalwork-server").LegalworkWorkspaceInfo | null) => {
    setTimeChatWorkspace(current => current?.id === workspace?.id ? current : workspace ? { ...workspace, displayNameResolved: workspace.displayName || workspace.name } : null);
  }, []);
  const [legalworkServerHostInfoState, setLegalworkServerHostInfoState] = useState<LegalworkServerInfo | null>(null);
  const [legalworkServerSettingsVersion, setLegalworkServerSettingsVersion] = useState(0);
  const {
    navigateToWorkspaceSession,
    routeWorkspaceId,
    selectedSessionId,
    loading,
    effectiveLoading,
    client,
    baseUrl,
    token,
    hostToken,
    workspaces,
    setWorkspaces,
    workspacesRef,
    workspaceOrderIds,
    setWorkspaceOrderIds,
    workspaceOrderIdsRef,
    sessionsByWorkspaceId,
    setSessionsByWorkspaceId,
    sessionsByWorkspaceIdRef,
    errorsByWorkspaceId,
    setErrorsByWorkspaceId,
    workspaceConnectionOverrides,
    routeError,
    setRouteError,
    legacySelectedWorkspaceId,
    setLegacySelectedWorkspaceId,
    retryingWorkspaceIds,
    setRetryingWorkspaceIds,
    forgetSession,
    startupRetryTimerRef,
    selectedWorkspaceId,
    selectedWorkspace,
    selectedWorkspaceRoot,
    selectedWorkspaceEndpoint,
    selectedWorkspaceServerToken,
    opencodeBaseUrl,
    opencodeClient,
    selectedWorkspaceIsLoading,
    selectedWorkspaceError,
    routeNotFoundMessage,
    endpointForWorkspace,
    refreshRouteState,
    reconnect,
    loadWorkspaceSessionsInBackground,
    loadShownSessionLists,
    rememberPendingCreatedSession,
    handleRuntimeSessionLoaded,
    handleRuntimeSessionUpdated,
  } = useWorkspaceRouteState({
    pageWorkspace: timeSection ? timeChatWorkspace : null,
    onServerSettingsChanged: () => setLegalworkServerSettingsVersion((value) => value + 1),
    onHostInfo: setLegalworkServerHostInfoState,
  });
  useEffect(() => {
    const openRecorder = () => {
      const recording = useRecorderStore.getState().recording;
      const projectId = recording?.projectIds?.[0];
      if (recording && !recording.ephemeral && projectId) {
        requestRecordingTranscript(recording, projectId);
        if (routeWorkspaceId !== projectId) navigate(workspaceSessionRoute(projectId) + "?view=workspace");
        return;
      }
      setRecorderProject(null);
      navigate(recording && !recording.ephemeral ? `/recorder?recording=${encodeURIComponent(recording.id)}` : "/recorder");
    };
    window.addEventListener("legalwork:open-recorder", openRecorder);
    if (new URLSearchParams(location.search).get("recorder") === "1") openRecorder();
    return () => window.removeEventListener("legalwork:open-recorder", openRecorder);
  }, [navigate, location.search, routeWorkspaceId]);
  const currentSessionRoute = useRef({ sessionId: selectedSessionId, workspaceId: selectedWorkspaceId });
  currentSessionRoute.current = { sessionId: selectedSessionId, workspaceId: selectedWorkspaceId };
  const wikis = useQuery({
    queryKey: ["wikis", baseUrl],
    queryFn: () => client!.listWikis(),
    enabled: Boolean(client),
  });
  const activeWiki = showWikis ? wikis.data?.items.find(wiki => wiki.workspaceId === routeWorkspaceId) : undefined;
  useResearchWiki(client, Boolean(hostToken), refreshRouteState, local.prefs.researchCountry || undefined);
  const rememberedWikiWorkspaceId = readLastWikiWorkspaceId(baseUrl);
  const preferredWiki = wikis.data?.items.find(wiki => wiki.workspaceId === rememberedWikiWorkspaceId) ?? wikis.data?.items[0];
  // The manager is a destination, not a placeholder while restoring a wiki.
  const openingWiki = showWikis && !manageWikis && !activeWiki && (Boolean(preferredWiki)
    || (!wikis.data && !wikis.isError && (Boolean(client) || effectiveLoading)));
  useEffect(() => {
    if (isDesktopRuntime() && wikis.data) usePanelTabStore.getState().reconnectLocalTabs(baseUrl, wikis.data.items.map(wiki => wiki.id));
  }, [baseUrl, wikis.data]);
  const openWikiWorkspace = useCallback((wiki: WikiVault, options?: { replace?: boolean }) => {
    // Wikis created by another window or API can precede the workspace list.
    if (!workspacesRef.current.some(workspace => workspace.id === wiki.workspaceId)) void refreshRouteState();
    writeLastWikiWorkspaceId(baseUrl, wiki.workspaceId);
    const panel = usePanelTabStore.getState().sessions[workspacePanelKey(wiki.workspaceId)];
    const activeId = panel?.panes.find(pane => pane.id === panel.focusedPaneId)?.activeTabId ?? panel?.activeTabId;
    const active = panel?.tabs.find(tab => tab.id === activeId);
    navigate(wikiWorkspaceRoute(wiki.workspaceId, active?.type === "chat" ? active.sessionId : null), options);
  }, [baseUrl, navigate, refreshRouteState, workspacesRef]);
  useEffect(() => {
    if (!wikis.data) return;
    // Canonicalize old wiki chat links without changing their session.
    if (!showWikis && selectedWorkspace?.preset === "wiki" && (isSessionIndexRoute(location.pathname) || location.pathname.startsWith(`/workspace/${encodeURIComponent(selectedWorkspace.id)}/session/`))) {
      navigate(wikiWorkspaceRoute(selectedWorkspace.id, selectedSessionId) + location.search, { replace: true });
      return;
    }
    if (!showWikis || manageWikis) return;
    if (activeWiki) { writeLastWikiWorkspaceId(baseUrl, activeWiki.workspaceId); return; }
    if (preferredWiki) openWikiWorkspace(preferredWiki, { replace: true });
    else if (routeWorkspaceId) navigate("/wikis", { replace: true });
  }, [wikis.data, showWikis, manageWikis, activeWiki, preferredWiki, baseUrl, routeWorkspaceId, selectedWorkspace, selectedSessionId, location.pathname, location.search, navigate, openWikiWorkspace]);
  const eigenweltEntitlementsQuery = useEigenweltEntitlements({ client, workspaceId: selectedWorkspaceId });
  const requestsAccess = useRequestsAccess(client, selectedWorkspaceId);
  const assistantIncluded = hasAssistantSubscription(eigenweltEntitlementsQuery.data);
  const [assistantUpgrade, setAssistantUpgrade] = useState<"closed" | "intro" | "plans">("closed");
  const pendingAssistantOpen = useRef(false);
  useEffect(() => {
    // Home can use the internal Assistant workspace without opening the Assistant.
    if (mainPage || !selectedSessionId || local.prefs.onboardingStage !== "done") return;
    if (eigenweltEntitlementsQuery.data && !assistantIncluded && selectedWorkspace?.preset === "main-assistant") setAssistantUpgrade("intro");
  }, [assistantIncluded, eigenweltEntitlementsQuery.data?.connected, selectedWorkspace?.id, local.prefs.onboardingStage, mainPage, selectedSessionId]);
  const assistant = useQuery(currentAssistantQuery(client));
  const savedAssistant = useQuery({
    ...savedAssistantQuery(client), enabled: Boolean(client) && !isOfficeAddinRuntime(),
    staleTime: 30_000,
  });
  useEffect(() => {
    if (client && savedAssistant.data) seedSavedAssistant(getReactQueryClient(), client.baseUrl, savedAssistant.data);
  }, [client, savedAssistant.data]);
  const interactionKey = useMemo(() => interactionSessionsKey(selectedWorkspaceId), [selectedWorkspaceId]);
  const interactionSessions = useQueryCacheState<InteractionSessions>(interactionKey, emptyInteractionSessions);
  const selectedSessionInfo = selectedSessionId ? interactionSessions[selectedSessionId]
    ?? sessionsByWorkspaceId[selectedWorkspaceId]?.find(session => session.id === selectedSessionId) : undefined;
  // Resolve unfamiliar links before treating them as a daily Assistant chat.
  useQuery({
    queryKey: ["assistant-session-info", baseUrl, selectedWorkspaceId, selectedSessionId],
    enabled: Boolean(opencodeClient && selectedWorkspace?.preset === "main-assistant" && selectedSessionId && !selectedSessionInfo && selectedSessionId !== assistant.data?.day.sessionId),
    queryFn: async () => {
      if (!opencodeClient || !selectedSessionId) throw new Error(t("session.load_failed"));
      const info = await readSession(opencodeClient, selectedSessionId);
      seedInteractionSessions(selectedWorkspaceId, [{ id: info.id, parentID: info.parentID ?? undefined, title: info.title }]);
      return info;
    },
  });
  const assistantActive = selectedWorkspace?.preset === "main-assistant" && !mainPage && !backOfficePage
    && isAssistantConversation(selectedSessionId, assistant.data?.day.sessionId, selectedSessionInfo);
  // Home already knows today's Assistant. Load its transcript in the shared
  // cache so opening it does not start from an empty loading screen.
  useEffect(() => {
    const current = assistant.data;
    if (!client || !current || (location.pathname !== "/home" && !isSessionIndexRoute(location.pathname))) return;
    void getReactQueryClient().prefetchQuery({
      queryKey: snapshotKey(current.workspace.id, current.day.sessionId),
      queryFn: async () => (await client.getSessionSnapshot(current.workspace.id, current.day.sessionId, { limit: 140, fileReferences: true })).item,
      staleTime: 30_000,
    });
  }, [client, assistant.data, location.pathname]);
  const assistantOnboarding = useQuery({
    queryKey: ["assistant-onboarding", client?.baseUrl],
    enabled: Boolean(client) && assistantIncluded && Boolean(assistant.data) && !isOfficeAddinRuntime(),
    queryFn: () => { if (!client) throw new Error("Server unavailable"); return client.mainAssistantOnboarding(); },
    refetchOnWindowFocus: "always",
  });
  useEffect(() => {
    if (!client || !assistantActive || !assistantOnboarding.data?.greetingUnread) return;
    void client.viewAssistantGreeting().then(state => {
      getReactQueryClient().setQueryData(["assistant-onboarding", client.baseUrl], state);
    }).catch(error => console.warn("Could not mark the Assistant greeting read", error));
  }, [client, assistantActive, assistantOnboarding.data?.greetingUnread]);
  useEffect(() => {
    if (!assistant.data) return;
    const workspace = assistant.data.workspace;
    usePanelTabStore.getState().setAssistantWorkspace(workspace.id);
    setWorkspaces(current => current.some(item => item.id === workspace.id) ? current : [...current, { ...workspace, displayNameResolved: assistant.data?.profile.name ?? t("assistant.title") }]);
    // Daily sessions are separate engine contexts, displayed as a single chat.
    if (assistantActive && selectedSessionId && selectedSessionId !== assistant.data.day.sessionId) {
      carryAssistantDraft(selectedSessionId, assistant.data.day.sessionId);
      navigate(workspaceSessionRoute(workspace.id, assistant.data.day.sessionId), { replace: true });
    }
  }, [assistant.data, assistantActive, selectedSessionId, navigate, setWorkspaces]);
  const assistantDisabled = !client || (!assistant.data && eigenweltEntitlementsQuery.isPending && !eigenweltEntitlementsQuery.isError);
  const openAssistant = useCallback(async (options?: { replace?: boolean }) => {
    if (!client) return;
    if (!assistantIncluded && !assistant.data) { pendingAssistantOpen.current = true; setAssistantUpgrade("intro"); return; }
    try {
      const current = await resolveAssistantChat(client, getReactQueryClient());
      getReactQueryClient().setQueryData(["main-assistant", client.baseUrl], current);
      const panels = usePanelTabStore.getState();
      panels.setAssistantWorkspace(current.workspace.id);
      panels.adoptChat(workspacePanelKey(current.workspace.id), current.day.sessionId, current.profile.name ?? t("assistant.title"), { preserveLayout: true });
      setWorkspaces(previous => previous.some(item => item.id === current.workspace.id) ? previous : [...previous, { ...current.workspace, displayNameResolved: current.profile.name ?? t("assistant.title") }]);
      navigate(workspaceSessionRoute(current.workspace.id, current.day.sessionId), { replace: options?.replace });
    } catch (error) { toast.error(error instanceof Error ? error.message : t("assistant.unavailable")); }
  }, [client, assistantIncluded, assistant.data, navigate, setWorkspaces]);
  useEffect(() => {
    if (!assistantIncluded || assistantUpgrade === "closed") return;
    setAssistantUpgrade("closed");
    if (pendingAssistantOpen.current) { pendingAssistantOpen.current = false; void openAssistant(); }
  }, [assistantIncluded, assistantUpgrade, openAssistant]);
  const saveAssistantProfile = useCallback(async (profile: AssistantProfile) => {
    if (!client) throw new Error(t("assistant.unavailable"));
    const saved = await client.updateAssistantProfile(profile);
    const cache = getReactQueryClient();
    cache.setQueryData(savedAssistantQuery(client).queryKey, previous => previous && { ...previous, profile: saved.profile });
    const current = await client.mainAssistantCurrent();
    cache.setQueryData(["main-assistant", client.baseUrl], current);
    cache.setQueryData(["assistant-onboarding", client.baseUrl], await client.mainAssistantOnboarding());
  }, [client]);
  const answerAssistantOnboarding = useCallback(async (answer: { name: string } | { icon: AssistantAvatarIcon }) => {
    if (!client) throw new Error(t("assistant.unavailable"));
    const state = await client.answerAssistantOnboarding(answer);
    const current = await client.mainAssistantCurrent();
    const cache = getReactQueryClient();
    cache.setQueryData(["main-assistant", client.baseUrl], current);
    cache.setQueryData(["assistant-onboarding", client.baseUrl], state);
    cache.setQueryData(savedAssistantQuery(client).queryKey, { ...current, onboarding: state });
  }, [client]);
  // Projects synced with the firm arrive, leave and get renamed in the background.
  useProjectSyncPoller(client, () => void refreshRouteState(), (workspaceIds) => {
    // Sync changed files of these projects here: whatever shows them reloads.
    for (const id of workspaceIds) {
      void getReactQueryClient().invalidateQueries({ predicate: (query) => query.queryKey.includes(id) });
    }
  }, (workspaceIds) => {
    // Sync took these projects off this computer (access ended, or removed from Home).
    void Promise.all(workspaceIds.map((id) => forgetWorkspaceHere(id))).then(() => refreshRouteState()).catch(error => toast.error(t("workspace.remove_failed"), { description: describeRouteError(error) }));
  });
  // The server says when projects or tasks changed here: what shows them re-reads.
  useSyncEvents(client);
  useHostApprovalSync(client, workspaces, selectedSessionId);
  useSessionInbox(client, workspaces, sessionsByWorkspaceId, loadShownSessionLists);
  // Claims reminders when the server announces one is due (and every 5 minutes for platform-held
  // ones); it reads navigate through a ref, so route changes do not restart or repeat the claim.
  useCalendarReminderClaims(client, detached, platform, navigate);
  useEffect(() => onSyncPoke((poke) => {
    if (poke.projects || poke.resync) {
      void getReactQueryClient().invalidateQueries({ queryKey: ["project-sync"] });
      void getReactQueryClient().invalidateQueries({ queryKey: ["main-assistant"] });
      void getReactQueryClient().invalidateQueries({ queryKey: ["assistant-onboarding"] });
      void refreshRouteState();
    }
    if (poke.tasks || poke.resync) refreshTaskQueries(getReactQueryClient());
    // The firm's policy may have changed the engine's providers.
    if (poke.policy) void refreshProviderListQueries(getReactQueryClient());
  }), [refreshRouteState]);
  useEffect(() => {
    if (!routeWorkspaceId || !location.pathname.endsWith("/project")) return;
    const search = new URLSearchParams(location.search);
    const oldTab = search.get("tab");
    if (!oldTab) return;
    search.delete("tab");
    navigate({ pathname: oldTab === "tasks" ? workspaceTasksRoute(routeWorkspaceId) : location.pathname, search: search.toString(), hash: location.hash }, { replace: true });
  }, [location.pathname, location.search, location.hash, routeWorkspaceId, navigate]);
  // Agent selection is persisted in local prefs (like the model variant) so
  // it survives reloads instead of silently falling back to "build" (#2101).
  const selectedAgent = local.prefs.selectedAgent;
  const setSelectedAgent = useCallback(
    (agent: string | null) => {
      local.setPrefs((previous) => ({ ...previous, selectedAgent: agent }));
    },
    [local.setPrefs],
  );
  // One-way latch for "a refreshRouteState is currently running"; prevents
  // overlapping route refreshes from queueing up when the user clicks fast.
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const [requestChat, setRequestChat] = useState<{server:string;id:string} | null>(null);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [viewDeleteRequest, setViewDeleteRequest] = useState<SessionViewDeleteRequest | null>(null);
  const [selectCreatedProjectForHome, setSelectCreatedProjectForHome] = useState(false);
  const [createWorkspaceBusy, setCreateWorkspaceBusy] = useState(false);
  const [createWorkspaceError, setCreateWorkspaceError] = useState<string | null>(null);
  const [renameWorkspaceId, setRenameWorkspaceId] = useState<string | null>(null);
  const [renameWorkspaceTitle, setRenameWorkspaceTitle] = useState("");
  const [renameWorkspaceBusy, setRenameWorkspaceBusy] = useState(false);
  const [developerMode] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("legalwork.developerMode") === "1";
  });
  const [providers, setProviders] = useState<ProviderListItem[]>([]);
  const [providerDefaults, setProviderDefaults] = useState<Record<string, string>>({});
  const [providerConnectedIds, setProviderConnectedIds] = useState<string[]>([]);
  const [disabledProviderIds, setDisabledProviderIds] = useState<string[]>([]);

  // Provider IDs that were just added — used to highlight them as

  // Provider catalog cache. Used to compute the reasoning/thinking variant
  // options for whichever model is currently selected so the composer's
  // behavior pill actually shows its options (bug: was empty before).

  const legalworkServerSettings = useMemo(
    () => readLegalworkServerSettings(),
    [legalworkServerSettingsVersion],
  );

  const activeReloadBlockingSessions = useMemo(
    () =>
      Object.values(sessionsByWorkspaceId)
        .flat()
        .flatMap((session) => {
          if (!isActiveSessionStatus(getSessionStatus(session))) return [];
          const id = String(session?.id ?? "");
          if (!id) return [];
          return [{
            id,
            title:
              String(session?.title ?? session?.slug ?? session?.id ?? "").trim() ||
              t("session.untitled"),
          }];
        }),
    [sessionsByWorkspaceId],
  );
  const activeSelectedWorkspaceSessionIds = useMemo(
    () =>
      (sessionsByWorkspaceId[selectedWorkspaceId] ?? []).flatMap((session) => {
        if (!isActiveSessionStatus(getSessionStatus(session))) return [];
        const id = String(session?.id ?? "").trim();
        return id ? [id] : [];
      }),
    [selectedWorkspaceId, sessionsByWorkspaceId],
  );

  const { engineReloadVersion, routeEngineInfo, reloadWorkspaceEngineFromUi } = useEngineReload({
    client,
    workspaceId: selectedWorkspaceId,
    workspace: selectedWorkspace,
    endpointForWorkspace,
    activeReloadBlockingSessions,
    onError: setRouteError,
    refreshRouteState,
  });

  const environmentRuntimeKey = useMemo(
    () => buildLegalworkEnvRuntimeKey({
      baseUrl: client?.baseUrl ?? null,
      pid: legalworkServerHostInfoState?.pid ?? null,
      port: legalworkServerHostInfoState?.port ?? null,
    }),
    [client?.baseUrl, legalworkServerHostInfoState?.pid, legalworkServerHostInfoState?.port],
  );

  const handleApplyEnvironmentChanges = useCallback(async () => {
    if (!isDesktopRuntime()) {
      throw new Error(t("settings.environment.apply_unavailable"));
    }
    if (activeReloadBlockingSessions.length > 0) {
      throw new Error(t("settings.environment.apply_blocked_active_tasks"));
    }
    if (!selectedWorkspaceRoot) {
      throw new Error(t("settings.environment.apply_no_local_workspace"));
    }
    const reloaded = await reloadWorkspaceEngineFromUi();
    if (!reloaded) {
      throw new Error(t("app.error_connect_first"));
    }
  }, [activeReloadBlockingSessions.length, reloadWorkspaceEngineFromUi, selectedWorkspaceRoot]);

  // Templates, wikis and Time tracking have their own navigation. Keep their
  // workspaces available to the session runtime while hiding them in Projects.
  const hiddenTemplateWorkspaceIds = useHiddenTemplateWorkspaceIds();
  const sessionActivityByWorkspaceId = useSessionActivityStore(state => state.statusesByWorkspaceId);
  const projectPickerWorkspaces = useMemo(() => workspaces.filter(workspace => !isTimekeepingProject(workspace)), [workspaces]);
  // The Files page and the project dialog browse this server's drives through one of its local projects.
  const filesWorkspaceId = (projectPickerWorkspaces.find(workspace => workspace.id === selectedWorkspaceId && workspace.workspaceType === "local") ?? projectPickerWorkspaces.find(workspace => workspace.workspaceType === "local"))?.id ?? null;
  const calendarSources = projectPickerWorkspaces.flatMap(workspace => { const endpoint = resolveWorkspaceEndpoint(workspace, { baseUrl, token, hostToken }); return endpoint ? [{ id: workspace.id, name: workspace.displayNameResolved || workspace.name || workspace.id, workspaceId: endpoint.workspaceId, client: endpoint.client }] : []; });
  const observedAgents = useMemo(() => projectPickerWorkspaces.flatMap(workspace => {
    const projectId = workspaceServerId(workspace);
    if (!projectId) return [];
    return (sessionsByWorkspaceId[workspace.id] ?? []).flatMap(session => {
      if (!session.id || isInternalSession(session)) return [];
      const activity = sessionActivityByWorkspaceId[projectId]?.[session.id];
      const running = activity ? ["thinking", "responding", "compacting"].includes(activity) : isActiveSessionStatus(getSessionStatus(session));
      return running ? [{ projectId, stream: session.id, title: getDisplaySessionTitle(session.title).slice(0, 500) }] : [];
    });
  }), [projectPickerWorkspaces, sessionsByWorkspaceId, sessionActivityByWorkspaceId]);
  const sidebarWorkspaces = useMemo(
    () => projectPickerWorkspaces.filter((workspace) => workspace.preset !== "wiki" && workspace.preset !== "main-assistant" && !hiddenTemplateWorkspaceIds.includes(workspace.id)),
    [hiddenTemplateWorkspaceIds, projectPickerWorkspaces],
  );
  useEffect(() => {
    if (sidebarWorkspaces.some(workspace => workspace.id === selectedWorkspaceId)) writeLastProjectId(selectedWorkspaceId);
  }, [sidebarWorkspaces, selectedWorkspaceId]);
  const workspaceSessionGroups = useMemo(
    () => toSessionGroups(showWikis && activeWiki ? workspaces.filter(workspace => workspace.id === activeWiki.workspaceId) : sidebarWorkspaces, sessionsByWorkspaceId, errorsByWorkspaceId, new Set(retryingWorkspaceIds)),
    [errorsByWorkspaceId, retryingWorkspaceIds, sessionsByWorkspaceId, sidebarWorkspaces, showWikis, activeWiki, workspaces],
  );
  const fileWorkspaceGroups = useMemo(
    () => toSessionGroups(sidebarWorkspaces, sessionsByWorkspaceId, errorsByWorkspaceId, new Set(retryingWorkspaceIds)),
    [errorsByWorkspaceId, retryingWorkspaceIds, sessionsByWorkspaceId, sidebarWorkspaces],
  );
  useSessionGroupSync({ workspaces, endpointForWorkspace });
  const seedWorkspaceActivitySessions = useSessionActivityStore((state) => state.seedWorkspaceSessions);

  // One project's list answer re-seeds that project only, not all of them.
  const seededSessionsRef = useRef(new Map<string, WorkspaceSessionGroup["sessions"]>());
  useEffect(() => {
    for (const group of workspaceSessionGroups) {
      const seeded = seededSessionsRef.current.get(group.workspace.id);
      if (seeded === group.sessions || (seeded?.length === 0 && group.sessions.length === 0)) continue;
      seededSessionsRef.current.set(group.workspace.id, group.sessions);
      seedWorkspaceActivitySessions(group.workspace.id, group.sessions);
      const sessions = group.sessions.map(session => ({ id: session.id, parentID: session.parentID ?? undefined, title: session.title ?? "" }));
      seedInteractionSessions(group.workspace.id, sessions);
      const serverId = workspaceServerId(group.workspace);
      if (serverId && serverId !== group.workspace.id) {
        seedWorkspaceActivitySessions(serverId, group.sessions);
        seedInteractionSessions(serverId, sessions);
      }
    }
  }, [seedWorkspaceActivitySessions, workspaceSessionGroups]);

  const sidebarSessionStatusById = useMemo(() => {
    const next: Record<string, string> = {};
    for (const group of workspaceSessionGroups) {
      const serverId = workspaceServerId(group.workspace);
      const workspaceStatuses = {
        ...(sessionActivityByWorkspaceId[group.workspace.id] ?? {}),
        ...(serverId ? sessionActivityByWorkspaceId[serverId] ?? {} : {}),
      };
      for (const session of group.sessions) {
        const status = workspaceStatuses[session.id];
        if (status) next[session.id] = status;
      }
    }
    return next;
  }, [sessionActivityByWorkspaceId, workspaceSessionGroups]);

  const sidebarActiveWorkspaceId = useMemo(() => {
    const sessionId = selectedSessionId?.trim() ?? "";
    if (sessionId) {
      const owner = workspaceSessionGroups.find((group) =>
        group.sessions.some((session) => session?.id === sessionId),
      );
      if (owner?.workspace.id) return owner.workspace.id;
    }
    return selectedWorkspaceId;
  }, [selectedSessionId, selectedWorkspaceId, workspaceSessionGroups]);

  const workspaceConnectionStateById = workspaceConnectionOverrides;

  // Recorder: subscribe to recorder events app-wide (the call overlay asks
  // must work even when the Recorder pane is closed) and keep the copilot
  // pointed at the active workspace's OpenCode client.
  useEffect(() => {
    void useRecorderStore.getState().init();
  }, []);
  useAutoOpenRecordingTranscript();
  const activeRecording = useRecorderStore(state => state.recording);
  const recordingChatSessionId = usePanelTabStore(state => {
    if (!routeWorkspaceId || !location.pathname.startsWith(workspaceSessionRoute(routeWorkspaceId))) return null;
    const panel = state.sessions[workspacePanelKey(routeWorkspaceId)];
    const visibleChats = panel?.tabs.filter(tab => tab.type === "chat" && panel.panes.some(pane => pane.activeTabId === tab.id));
    const chat = visibleChats?.find(tab => tab.type === "chat" && tab.sessionId === selectedSessionId) ?? visibleChats?.[0];
    return chat?.type === "chat" ? chat.sessionId : null;
  });
  // The workspace route can have a visible chat without a session in its URL.
  // Pick that chat too, while leaving parked tabs and other workspaces alone.
  useEffect(() => {
    if (!routeWorkspaceId || !recordingChatSessionId
      || !activeRecording || activeRecording.ephemeral || !activeRecording.projectIds?.includes(routeWorkspaceId)
      || !selectedWorkspaceRoot || !opencodeClient) return;
    void useRecorderStore.getState().startLiveTranscriptShare(
      recordingChatSessionId, selectedWorkspaceRoot, selectedWorkspaceRoot, opencodeClient, true,
    );
  }, [activeRecording, routeWorkspaceId, recordingChatSessionId, selectedWorkspaceRoot, selectedWorkspace?.workspaceType, opencodeClient]);
  useEffect(() => {
    registerRecorderCopilotContext({
      getClient: () => opencodeClient,
      getDirectory: () => selectedWorkspaceRoot || null,
    });
    return () => registerRecorderCopilotContext(null);
  }, [opencodeClient, selectedWorkspaceRoot]);

  const providerListQuery = useProviderListQuery({
    client: opencodeClient,
    baseUrl: opencodeBaseUrl,
    directory: selectedWorkspaceRoot || undefined,
  });
  const { providerCatalog, modelVariantLabel, modelBehaviorOptions, modelVariantValue } =
    useModelBehavior({
      providerList: providerListQuery.data,
      defaultModel: local.prefs.defaultModel,
      modelVariant: local.prefs.modelVariant ?? null,
    });
  const modelPicker = useModelPicker({
    client: opencodeClient,
    baseUrl: opencodeBaseUrl,
    workspaceRoot: selectedWorkspaceRoot,
  });
  const selectedModelUnavailable = Boolean(
    local.prefs.defaultModel &&
      providerListQuery.data &&
      !isModelAvailableInConnectedProviders(providerListQuery.data, local.prefs.defaultModel),
  );
  // Eigenwelt is the only connected provider and serves exactly one model:
  // there is nothing to pick and nothing to fuse, so the composer shows a
  // plain model label and hides the Fusion toggle.
  const soloEigenweltModel = useMemo(() => {
    const list = providerListQuery.data;
    if (!list) return false;
    const connected = getConnectedProviderItems(list);
    if (connected.length !== 1 || connected[0]?.id !== "eigenwelt") return false;
    return Object.keys(connected[0]?.models ?? {}).length === 1;
  }, [providerListQuery.data]);
  const hasUsableModel = Boolean(local.prefs.defaultModel && !selectedModelUnavailable);
  // How many providers are actually connected, read from the SAME provider
  // list that decides `selectedModelUnavailable`. The composer's red "model
  // no longer available" label is hidden in favour of the connect-AI bar only
  // when nothing is connected, so both must flip in one render — deriving the
  // count from the separately-refreshed `providerConnectedIds` state made
  // signing out of Eigenwelt flash the red label first (the query had already
  // dropped the provider while that state still listed it). Falls back to the
  // state only before the query has resolved.
  const usableProviderCount = useMemo(() => {
    // A usable selection guarantees a connected provider even before the query
    // resolves on a cold start.
    if (hasUsableModel) return 1;
    if (!providerListQuery.data) return providerConnectedIds.length;
    return countConnectedProviders(providerListQuery.data, disabledProviderIds);
  }, [disabledProviderIds, hasUsableModel, providerConnectedIds, providerListQuery.data]);
  const { setPrefs } = local;
  // A fresh connection must leave the composer ready to use. Native provider
  // defaults also follow Azure's background catalog-to-deployment discovery.
  useEffect(() => {
    const list = providerListQuery.data;
    if (!list || !getAvailableDefaultModel(list, local.prefs.defaultModel)) return;
    setPrefs((previous) => {
      const model = getAvailableDefaultModel(list, previous.defaultModel);
      return model ? { ...previous, defaultModel: model, modelVariant: null, modelAutoSelected: true } : previous;
    });
  }, [local.prefs.defaultModel, providerListQuery.data, setPrefs]);
  // Creating a chat only needs a reachable workspace — `session.create` never
  // touches a model. A missing or dead model selection must NOT block it: the
  // new chat opens with the connect-AI bar above the composer, which is where
  // the ways out (trial / log in / bring your own) live.
  const canCreateChat = Boolean(
    opencodeClient && selectedWorkspaceId && !loading && !selectedWorkspaceError,
  );

  const officeOff = useOrgPolicyForbids("officeAddins.allow");
  const onboardingFlow = { desktop: isDesktopRuntime() && !officeOff };
  // Replay setup in development without updating the saved first-run state.
  const [previewStage, setPreviewStage] = useState<OnboardingStage | "welcome" | null>(null);
  const [previewAnalytics, setPreviewAnalytics] = useState(local.prefs.analyticsEnabled ?? true);
  const [officeVisited, setOfficeVisited] = useState(false);
  useEffect(() => {
    if (!import.meta.env.DEV || local.prefs.onboardingStage !== "done") return;
    const replay = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.code === "KeyO") {
        event.preventDefault();
        setOfficeVisited(false);
        setPreviewStage("welcome");
      }
    };
    window.addEventListener("keydown", replay);
    return () => window.removeEventListener("keydown", replay);
  }, [local.prefs.onboardingStage]);
  const onboardingStage = previewStage ?? resumeOnboardingStage(local.prefs.onboardingStage, onboardingFlow);
  const [firstProjectPhase, setFirstProjectPhase] = useState<ProjectCreatePhase | null>(null);
  const firstProjects = useFirstProjects(client, eigenweltEntitlementsQuery.data,
    !sidebarWorkspaces.length || firstProjectPhase || previewStage ? onboardingStage : "done", local.prefs.promptSuggestions);
  const setOnboardingStage = useCallback((stage: OnboardingStage | "done") => {
    if (previewStage) {
      setPreviewStage(stage === "done" ? null : stage);
      return;
    }
    local.setPrefs(previous => ({
      ...previous,
      onboardingStage: stage,
      ...(stage === "done" ? { hasCompletedOnboarding: true } : {}),
    }));
  }, [local.setPrefs, previewStage]);
  const onboardingAiMethod = useRef<"connected" | "own_model" | "existing">("existing");
  const finishOnboarding = () => {
    setOnboardingStage("done");
    if (!previewStage) captureAnalyticsEvent("onboarding_completed", { ai: onboardingAiMethod.current });
  };
  const continueOnboarding = (from: OnboardingStage) => {
    const next = nextOnboardingStage(from, onboardingFlow);
    if (next !== "done") return setOnboardingStage(next);
    finishOnboarding();
    navigate("/home", { replace: true });
  };
  const backInOnboarding = (from: OnboardingStage) => {
    const previous = previousOnboardingStage(from, onboardingFlow);
    return previous ? () => setOnboardingStage(previous) : undefined;
  };
  const stepProgress = (stage: OnboardingStage) => onboardingProgress(stage, onboardingFlow);
  useEffect(() => {
    if (isDesktopRuntime() && eigenweltEntitlementsQuery.data?.connected && !recorderOff) {
      void chooseCloudDictation().catch(() => undefined);
    }
  }, [eigenweltEntitlementsQuery.data?.connected, recorderOff]);
  const { store: sessionProviderAuthStore, snapshot: sessionProviderAuthSnapshot } =
    useSessionProviderAuth({
      opencodeClient,
      providers,
      providerDefaults,
      providerConnectedIds,
      disabledProviderIds,
      selectedWorkspace,
      selectedWorkspaceEndpoint,
      selectedWorkspaceRoot,
      selectedWorkspaceId,
      setProviders,
      setProviderDefaults,
      setProviderConnectedIds,
      setDisabledProviderIds,
    });
  useEffect(() => {
    if (modelPicker.open || modelPicker.compactOpen) void sessionProviderAuthStore.refreshCustomProviderModels().catch(() => undefined);
  }, [modelPicker.open, modelPicker.compactOpen, sessionProviderAuthStore]);

  // "Start €1 trial" CTA (connect-AI bar): the choice is
  // already made, so go straight to the Eigenwelt sign-in in the browser (the
  // platform funnel continues to the trial) instead of the provider picker.
  const startEigenweltTrial = useCallback(async () => {
    try {
      const { authorizeUrl, sessionId } = await sessionProviderAuthStore.startEigenweltSignIn();
      await openDesktopUrl(authorizeUrl);
      await sessionProviderAuthStore.completeEigenweltSignIn(sessionId);
    } catch {
      // Canceled or failed — the connect-AI bar keeps offering the path.
    }
  }, [sessionProviderAuthStore]);
  // "Log in" from the connect-AI bar: the same browser flow, but the platform
  // lands on sign-in instead of sign-up (an existing account, e.g. after a
  // sign-out or a revoked key).
  const startEigenweltLogin = useCallback(async () => {
    try {
      const { authorizeUrl, sessionId } = await sessionProviderAuthStore.startEigenweltSignIn({ intent: "sign-in" });
      await openDesktopUrl(authorizeUrl);
      await sessionProviderAuthStore.completeEigenweltSignIn(sessionId);
    } catch {
      // Canceled or failed — the connect-AI bar keeps offering the path.
    }
  }, [sessionProviderAuthStore]);
  // On subscription activation (from the premium upsell challenge): re-pull the
  // paid Eigenwelt manifest and dispose+reload the engine/provider list so the
  // newly-entitled EU/ZDR models appear in the picker, not just the audio gate.
  const handleEigenweltPremiumActivated = useCallback(async () => {
    if (client && selectedWorkspaceId) {
      await client.eigenweltRefreshModels(selectedWorkspaceId).catch(() => undefined);
      invalidateEigenweltEntitlements();
    }
    await sessionProviderAuthStore.refreshProviders({ dispose: true }).catch(() => undefined);
  }, [client, selectedWorkspaceId, sessionProviderAuthStore]);
  // Keep the Eigenwelt model catalog fresh without a manual Settings refresh:
  // once per workspace, re-pull the gateway manifest. The pull is cheap (no
  // inference); the engine reload that makes new models appear in the picker
  // runs ONLY when the model set actually changed AND no task is mid-run (a
  // dispose would interrupt it — it re-syncs on the next mount instead). The
  // auto-select effect above then moves a stale selection onto the new model.
  const eigenweltManifestSyncedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!client || !selectedWorkspaceId) return;
    if (!providerConnectedIds.includes("eigenwelt")) return;
    if (eigenweltManifestSyncedFor.current === selectedWorkspaceId) return;
    if (activeReloadBlockingSessions.length > 0) return; // don't disrupt a running task
    eigenweltManifestSyncedFor.current = selectedWorkspaceId;
    void (async () => {
      try {
        const result = await client.eigenweltRefreshModels(selectedWorkspaceId);
        if (result?.changed) {
          invalidateEigenweltEntitlements();
          await sessionProviderAuthStore.refreshProviders({ dispose: true }).catch(() => undefined);
        }
      } catch {
        // Best effort — a manual Settings refresh still works, and the next
        // mount retries.
        eigenweltManifestSyncedFor.current = null;
      }
    })();
  }, [
    client,
    selectedWorkspaceId,
    providerConnectedIds,
    activeReloadBlockingSessions.length,
    sessionProviderAuthStore,
  ]);
  // Live model list: the engine is reloaded when its Eigenwelt models differ
  // from the ones the server's config serves (see useServedModelsReload).
  const eigenweltModelsIncluded = hasEigenweltFeature(
    eigenweltEntitlementsQuery.data?.entitlements,
    "premium_models",
  );
  const engineEigenweltModelIds = useMemo(() => {
    const list = providerListQuery.data;
    if (!list) return null;
    const eigenwelt = getConnectedProviderItems(list).find((provider) => provider.id === "eigenwelt");
    return Object.keys(eigenwelt?.models ?? {});
  }, [providerListQuery.data]);
  const reloadForServedModels = useCallback(() => {
    void sessionProviderAuthStore.refreshProviders({ dispose: true }).catch(() => undefined);
  }, [sessionProviderAuthStore]);
  useServedModelsReload({
    servedModelIds: eigenweltEntitlementsQuery.data?.servedModelIds,
    servedModelIdsPolledAt: eigenweltEntitlementsQuery.dataUpdatedAt,
    engineModelIds: engineEigenweltModelIds,
    modelsIncluded: eigenweltModelsIncluded,
    blocked: activeReloadBlockingSessions.length > 0,
    reloading: engineReloadInFlight,
    reload: reloadForServedModels,
  });

  // The plan screen. LegalWork has no free model tier: with neither an own
  // provider nor an Eigenwelt plan that includes the models, the screen lies
  // over the app until one of them works (see aiAccessState for its variants).
  // Model access precedes connection setup.
  const eigenweltView = eigenweltEntitlementsQuery.data;
  // The last signed-in account, remembered so a returning user is asked to
  // sign in instead of being shown the plans.
  const [rememberedEigenweltAccount, setRememberedEigenweltAccount] =
    useState<RememberedEigenweltAccount | null>(() => readRememberedEigenweltAccount());
  useEffect(() => {
    if (!eigenweltView?.connected) return;
    rememberEigenweltAccount({
      email: eigenweltView.account?.userEmail ?? null,
      firmName: eigenweltView.account?.orgName ?? null,
    });
    const stored = readRememberedEigenweltAccount();
    setRememberedEigenweltAccount((previous) =>
      previous && stored && previous.email === stored.email && previous.firmName === stored.firmName
        ? previous
        : stored,
    );
  }, [eigenweltView]);
  const accessProviders = useMemo(() => {
    const list = providerListQuery.data;
    return list ? getConnectedProviderItems(filterProviderList(list, disabledProviderIds)) : null;
  }, [disabledProviderIds, providerListQuery.data]);
  const aiAccess = aiAccessState({
    connectedProviders: accessProviders,
    eigenwelt: eigenweltView,
    signedInBefore: rememberedEigenweltAccount !== null,
  });
  const aiPlansVariant = isAiPlansVariant(aiAccess) ? aiAccess : null;
  // Not in the Office task pane: it shares this computer's connection, and
  // its composer notice keeps the ways out in the space it has.
  const aiPlansGateEnabled = !isOfficeAddinRuntime();
  // Organizing local project files, notes and tasks does not need an AI model, nor do apps.
  // Expiry stays in the conversation with role-aware inline renewal actions.
  const aiPlansGateVisible =
    aiPlansGateEnabled && onboardingStage === "done" && aiPlansVariant !== null && aiPlansVariant !== "ended" &&
    !location.pathname.startsWith("/time") && !location.pathname.startsWith("/back-office") && mainPage !== "apps" &&
    location.pathname !== "/scheduled" && location.pathname !== "/projects" && location.pathname !== "/files" && !location.pathname.endsWith("/project") && !location.pathname.endsWith("/tasks") && !location.pathname.endsWith("/calendar") && !createWorkspaceOpen;
  const assistantPlansOpen = assistantUpgrade === "plans" && !assistantIncluded;
  const aiPlansScreenVisible = onboardingStage === "ai" || aiPlansGateVisible || assistantPlansOpen;
  const aiPlansAccount = eigenweltView?.connected
    ? {
        email: eigenweltView.account?.userEmail ?? null,
        firmName: eigenweltView.account?.orgName ?? null,
      }
    : rememberedEigenweltAccount;
  // Plan screen analytics, in memory like every other app event: one visit is
  // one stretch the screen is up. ai_plans_viewed { mode, variant, trigger }
  // says why it shows: "onboarding", "app_start" (no model when the app
  // opened) or "lost_access" (a model worked earlier in this run, then a
  // sign-out, an ended subscription or a removed provider took it away).
  // ai_plans_completed { mode, variant, method } says how it closed with a
  // usable model: "eigenwelt", "own_model" or "existing" (it came from
  // elsewhere, e.g. Settings).
  const aiPlansPathRef = useRef<"eigenwelt" | "own_model" | null>(null);
  const aiPlansVisitRef = useRef<{ mode: "onboarding" | "gate"; variant: string } | null>(null);
  const aiHadModelThisRunRef = useRef(false);
  useEffect(() => {
    const visit = aiPlansVisitRef.current;
    if (!aiPlansScreenVisible) {
      if (visit && aiAccess === "ready") {
        captureAnalyticsEvent("ai_plans_completed", {
          mode: visit.mode,
          variant: visit.variant,
          method: aiPlansPathRef.current ?? "existing",
        });
      }
      aiPlansVisitRef.current = null;
      aiPlansPathRef.current = null;
      if (aiAccess === "ready") aiHadModelThisRunRef.current = true;
      return;
    }
    // Wait until the account is known, so a late answer is not a second view.
    if (!aiPlansVariant) return;
    const mode = onboardingStage === "ai" ? "onboarding" : "gate";
    if (visit && visit.mode === mode && visit.variant === aiPlansVariant) return;
    if (!visit && mode === "onboarding") captureAnalyticsEvent("onboarding_ai_viewed");
    const trigger =
      mode === "onboarding" ? "onboarding" : aiHadModelThisRunRef.current ? "lost_access" : "app_start";
    aiPlansVisitRef.current = { mode, variant: aiPlansVariant };
    captureAnalyticsEvent("ai_plans_viewed", { mode, variant: aiPlansVariant, trigger });
  }, [aiAccess, aiPlansScreenVisible, aiPlansVariant, onboardingStage]);
  useEffect(() => {
    if (onboardingStage !== "ai" || aiAccess !== "ready") return;
    const policyClient = selectedWorkspaceEndpoint?.client ?? client;
    if (!policyClient) return;
    let cancelled = false;
    const path = aiPlansPathRef.current;
    onboardingAiMethod.current = path === "eigenwelt" ? "connected" : (path ?? "existing");
    // Refresh the firm's restrictions before showing available services.
    void (async () => {
      const view = await policyClient.orgPolicy().catch(() => null);
      if (cancelled) return;
      if (view) useOrgPolicyStore.setState({ view });
      captureAnalyticsEvent("onboarding_ai_completed", { method: path ?? "existing" });
      setOnboardingStage("mail");
    })();
    return () => { cancelled = true; };
  }, [aiAccess, client, onboardingStage, selectedWorkspaceEndpoint?.client, setOnboardingStage]);
  // "Check for updates" on the plan screen: the Updates settings in a dialog
  // above it, so an app that cannot get past the screen can still update. It
  // starts a check the way the app menu's "Check for Updates…" does.
  const [plansUpdatesOpen, setPlansUpdatesOpen] = useState(false);
  const openPlansUpdates = useCallback(() => {
    useUpdateCheckRequestStore.getState().requestUpdateCheck();
    setPlansUpdatesOpen(true);
  }, []);
  // "I bring my own model" opens the provider connection without the
  // Eigenwelt entry (that choice has its own cards). Closing the dialog
  // without connecting leaves the plan screen where it was.
  // ai_plans_own_model_closed { connected } tells the two apart.
  const [providerModalFromPlans, setProviderModalFromPlans] = useState(false);
  const providerModalOpen = sessionProviderAuthSnapshot.providerAuthModalOpen;
  const providerModalWasOpen = useRef(false);
  const providersAtOwnModelOpenRef = useRef<{
    ids: string[];
    mode: "onboarding" | "gate";
    variant: string;
  } | null>(null);
  useEffect(() => {
    if (providerModalOpen) {
      providerModalWasOpen.current = true;
      return;
    }
    if (!providerModalWasOpen.current) return;
    providerModalWasOpen.current = false;
    const opened = providersAtOwnModelOpenRef.current;
    providersAtOwnModelOpenRef.current = null;
    if (opened) {
      captureAnalyticsEvent("ai_plans_own_model_closed", {
        connected: providerConnectedIds.some((id) => !opened.ids.includes(id)),
        mode: opened.mode,
        variant: opened.variant,
      });
    }
    setProviderModalFromPlans(false);
  }, [providerConnectedIds, providerModalOpen]);
  const openProvidersFromPlans = useCallback((preferredProviderId?: string, startOAuth = false) => {
    aiPlansPathRef.current = "own_model";
    providersAtOwnModelOpenRef.current = {
      ids: providerConnectedIds,
      mode: onboardingStage === "ai" ? "onboarding" : "gate",
      variant: aiPlansVariant ?? "new",
    };
    setProviderModalFromPlans(true);
    void sessionProviderAuthStore.openProviderAuthModal({ returnFocusTarget: "none", preferredProviderId, startOAuth }).catch(() => {
      providersAtOwnModelOpenRef.current = null;
      setProviderModalFromPlans(false);
      toast.error(t("providers.load_failed"));
    });
  }, [aiPlansVariant, onboardingStage, providerConnectedIds, sessionProviderAuthStore]);
  // "no-models": the plan screen polls this after opening the billing page.
  // Once the plan includes the models, bring the Eigenwelt provider online.
  const checkEigenweltPlanModels = useCallback(async () => {
    if (!client || !selectedWorkspaceId) return false;
    const fresh = await client.eigenweltEntitlements(selectedWorkspaceId, { refresh: true });
    if (!hasEigenweltFeature(fresh.entitlements, "premium_models")) return false;
    aiPlansPathRef.current = "eigenwelt";
    invalidateEigenweltEntitlements();
    await handleEigenweltPremiumActivated();
    return true;
  }, [client, handleEigenweltPremiumActivated, selectedWorkspaceId]);
  // "Use another account": sign out (the server revokes the sign-in and drops
  // the Eigenwelt provider) and forget the account, so the screen offers the
  // plans and a fresh sign-in.
  const switchEigenweltAccount = useCallback(async () => {
    forgetEigenweltAccount();
    setRememberedEigenweltAccount(null);
    if (client && selectedWorkspaceId) {
      await client.eigenweltSaveConnection(selectedWorkspaceId, { disconnect: true }).catch(() => undefined);
    }
    invalidateEigenweltEntitlements();
    await sessionProviderAuthStore.refreshProviders({ dispose: true }).catch(() => undefined);
  }, [client, selectedWorkspaceId, sessionProviderAuthStore]);
  // Resume the generation-completion watcher after a reload: a persisted
  // "running" run keeps its Workflows spinner honest only while someone polls.
  useEffect(() => {
    if (baseUrl && token) ensureTemplateWorkflowWatcher(baseUrl, token);
  }, [baseUrl, token]);

  // The generation run's hidden workspace is registered server-side without
  // going through the manual create flow, so route state doesn't know it yet —
  // and navigating to /workspace/<id>/... from the Workflows banner would show
  // "Workspace was not found". Pull it in once per run (guarded so a stale run
  // pointing at a forgotten workspace can't refresh-loop).
  const templateWorkflowRun = useTemplateWorkflowRun();
  const templateRunRefreshAttemptedRef = useRef<string | null>(null);
  useEffect(() => {
    const workspaceId = templateWorkflowRun?.workspaceId;
    if (!workspaceId) return;
    if (workspaces.some((workspace) => workspace.id === workspaceId)) return;
    if (templateRunRefreshAttemptedRef.current === workspaceId) return;
    templateRunRefreshAttemptedRef.current = workspaceId;
    void refreshRouteState();
  }, [refreshRouteState, templateWorkflowRun?.workspaceId, workspaces]);

  const {
    activePermission,
    permissionReplyBusy,
    respondPermission,
    activeQuestion,
    questionReplyBusy,
    respondQuestion,
    todos,
  } = useSessionInteractions({
    client: opencodeClient,
    serverClient: selectedWorkspaceEndpoint?.client,
    workspaceId: selectedWorkspaceEndpoint?.workspaceId ?? "",
    sessionId: selectedSessionId,
    workspaceRoot: selectedWorkspaceRoot,
  });

  useEffect(() => {
    if (!opencodeClient) {
      setProviders([]);
      setProviderDefaults({});
      setProviderConnectedIds([]);
      return;
    }

    let cancelled = false;

    const applyProviderState = (value: ProviderListResponse) => {
      if (cancelled) return;
      const all = (value.all ?? []) as ProviderListItem[];
      const connected = value.connected ?? [];
      setProviders(all);
      setProviderConnectedIds(connected);
      // New-provider detection is handled globally by the provider auth
      // store's applyProviderListState, which fires dispatchNewProviders.
    };

    void (async () => {
      const disabledProviders=disabledProviderIds;

      try {
        applyProviderState(
          filterProviderList(
            await ensureProviderListQuery(getReactQueryClient(), {
              client: opencodeClient,
              baseUrl: opencodeBaseUrl,
              directory: selectedWorkspaceRoot || undefined,
            }),
            disabledProviders,
          ),
        );
      } catch {
        if (cancelled) return;
        setProviders([]);
        setProviderDefaults({});
        setProviderConnectedIds([]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [opencodeBaseUrl, opencodeClient, selectedWorkspaceRoot]);

  const modelLabel = local.prefs.defaultModel
    ? providerCatalog[local.prefs.defaultModel.providerID]?.[local.prefs.defaultModel.modelID]?.name
      ?? resolveModelDisplayName(local.prefs.defaultModel.modelID)
    : t("session.default_model");

  const listSlashCommands = useCallback(async (): Promise<SlashCommandOption[]> => {
    // engineReloadVersion is included so the callback identity changes after
    // an engine reload, which invalidates the composer's command list cache
    // and causes it to re-fetch (picking up newly created skills).
    void engineReloadVersion;
    if (!opencodeClient) return [];
    return listCommands(opencodeClient, selectedWorkspaceRoot || undefined);
  }, [engineReloadVersion, opencodeClient, selectedWorkspaceRoot]);

  // Shared by the composer (plug menu, @ mentions) and the command palette.
  // Hidden and subagent-only entries are excluded — those are task-tool
  // delegation targets, not agents the user can run a session as.
  const listAgents = useCallback(async () => {
    // Include engineReloadVersion so the composer refetches after newly added
    // agent files become available, even when the inline picker is hidden.
    void engineReloadVersion;
    if (!opencodeClient) return [];
    await ensureNativeCatalogReady(opencodeClient,selectedWorkspaceRoot ?? undefined);
    const list = (await opencodeClient.agent.list({location:selectedWorkspaceRoot ? {directory:selectedWorkspaceRoot}:undefined})).data;
    return list.filter((agent) => !agent.hidden && agent.mode !== "subagent");
  }, [engineReloadVersion, opencodeClient,selectedWorkspaceRoot]);

  const handleOpenSettings = useCallback((route = "/settings/general", workspaceId = sidebarActiveWorkspaceId) => {
    // Settings uses a standard project connection, independent of the private chat workspace.
    const settingsWorkspaceId = workspaces.some(workspace => workspace.id === workspaceId && isTimekeepingProject(workspace))
      ? sidebarWorkspaces.find(workspace => workspace.id === selectedWorkspaceId)?.id ?? sidebarWorkspaces[0]?.id ?? ""
      : workspaceId;
    const sessionId = settingsWorkspaceId === sidebarActiveWorkspaceId ? selectedSessionId : null;
    const tab = route.replace(/^\/settings\/?/, "").replace(/^\/+|\/+$/g, "") || "general";
    const target = settingsWorkspaceId ? workspaceSettingsRoute(settingsWorkspaceId, tab) : route;
    writeActiveWorkspaceId(settingsWorkspaceId || null);
    navigate(target, { state: { workspaceId: settingsWorkspaceId, sessionId } });
  }, [navigate, selectedSessionId, selectedWorkspaceId, sidebarActiveWorkspaceId, sidebarWorkspaces, workspaces]);

  const surfaceProps = useMemo(() => {
    if (!client || !selectedWorkspaceId || !opencodeBaseUrl || !token || !opencodeClient) {
      return null;
    }

    // Transient-safety: when the user switches workspaces the URL-driven
    // selectedSessionId may still point at a session from the old workspace
    // for one render tick. Only block rendering when we KNOW the session
    // belongs to a different workspace (i.e., it exists in another
    // workspace's list). A brand-new session that hasn't been refreshed
    // into any list yet must still render so "New Chat" feels instant.
    let sessionOwnedByOtherWorkspace = false;
    for (const [workspaceId, sessions] of Object.entries(sessionsByWorkspaceId)) {
      if (workspaceId === selectedWorkspaceId) continue;
      if ((sessions ?? []).some((session) => session?.id === selectedSessionId)) {
        sessionOwnedByOtherWorkspace = true;
        break;
      }
    }
    if (sessionOwnedByOtherWorkspace) {
      return null;
    }

    // Note: do NOT include `client`, `workspaceId`, `sessionId`,
    // `opencodeBaseUrl`, or `legalworkToken` here. SessionPage forwards those
    // explicitly to SessionSurface from the per-workspace endpoint resolved
    // by `resolveWorkspaceEndpoint`. If we leak them in here, the spread of
    // `surfaceProps` in SessionPage overrides those correct values with the
    // local server's, and remote workspaces silently end up calling the
    // local server with the local `rem_*` id.
    return {
      assistantDate: assistantActive ? assistant.data?.day.date : undefined,
      assistantOnboarding: assistantActive && assistantOnboarding.data ? {
        state: assistantOnboarding.data,
        onIcon: (icon: AssistantAvatarIcon) => answerAssistantOnboarding({ icon }),
      } : undefined,
      workspaceRoot: selectedWorkspaceRoot,
      developerMode: false,
      modelLabel,
      onModelClick: () => {
        modelPicker.setQuery("");
        modelPicker.setOpen(true);
      },
      modelPickerOpen: modelPicker.compactOpen,
      modelUnavailable: selectedModelUnavailable,
      modelSelectorLocked: soloEigenweltModel,
      // The plan screen covers "no usable model" here; the composer notice
      // only handles what it does not.
      aiPlansGate: aiPlansGateEnabled,
      selectedModel: local.prefs.defaultModel ?? { providerID: "", modelID: "" },
      // The connect-AI notice above the composer (no model selected, or signed
      // out with nothing else connected). Trial and login go straight to the
      // Eigenwelt sign-in in the browser; only the BYO path opens the picker.
      onConnectAi: (action: ConnectAiAction) => {
        if (action === "trial") {
          void startEigenweltTrial();
          return;
        }
        if (action === "login") {
          void startEigenweltLogin();
          return;
        }
        void sessionProviderAuthStore.openProviderAuthModal({ returnFocusTarget: "composer" });
      },
      onChooseAiPlan: async (plan: "plus" | "pro" | "max") => {
        const started = await sessionProviderAuthStore.startEigenweltSignIn({ plan });
        await openDesktopUrl(started.authorizeUrl);
        const result = await sessionProviderAuthStore.completeEigenweltSignIn(started.sessionId);
        if (!result.connected) throw new Error(result.message ?? t("providers.connect_failed"));
        // The picker lists what the engine offers: wait for the account's models.
        await result.providersReady;
        modelPicker.setQuery("eigenwelt");
        modelPicker.setOpen(true);
      },
      onModelPickerOpenChange: modelPicker.setCompactOpen,
      onModelChange: (model: ModelRef) => {
        local.setPrefs((previous) => ({
          ...previous,
          defaultModel: model,
          modelAutoSelected: false,
          modelVariant: previous.defaultModel?.providerID === model.providerID && previous.defaultModel.modelID === model.modelID
            ? previous.modelVariant
            : null,
        }));
        modelPicker.setCompactOpen(false);
      },
      providerConnectedCount: usableProviderCount,
      onOpenSettingsSection: (section: ComposerSettingsSection) => {
        const path = composerSettingsPath(section);
        // Workflows and Integrations are pages of their own, not settings.
        if (section === "workflows" || path.startsWith("/apps")) navigate(path);
        else handleOpenSettings(path);
      },
      onSendDraft: async (draft: ComposerDraft, sessionId: string, options?: { waitForCompletion?: boolean; queue?: Omit<QueueInput, "execution">; modelSelection?: { model: ModelRef; variant: string | null } }) => {
        if (selectedWorkspace?.preset === "main-assistant" && !assistantIncluded) {
          setAssistantUpgrade("intro");
          throw new Error(t("assistant.upgrade_included"));
        }
        const sendModel = options?.modelSelection?.model ?? local.prefs.defaultModel;
        const sendVariant = options?.modelSelection ? options.modelSelection.variant : modelVariantValue;
        let targetSessionId = sessionId.trim() || selectedSessionId;
        const targetInfo = targetSessionId ? getReactQueryClient().getQueryData<InteractionSessions>(interactionSessionsKey(selectedWorkspaceId))?.[targetSessionId] : undefined;
        if (selectedWorkspace?.preset === "main-assistant" && isAssistantConversation(targetSessionId, assistant.data?.day.sessionId, targetInfo)) {
          if (assistantOnboarding.data?.needed && assistantOnboarding.data.step === "name") await client.viewAssistantGreeting();
          const current = await client.mainAssistantCurrent();
          targetSessionId = current.day.sessionId;
          getReactQueryClient().setQueryData(["main-assistant", client.baseUrl], current);
          if (targetSessionId !== selectedSessionId) {
            if (options?.queue) moveAssistantOutgoingMessage(options.queue.id, assistantOutgoingScope(client.baseUrl, current.workspace.id, targetSessionId));
            navigate(workspaceSessionRoute(current.workspace.id, targetSessionId), { replace: true });
          }
        }
        if (!targetSessionId) return;
        const text = (draft.resolvedText ?? draft.text).trim();
        if (!text && draft.attachments.length === 0) return;
        // Nothing selected at all (a fresh install that skipped the AI step,
        // or a selection cleared by the free-tier retirement): the composer is
        // locked behind the connect-AI bar, so this only backstops programmatic
        // sends. Without it the prompt reaches the engine with no model and
        // fails there with a generic error.
        if (!sendModel) throw new Error(t("session_route.no_model"));
        if (providerListQuery.data && sendModel && !isModelAvailableInConnectedProviders(providerListQuery.data, sendModel)) throw new Error(t("session_route.model_unavailable"));

        const fusionModels = getFusionSelectedModels(targetSessionId);
        captureAnalyticsEvent("task_message_sent", {
          session_id: targetSessionId,
          is_command: Boolean(draft.command),
          provider_id: sendModel?.providerID ?? null,
          model_id: sendModel?.modelID ?? null,
          surface: analyticsSurface(),
          fusion_enabled: isFusionEnabled(targetSessionId),
          fusion_model_count: fusionModels.length,
          fusion_models: fusionModels.map((m) => `${m.providerID}/${m.modelID}`),
        });
        markTaskRunStart(targetSessionId);

        const enqueue = async (execution: QueueInput["execution"]) => {
          if (!options?.queue || !selectedWorkspaceEndpoint) throw new Error(t("session.loading_detail"));
          await selectedWorkspaceEndpoint.client.updateSessionMessageQueue(selectedWorkspaceEndpoint.workspaceId, targetSessionId, { type: "enqueue", ...options.queue, execution });
        };
        if (draft.mode === "shell") {
          if (options?.queue) { await enqueue({ kind: "shell", command: text }); return; }
          await shellInSession(opencodeClient, targetSessionId, text);
          return;
        }

        if (draft.command) {
          if (options?.queue) { await enqueue({ kind: "command", command: draft.command.name, args: draft.command.arguments, model:nativeModel(sendModel,sendVariant ?? undefined), agent:selectedAgent ?? undefined }); return; }
          const result = await sendSessionCommand(opencodeClient,{
            sessionID: targetSessionId,
            command: draft.command.name,
            draft:await snapshotQueuedDraft(draft,useComposerStateStore.getState().sessions[targetSessionId]),
            arguments: draft.command.arguments,
            model: sendModel
              ? `${sendModel.providerID}/${sendModel.modelID}`
              : undefined,
            agent: selectedAgent ?? undefined,
            variant: sendVariant ?? undefined,
          });
          return;
        }

        const pluginContext = await loadPluginSelectionContext({
          parts: draft.parts,
          client,
          workspaceId: selectedWorkspaceId,
          readStatuses: async () => await readMcpStatuses(opencodeClient,selectedWorkspaceRoot || undefined),
        });
        const parts = await draftToParts(draft, selectedWorkspaceRoot,opencodeClient, selectedWorkspace?.contentPath ?? undefined);
        const envSystemContext = await buildLegalworkEnvSystemContext(client, {
          cacheKey: targetSessionId,
          runtimeKey: environmentRuntimeKey,
        });
        const dashboardContext = visibleDashboardContext({ serverUrl: client.baseUrl, workspaceId: selectedWorkspaceId, sessionId: targetSessionId });
        const turnSystemContext = [envSystemContext, draft.modelContext, pluginContext, dashboardContext]
          .filter((context): context is string => Boolean(context?.trim()))
          .join("\n\n");
        if (turnSystemContext) parts.push(systemReminderPart(turnSystemContext));

        if (options?.queue) {
          if (!isOfficeAddinRuntime() && isFusionEnabled(targetSessionId) && fusionModels.length) {
            const trace = await buildFusionTraceSystemPrompt({ client: opencodeClient, directory: selectedWorkspaceRoot || undefined, sessionId: targetSessionId });
            parts.push(systemReminderPart([trace, buildFusionDelegationSystemPrompt({ candidateModels: fusionModels })].filter(Boolean).join("\n\n")));
          }
          await enqueue(queuedNativePrompt({sessionID:targetSessionId,parts,draft:options.queue.draft,model:sendModel,agent:selectedAgent ?? undefined,variant:sendVariant ?? undefined}));
          return;
        }
        if (!isOfficeAddinRuntime() && isFusionEnabled(targetSessionId)) {
          const candidateModels = getFusionSelectedModels(targetSessionId);
          if (candidateModels.length === 0) {
            // No candidates picked for this chat: warn and fall through to a
            // normal single-model send.
            toast.error(t("fusion.not_configured"));
          } else {
            // Deliberately not awaited: the composer should clear as soon as
            // the message is handed off, not when the whole fusion turn
            // (task calls + synthesis) finishes. Progress streams
            // through the fusion store; failures surface as a session error.
            const run = runFusionSend({
              client: opencodeClient,
              directory: selectedWorkspaceRoot || undefined,
              mainSessionId: targetSessionId,
              parts,
              userText: text,
              candidateModels,
              mainModel: sendModel ?? undefined,
              agent: selectedAgent ?? undefined,
              variant: sendVariant ?? undefined,
            }).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              toast.error(t("fusion.turn_failed"), { description: message });
              useSessionActivityStore.getState().setError(selectedWorkspaceId, targetSessionId, message);
              if (options?.waitForCompletion) throw error;
            });
            if (options?.waitForCompletion) await run;
            return;
          }
        }

        const request = buildSessionPromptRequest({
          draft:await snapshotQueuedDraft(draft,useComposerStateStore.getState().sessions[targetSessionId]),
          sessionID: targetSessionId,
          parts,
          model: sendModel ?? undefined,
          agent: selectedAgent ?? undefined,
          ...(sendVariant ? { variant: sendVariant } : {}),
        });
        await sendSessionPrompt(opencodeClient,request,{waitForCompletion:options?.waitForCompletion});
      },
      onDraftChange: () => {
        // Draft persistence will be wired once the full React shell owns session state.
      },
      attachmentsEnabled: true,
      attachmentsDisabledReason: null,
      modelVariantLabel,
      modelVariant: modelVariantValue,
      modelBehaviorOptions,
      onModelVariantChange: (value: string | null) => {
        local.setPrefs((previous) => ({ ...previous, modelVariant: value }));
      },
      agentLabel: selectedAgent ? selectedAgent.charAt(0).toUpperCase() + selectedAgent.slice(1) : t("session.default_agent"),
      selectedAgent,
      listAgents,
      onSelectAgent: (agent: string | null) => setSelectedAgent(agent),
      listCommands: listSlashCommands,
      recentFiles: [],
      searchFiles: (query: string) => client.searchWorkspaceFilenames(selectedWorkspaceId, query),
      isRemoteWorkspace: false,
      isSandboxWorkspace: false,
      onRevertToMessage: async (messageId: string, sessionId: string) => {
        const targetSessionId = sessionId.trim() || selectedSessionId;
        if (!targetSessionId) return false;
        try {
          // Abort any running generation first; OpenCode rejects revert on busy sessions.
          await abortSessionSafe(opencodeClient, targetSessionId, selectedWorkspaceRoot || undefined);
          const reverted = await revertSession(opencodeClient, targetSessionId, messageId);
          // Stamp the revert cursor into the local caches so the transcript
          // rewinds immediately instead of waiting for a full reload.
          applySessionRevert(selectedWorkspaceId, reverted);
          return true;
        } catch (error) {
          console.warn("[revert] failed", error);
          toast.error(t("session.revert_failed"));
          return false;
        }
      },
      onForkAtMessage: (messageId: string | null, sessionId: string) => {
        void (async () => {
          const targetSessionId = sessionId.trim() || selectedSessionId;
          if (!targetSessionId) return;
          try {
            const forked = await forkSession(opencodeClient, targetSessionId, messageId ?? undefined);
            writeLastSessionFor(selectedWorkspaceId, forked.id);
            rememberPendingCreatedSession(selectedWorkspaceId, forked.id);
            setSessionsByWorkspaceId((current) => ({
              ...current,
              [selectedWorkspaceId]: [forked, ...(current[selectedWorkspaceId] ?? [])],
            }));
            navigateToWorkspaceSession(selectedWorkspaceId, forked.id);
            void refreshRouteState();
          } catch (error) {
            console.warn("[fork] failed", error);
            toast.error(t("session.branch_failed"));
          }
        })();
      },
      onChangeModel: (model: { providerID: string; modelID: string }) => {
        local.setPrefs((previous) => ({
          ...previous,
          defaultModel: model,
          modelAutoSelected: false,
          modelVariant: previous.defaultModel?.providerID === model.providerID && previous.defaultModel.modelID === model.modelID
            ? previous.modelVariant
            : null,
        }));
      },
      environmentRuntimeKey,
      onApplyEnvironmentChanges: isDesktopRuntime()
        ? handleApplyEnvironmentChanges
        : undefined,
    };
  }, [
    assistantIncluded, assistantActive, assistant.data?.day.date, assistant.data?.day.sessionId, assistantOnboarding.data, answerAssistantOnboarding,
    client,
    modelPicker.compactOpen,
    handleOpenSettings,
    usableProviderCount,
    sessionProviderAuthStore,
    startEigenweltTrial,
    aiPlansGateEnabled,
    handleApplyEnvironmentChanges,
    environmentRuntimeKey,
    local,
    listAgents,
    listSlashCommands,
    modelBehaviorOptions,
    modelLabel,
    modelVariantLabel,
    modelVariantValue,
    navigate,
    opencodeBaseUrl,
    opencodeClient,
    selectedAgent,
    selectedSessionId,
    selectedModelUnavailable,
    providerListQuery.data,
    soloEigenweltModel,
    selectedWorkspace,
    selectedWorkspaceId,
    selectedWorkspaceRoot,
    sessionsByWorkspaceId,
    token,
  ]);

  const handleOpenCreateWorkspace = useCallback(() => {
    setSelectCreatedProjectForHome(false);
    setCreateWorkspaceOpen(true);
  }, []);

  const handleOpenRenameWorkspace = useCallback((workspaceId: string) => {
    const workspace = workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    setRenameWorkspaceId(workspaceId);
    setRenameWorkspaceTitle(
      workspace.displayName?.trim() ||
        workspace.name?.trim() ||
        workspace.path?.trim() ||
        "",
    );
  }, [workspaces]);

  const handleRenameWorkspace = useCallback(async (workspaceId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return false;
    try {
      if (!client) {
        toast.error(t("session_route.rename_server_unavailable"));
        return false;
      }
      await client.updateWorkspaceDisplayName(workspaceId, trimmed);
      setWorkspaces((current) => current.map((workspace) => workspace.id === workspaceId
        ? { ...workspace, displayName: trimmed, displayNameResolved: trimmed, name: trimmed }
        : workspace));
      await refreshRouteState();
      return true;
    } catch (error) {
      toast.error(t("session_route.rename_failed"), {
        description: describeRouteError(error),
      });
      return false;
    }
  }, [client, refreshRouteState, setWorkspaces]);

  const handleSaveRenameWorkspace = useCallback(async () => {
    if (!renameWorkspaceId || !renameWorkspaceTitle.trim()) return;
    setRenameWorkspaceBusy(true);
    try {
      if (await handleRenameWorkspace(renameWorkspaceId, renameWorkspaceTitle)) {
        setRenameWorkspaceId(null);
        setRenameWorkspaceTitle("");
      }
    } finally {
      setRenameWorkspaceBusy(false);
    }
  }, [handleRenameWorkspace, renameWorkspaceId, renameWorkspaceTitle]);

  const handleRevealWorkspace = useCallback(async (workspaceId: string) => {
    const workspace = workspaces.find((item) => item.id === workspaceId);
    const path = workspace?.path?.trim();
    if (!path || !isDesktopRuntime()) return;
    try {
      await revealDesktopItemInDir(path);
    } catch {
      // ignore
    }
  }, [workspaces]);

  // Gone from the server (removed from the sidebar, or taken off this
  // computer by project sync): the desktop's own list and this window forget
  // it too, so the next refresh can't resurrect the row from whichever list
  // wins the merge.
  const forgetWorkspaceHere = useCallback(
    async (workspaceId: string) => {
      if (selectedWorkspaceId === workspaceId) {
        setLegacySelectedWorkspaceId("");
        writeActiveWorkspaceId(null);
        navigate("/home");
      }
      forgetWorkspaceMemory(workspaceId);
      sessionManagementStore.getState().forgetWorkspace(workspaceId);
      if (isDesktopRuntime()) {
        await workspaceForget(workspaceId);
      }
    },
    [navigate, selectedWorkspaceId],
  );

  const handleForgetWorkspace = useCallback(
    async (workspaceId: string) => {
      if (typeof window !== "undefined") {
        const message =
          t("workspace_list.remove_confirm") ||
          "Remove this project from the sidebar?";
        if (!window.confirm(message)) return;
      }
      try {
        if (!client) throw new Error(t("session_route.create_server_unavailable"));
        await removeProjectFromSidebar(client, workspaceId, () => {
          workspacesRef.current = workspacesRef.current.filter(workspace => workspace.id !== workspaceId);
          setWorkspaces(workspacesRef.current);
        }, () => forgetWorkspaceHere(workspaceId), refreshRouteState);
      } catch (error) {
        toast.error(t("workspace.remove_failed"), { description: describeRouteError(error) });
      }
    },
    [client, workspacesRef, setWorkspaces, forgetWorkspaceHere, refreshRouteState],
  );


  const [firstProjectChat, setFirstProjectChat] = useState<FirstProjectChat | null>(null);
  const handleCreateChatInWorkspace = useCallback(async (workspaceId: string, options?: {
    initialPrompt?: string; shareRecordingId?: string; paneId?: string; support?: boolean;
    onCreated?: (sessionId: string) => void;
    onboarding?: { workspace: WorkspaceInfo; project: FirstProjectSuggestion };
  }) => {
    const embedded = Boolean(timeSection && timeChatWorkspace?.id === workspaceId);
    // The creation response is available before React has rendered the new workspace list.
    const workspace = options?.onboarding?.workspace ?? (embedded ? timeChatWorkspace : workspaces.find((item) => item.id === workspaceId));
    if (workspace?.preset === "main-assistant" || workspaceId === assistant.data?.workspace.id) {
      setNewChatOpen(true);
      return;
    }
    if (
      !workspace ||
      (!options?.onboarding && (loading || retryingWorkspaceIds.includes(workspaceId)))
    ) {
      return;
    }
    const endpoint = resolveWorkspaceEndpoint(workspace, { baseUrl, token, hostToken });
    if (!endpoint || !endpoint.token) {
      return;
    }
    const workspaceClient = createClient(
      endpoint.opencodeBaseUrl,
      workspace.path?.trim() || undefined,
      { token: endpoint.token, hostToken: endpoint.hostToken, mode: "legalwork" },
    );
    try {
      setErrorsByWorkspaceId((current) => ({ ...current, [workspaceId]: null }));
      setRouteError(null);
      const session = unwrap(
        await createSessionView(workspaceClient, {
          directory: workspace.path?.trim() || undefined,
          ...(options?.support ? { metadata: { legalworkSupport: true } } : {}),
        }),
      );
      if (options?.initialPrompt) {
        saveSessionDraft(workspaceId,session.id,{text:options.initialPrompt,mode:"prompt"});
        useComposerStateStore.getState().setDraft(session.id,options.initialPrompt);
      }
      registerEmptySession(session.id);
      // The UI calls this "New Chat" now, but the analytics names stay as they
      // are: renaming the event or its source breaks funnel continuity against
      // every event already recorded.
      captureAnalyticsEvent("task_created", {
        source: "new_task",
        surface: analyticsSurface(),
      });
      if (!embedded) {
        setLegacySelectedWorkspaceId(workspaceId);
        writeActiveWorkspaceId(workspaceId || null);
      }
      writeLastSessionFor(workspaceId, session.id);
      rememberPendingCreatedSession(workspaceId, session.id);
      setSessionsByWorkspaceId((current) => {
        const next = {
          ...current,
          [workspaceId]: [session, ...(current[workspaceId] ?? [])],
        };
        sessionsByWorkspaceIdRef.current = next;
        return next;
      });
      const recorder = useRecorderStore.getState();
      if (options?.shareRecordingId && recorder.recording?.id === options.shareRecordingId) {
        const shared = await recorder.startLiveTranscriptShare(
          session.id,
          workspace.path?.trim() || "",
          workspace.path?.trim() || undefined,
          workspaceClient,
        );
        if (!shared) toast.error(useRecorderStore.getState().error || t("recorder.live_transcript_failed"));
      }
      options?.onCreated?.(session.id);
      if (options?.paneId) {
        usePanelTabStore.getState().openTab(workspacePanelKey(workspaceId), {
          id: `chat:${session.id}`, type: "chat", sessionId: session.id, label: getDisplaySessionTitle(session.title),
        }, options.paneId);
      }
      if (options?.onboarding) {
        setFirstProjectChat({ workspaceId, sessionId: session.id, project: options.onboarding.project });
        navigateToWorkspaceSession(workspaceId, session.id, { replace: true });
      } else if (!embedded) navigateToWorkspaceSession(workspaceId, session.id);
      focusPromptSoon();
      void refreshRouteState();
      return session.id;
    } catch (error) {
      const message = describeTaskCreateError(error);
      setRouteError(message);
      setErrorsByWorkspaceId((current) => ({ ...current, [workspaceId]: message }));
      toast.error(t("session_route.opencode_unavailable"), {
        description: message,
        action: {
          label: "Retry",
          onClick: () => void handleCreateChatInWorkspace(workspaceId, options),
        },
        duration: Infinity,
      });
      if (isTransientStartupError(message)) {
        setRetryingWorkspaceIds((current) => Array.from(new Set([...current, workspaceId])));
        if (startupRetryTimerRef.current === null) {
          startupRetryTimerRef.current = window.setTimeout(() => {
            startupRetryTimerRef.current = null;
            void refreshRouteState();
          }, 1_000);
        }
      }
    }
  }, [baseUrl, hostToken, loading, navigateToWorkspaceSession, refreshRouteState, rememberPendingCreatedSession, retryingWorkspaceIds, token, workspaces, timeChatWorkspace, timeSection, assistant.data?.workspace.id]);

  const supportChatRequest = useRef<string | null>(null);
  useEffect(() => {
    if (location.state?.askLegalWork !== true || !client || loading || supportChatRequest.current === location.key) return;
    const preferredProjectId = readLastProjectId() ?? readActiveWorkspaceId();
    const workspace = sidebarWorkspaces.find(item => item.id === preferredProjectId) ?? sidebarWorkspaces[0];
    if (workspace && retryingWorkspaceIds.includes(workspace.id)) return;
    supportChatRequest.current = location.key;
    navigate("/home", { replace: true, state: null });
    if (workspace) void handleCreateChatInWorkspace(workspace.id, { support: true });
    else setNewChatOpen(true);
  }, [client, handleCreateChatInWorkspace, loading, location.key, location.state, navigate, retryingWorkspaceIds, sidebarWorkspaces]);

  // Settings asks for the Assistant this way: opening it needs this route's
  // entitlement check and upgrade dialog. The Assistant replaces the request
  // entry, so Back returns to Settings.
  const assistantRequest = useRef<string | null>(null);
  useEffect(() => {
    if (location.state?.openAssistant !== true || assistantDisabled || loading || assistantRequest.current === location.key) return;
    assistantRequest.current = location.key;
    navigate(location.pathname, { replace: true, state: null });
    void openAssistant({ replace: true });
  }, [assistantDisabled, loading, location.key, location.pathname, location.state, navigate, openAssistant]);

  // Latest session-list state for prev/next session tab navigation. The
  // `options` field is updated by `onSessionTabsChange` from SessionPage so we
  // only cycle through tabs the user actually opened (not artifact sessions).
  // The remaining fields are refreshed during render.
  const sessionTabNavRef = useRef<{
    options: OpenSessionTab[];
    workspaceId: string;
    sessionId: string | null;
    navigate: (workspaceId: string, sessionId?: string | null) => void;
  }>({ options: [], workspaceId: "", sessionId: null, navigate: () => {} });

  const goToSessionTabByOffset = useCallback((offset: number) => {
    const { options, workspaceId, sessionId, navigate } = sessionTabNavRef.current;
    const scoped = options.filter((option) => option.workspaceId === workspaceId);
    if (scoped.length === 0) return;
    const currentIndex = sessionId
      ? scoped.findIndex((option) => option.sessionId === sessionId)
      : -1;
    const nextIndex = currentIndex === -1
      ? offset > 0 ? 0 : scoped.length - 1
      : (currentIndex + offset + scoped.length) % scoped.length;
    const target = scoped[nextIndex];
    if (!target || target.sessionId === sessionId) return;
    navigate(target.workspaceId, target.sessionId);
  }, []);

  const goToNextSessionTab = useCallback(() => goToSessionTabByOffset(1), [goToSessionTabByOffset]);
  const goToPrevSessionTab = useCallback(() => goToSessionTabByOffset(-1), [goToSessionTabByOffset]);

  const startChat = useStartChat();
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    terminalOpen,
    setTerminalOpen,
  } = useShellShortcuts({
    // As the sidebar's Chat button: the open project's Home tab, otherwise Home.
    onCreateChat: () => startChat(routeWorkspaceId || (selectedSessionId ? selectedWorkspaceId : null)),
    onNextSessionTab: goToNextSessionTab,
    onPrevSessionTab: goToPrevSessionTab,
  });
  useReactRenderWatchdog("SessionRoute", {
    selectedSessionId,
    selectedWorkspaceId,
    loading,
    workspaceCount: workspaces.length,
    sessionGroupCount: Object.keys(sessionsByWorkspaceId).length,
    commandPaletteOpen,
    modelPickerOpen: modelPicker.open,
  });

  const navigateToSessionForControl = useCallback((sessionId: string) => {
    const owner = Object.entries(sessionsByWorkspaceId).find(([, sessions]) =>
      (sessions ?? []).some((session) => session?.id === sessionId),
    )?.[0];
    navigateToWorkspaceSession(owner || selectedWorkspaceId, sessionId);
  }, [navigateToWorkspaceSession, selectedWorkspaceId, sessionsByWorkspaceId]);

  const navigateToSessionRootForControl = useCallback(() => {
    navigate("/home");
  }, [navigate]);

  const openModelPickerForControl = useCallback(() => {
    modelPicker.setOpen(true);
  }, []);

  useSessionControlActions({
    workspaces,
    sessionsByWorkspaceId,
    selectedWorkspaceId,
    selectedWorkspaceRoot,
    selectedSessionId,
    canCreateChat,
    legalworkClient: client,
    opencodeClient,
    navigateToSession: navigateToSessionForControl,
    navigateToSessionRoot: navigateToSessionRootForControl,
    createTaskInWorkspace: handleCreateChatInWorkspace,
    openModelPicker: openModelPickerForControl,
    refreshRouteState,
  });

  const commandPaletteControlAction = useMemo<LegalworkControlAction>(() => ({
    id: "command_palette.open",
    label: t("control.open_command_palette"),
    description: "Open the in-app command palette so the next choice is visible.",
    sideEffect: "none",
    execute: () => setCommandPaletteOpen(true),
  }), []);
  useControlAction(commandPaletteControlAction);

  const addProviderControlAction = useMemo<LegalworkControlAction>(() => ({
    id: "settings.provider.add",
    label: t("control.add_provider"),
    description: "Open the provider connection modal, optionally pre-filtered to a specific provider.",
    sideEffect: "mutation",
    requiresArgs: false,
    args: [
      { name: "providerId", type: "string" as const, required: false, description: "Provider id to pre-select, e.g. 'anthropic', 'openai', 'google'." },
    ],
    execute: async (rawArgs: unknown) => {
      const providerId = typeof rawArgs === "object" && rawArgs !== null
        ? (rawArgs as Record<string, unknown>).providerId
        : undefined;
      const preferred = typeof providerId === "string" ? providerId.trim() : undefined;
      await sessionProviderAuthStore.openProviderAuthModal(
        preferred ? { preferredProviderId: preferred } : undefined,
      );
      return { ok: true, opened: "provider_auth_modal", preferredProviderId: preferred ?? null };
    },
  }), [sessionProviderAuthStore]);
  useControlAction(addProviderControlAction);

  const paletteSessionOptions = useMemo<PaletteSessionOption[]>(() => {
    const out: PaletteSessionOption[] = [];
    for (const workspace of workspaces) {
      const workspaceTitle =
        workspace.displayName?.trim() ||
        workspace.name?.trim() ||
        workspace.path?.trim() ||
        t("session.workspace_fallback");
      const list = sessionsByWorkspaceId[workspace.id] ?? [];
      for (const session of list) {
        if (session.time?.archived) continue;
        const sessionId = (session as { id?: string }).id?.trim() ?? "";
        if (!sessionId) continue;
        const title = getDisplaySessionTitle(
          (session as { title?: string }).title ?? "",
        );
        const updatedAt =
          (session as { time?: { updated?: number; created?: number } }).time
            ?.updated ??
          (session as { time?: { updated?: number; created?: number } }).time
            ?.created ??
          0;
        out.push({
          workspaceId: workspace.id,
          sessionId,
          title,
          workspaceTitle,
          updatedAt,
          searchText: `${title} ${workspaceTitle}`.toLowerCase(),
          isActive: workspace.id === selectedWorkspaceId,
        });
      }
    }
    out.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    return out;
  }, [sessionsByWorkspaceId, selectedWorkspaceId, workspaces]);

  // Refresh the non-tab fields of the nav ref during render. The `options`
  // field is maintained by the `onSessionTabsChange` callback from SessionPage.
  sessionTabNavRef.current = {
    options: sessionTabNavRef.current.options,
    workspaceId: selectedWorkspaceId,
    sessionId: selectedSessionId,
    navigate: navigateToWorkspaceSession,
  };

  const searchWorkspaces = useMemo<SearchWorkspace[]>(() => sidebarWorkspaces.map(workspace => ({
    id: workspace.id, title: workspace.displayNameResolved, local: true,
    server: endpointForWorkspace(workspace)?.baseUrl ?? workspace.id,
  })), [sidebarWorkspaces, endpointForWorkspace]);

  const searchContents = useCallback(async (workspaceId: string, kind: "sessions" | "tasks" | "files", query: string, signal: AbortSignal, options?: { projectOnly?: boolean; retry?: boolean; prepare?: boolean }) => {
    const workspace = workspaces.find(item => item.id === workspaceId);
    const endpoint = workspace ? endpointForWorkspace(workspace) : null;
    if (!endpoint) throw new Error("Project is unavailable.");
    const response = await endpoint.client.searchContents(endpoint.workspaceId, kind, query, signal, options);
    return { ...response, items: response.items.map(item => ({ ...item,
      workspaceId: item.workspaceId === endpoint.workspaceId ? workspaceId : item.workspaceId,
      title: item.kind === "sessions" ? getDisplaySessionTitle(item.title) : item.title,
    })) };
  }, [workspaces, endpointForWorkspace]);

  const searchProject = useCallback(async (workspaceId: string) => {
    const workspace = workspaces.find(item => item.id === workspaceId);
    const endpoint = workspace ? endpointForWorkspace(workspace) : null;
    if (!endpoint) throw new Error("Project is unavailable.");
    return endpoint.client.getProjectDetails(endpoint.workspaceId);
  }, [workspaces, endpointForWorkspace]);

  const openSearchResult = useCallback((result: ContentSearchResult, query: string) => {
    if (result.kind === "tasks") {
      setOpenTask({ id: result.id, at: Date.now() });
      navigate("/tasks");
      return;
    }
    useSearchNavigation.getState().setTarget(result.messageId ? { ...result, query } : result.kind === "files" ? result : null);
    if (result.kind === "sessions") navigateToWorkspaceSession(result.workspaceId, result.id);
    // A project opens its workspace, as a click on it in the sidebar does.
    else if (result.kind === "projects") navigate(workspaceSessionRoute(result.workspaceId) + "?view=workspace");
    else navigate(workspaceProjectRoute(result.workspaceId));
  }, [navigate, navigateToWorkspaceSession]);

  const handleReorderWorkspaces = useCallback((workspaceIds: string[]) => {
    const activeWorkspaceIds = new Set(workspacesRef.current.map((workspace) => workspace.id));
    const nextOrderIds: string[] = [];
    const nextOrderIdSet = new Set<string>();

    for (const id of workspaceIds) {
      if (!activeWorkspaceIds.has(id) || nextOrderIdSet.has(id)) continue;
      nextOrderIds.push(id);
      nextOrderIdSet.add(id);
    }

    for (const workspace of workspacesRef.current) {
      if (nextOrderIdSet.has(workspace.id)) continue;
      nextOrderIds.push(workspace.id);
      nextOrderIdSet.add(workspace.id);
    }

    workspaceOrderIdsRef.current = nextOrderIds;
    setWorkspaceOrderIds(nextOrderIds);
    writeWorkspaceOrderIds(nextOrderIds);
    setWorkspaces((current) => orderRouteWorkspaces(current, nextOrderIds));
  }, []);

  useDocumentProjectResolver(useCallback((sessionId: string) => {
    const owner = Object.entries(sessionsByWorkspaceId).find(([, sessions]) => sessions.some(session => session.id === sessionId));
    const workspace = workspaces.find(workspace => workspace.id === owner?.[0]);
    const endpoint = workspace ? endpointForWorkspace(workspace) : null;
    if (!workspace || !endpoint) throw new Error("The task's project could not be resolved. Do not navigate the user's workspace to retry.");
    return { projectId: workspace.id, workspaceId: endpoint.workspaceId, workspaceRoot: workspace.path || "", contentRoot: workspace.contentPath || workspace.path || "", client: endpoint.client, isRemoteWorkspace: endpoint.isRemote };
  }, [sessionsByWorkspaceId, workspaces, endpointForWorkspace]));

  const sessionTarget = useCallback((sessionId: string) => {
    const owner = Object.entries(sessionsByWorkspaceId).find(([, sessions]) => sessions.some(session => session.id === sessionId));
    const workspace = workspaces.find(workspace => workspace.id === (owner?.[0] ?? selectedWorkspaceId));
    const endpoint = workspace ? endpointForWorkspace(workspace) : null;
    if (!workspace || !endpoint) throw new Error(t("sidebar.sessions_unavailable"));
    return { workspace, endpoint, client: createClient(endpoint.opencodeBaseUrl, workspace.path?.trim() || undefined, { token: endpoint.token, hostToken: endpoint.hostToken, mode: "legalwork" }) };
  }, [sessionsByWorkspaceId, workspaces, selectedWorkspaceId, endpointForWorkspace]);

  const handleArchiveSession = useCallback(
    async (sessionId: string, archived: boolean) => {
      if (!opencodeClient) return;
      try {
        const target = sessionTarget(sessionId);
        await setSessionArchived(target.client, sessionId, archived, target.workspace.path || undefined);
        await loadWorkspaceSessionsInBackground([target.workspace]);
        await refreshRouteState();
      } catch (error) {
        console.error("[session-route] archive session failed", error);
        toast.error(
          archived
            ? t("session_management.archive_failed")
            : t("session_management.unarchive_failed"),
          { description: describeRouteError(error) },
        );
      }
    },
    [opencodeClient, refreshRouteState, sessionTarget, loadWorkspaceSessionsInBackground],
  );

  const showCreatedWorkspace = useCallback((workspace: WorkspaceInfo) => {
    const next = [mapDesktopWorkspace(workspace), ...workspacesRef.current.filter(item => item.id !== workspace.id)];
    workspacesRef.current = next;
    setWorkspaces(next);
  }, [workspacesRef, setWorkspaces]);

  const handleCreateWorkspace = useCallback(async (preset: WorkspacePreset, folder: string | null) => {
    if (!folder) return;
    setCreateWorkspaceBusy(true);
    setCreateWorkspaceError(null);
    try {
      const workspaceName = folderNameFromPath(folder);
      let list: WorkspaceList | null = null;
      let createdOnServer = false;
      if (client) {
        list = await client
          // A project with folder connections: the folder chosen is its main folder.
          .createLocalWorkspace({ folders: [{ kind: "local", path: folder }], name: workspaceName, preset, templateLanguage: currentLocale() })
          .then((serverList) => {
            createdOnServer = true;
            return serverList;
          })
          .catch(() => null);
      }
      if (!list) {
        throw new Error(t("session_route.create_server_unavailable"));
      }
      const createdId = resolveWorkspaceListSelectedId(list) || list.workspaces[list.workspaces.length - 1]?.id || "";
      let targetWorkspaceId = createdId;
      let targetWorkspace = list.workspaces.find((workspace: WorkspaceInfo) => workspace.id === createdId) ?? null;
      if (createdId) {
        await workspaceSetSelected(createdId).catch(() => undefined);
        await workspaceSetRuntimeActive(createdId).catch(() => undefined);
      }
      setCreateWorkspaceOpen(false);
      // Mark onboarding complete so the /welcome redirect never fires again.
      local.setPrefs((prev) => ({ ...prev, hasCompletedOnboarding: true }));
      if (targetWorkspace) showCreatedWorkspace(targetWorkspace);
      if (targetWorkspaceId) {
        const workspacePath = targetWorkspace?.path?.trim() || folder;
        const session = createdOnServer && baseUrl && token
          ? projectSession(await createClient(
              `${(buildLegalworkWorkspaceBaseUrl(baseUrl, targetWorkspaceId) ?? baseUrl).replace(/\/+$/, "")}/opencode`,
              workspacePath || undefined,
              { token, hostToken, mode: "legalwork" },
            ).session.create({ location:workspacePath ? {directory:workspacePath}:undefined }))
          : null;
        setLegacySelectedWorkspaceId(targetWorkspaceId);
        writeActiveWorkspaceId(targetWorkspaceId);
        captureAnalyticsEvent("workspace_created", { surface: analyticsSurface() });
        if (session?.id) {
          registerEmptySession(session.id);
          captureAnalyticsEvent("task_created", { source: "workspace_created", surface: analyticsSurface() });
          writeLastSessionFor(targetWorkspaceId, session.id);
          rememberPendingCreatedSession(targetWorkspaceId, session.id);
          setSessionsByWorkspaceId((current) => {
            const next = {
              ...current,
              [targetWorkspaceId]: [session, ...(current[targetWorkspaceId] ?? [])],
            };
            sessionsByWorkspaceIdRef.current = next;
            return next;
          });
        }
        navigateToWorkspaceSession(targetWorkspaceId, session?.id ?? null, { replace: true });
        if (session?.id) focusPromptSoon();
      }
    } catch (error) {
      setCreateWorkspaceError(describeWorkspaceCreateError(error));
      // Surface the error even when creation was started outside the modal
      // (e.g. from the New Chat workspace picker's folder select).
      setCreateWorkspaceOpen(true);
    } finally {
      setCreateWorkspaceBusy(false);
    }
  }, [baseUrl, client, hostToken, local, navigateToWorkspaceSession, showCreatedWorkspace, rememberPendingCreatedSession, token]);

  const [researchCountry, setResearchCountry] = useState(local.prefs.researchCountry);
  const finishProjectSetup = () => local.setPrefs(previous => ({ ...previous, projectSetupSeen: true }));
  const [firstProjectError, setFirstProjectError] = useState<string | null>(null);
  const { config: shellConfig } = useShellConfig();
  const suggestManual = firstProjects.available && shellConfig.starterCards;
  const handleCreateFirstProject = async (input: CreateProjectInput, project?: FirstProjectSuggestion, manual = false) => {
    if (firstProjectPhase) return;
    setFirstProjectPhase("project");
    setFirstProjectError(null);
    try {
      if (!client) throw new Error(t("welcome.project_server_unavailable"));
      const list = await client.createLocalWorkspace({ ...input, preset: "starter" });
      const id = resolveWorkspaceListSelectedId(list);
      const created = list.workspaces.find(workspace => workspace.id === id);
      if (!created || !id) throw new Error(t("session_route.create_server_unavailable"));
      setLegacySelectedWorkspaceId(id);
      writeActiveWorkspaceId(id);
      if (isDesktopRuntime()) {
        setFirstProjectPhase("engine");
        await workspaceSetSelected(id).catch(() => undefined);
        await workspaceSetRuntimeActive(id).catch(() => undefined);
      }
      showCreatedWorkspace(created);
      captureAnalyticsEvent("workspace_created", { source: "onboarding", surface: analyticsSurface() });
      finishProjectSetup();
      if (project) {
        // Suggested projects already have their starters. Never wait for Luna to open a manual project.
        const pending = manual && suggestManual
          ? client.firstProjectChatSuggestions(currentLocale(), AbortSignal.timeout(18000), project).catch(() => null)
          : null;
        const sessionId = await handleCreateChatInWorkspace(id, { onboarding: { workspace: created, project } });
        if (!sessionId) {
          // Creation succeeded. Keep the workspace usable and let Retry create only the chat.
          setFirstProjectChat({ workspaceId: id, sessionId: null, project });
          navigate(workspaceSessionRoute(id) + "?view=workspace", { replace: true });
        }
        finishOnboarding();
        void pending?.then(result => {
          const starters = result?.projects[0]?.starters;
          if (!starters?.length) return;
          setFirstProjectChat(first => first?.workspaceId === id && first.project === project
            ? { ...first, project: { ...project, starters } } : first);
        });
      } else {
        navigate(homeRoute(id), { replace: true });
      }
    } catch (error) {
      captureAppError("workspace_create", error);
      setFirstProjectError(projectErrorMessage(error, true));
    } finally {
      setFirstProjectPhase(null);
    }
  };

  const handleCreateProject = async (input: CreateProjectInput) => {
    if (!client || createWorkspaceBusy) return;
    setCreateWorkspaceBusy(true);
    setCreateWorkspaceError(null);
    try {
      const list = await client.createLocalWorkspace({ ...input, preset: "starter" });
      const id = resolveWorkspaceListSelectedId(list);
      const created = list.workspaces.find(workspace => workspace.id === id);
      if (!created || !id) throw new Error(t("session_route.create_server_unavailable"));
      setLegacySelectedWorkspaceId(id);
      writeActiveWorkspaceId(id);
      if (isDesktopRuntime()) {
        await workspaceSetSelected(id).catch(() => undefined);
        await workspaceSetRuntimeActive(id).catch(() => undefined);
      }
      local.setPrefs((prev) => ({ ...prev, hasCompletedOnboarding: true }));
      showCreatedWorkspace(created);
      setCreateWorkspaceOpen(false);
      if (selectCreatedProjectForHome) {
        setHomeProjectId(id);
        pendingHomeMessage.current = null;
        navigate(homeRoute(id), { replace: true });
      } else {
        navigate(workspaceProjectRoute(id));
      }
      captureAnalyticsEvent("workspace_created", { surface: analyticsSurface() });
    } catch (error) {
      setCreateWorkspaceError(projectErrorMessage(error, true));
    } finally { setCreateWorkspaceBusy(false); }
  };

  const handleCreateChatInNewWorkspace = useCallback(async () => {
    if (createWorkspaceBusy) return;
    const folder = (await pickDirectory({ title: t("onboarding.authorize_folder") })) as string | null;
    if (!folder?.trim()) return;
    await handleCreateWorkspace("starter", folder);
  }, [createWorkspaceBusy, handleCreateWorkspace]);

  const scheduledPage = mainPage === "scheduled";
  const calendarPage = mainPage === "calendar";
  const homePage = location.pathname === "/home" || (!selectedSessionId && isSessionIndexRoute(location.pathname) && new URLSearchParams(location.search).get("view") !== "workspace");
  const homeEntryProjectId = routeWorkspaceId || homeProjectIdFromSearch(location.search);
  const homeDefaultProjectId = sidebarWorkspaces.find(workspace => workspace.id === selectedWorkspaceId)?.id
    ?? sidebarWorkspaces.find(workspace => workspace.id === readLastProjectId())?.id
    ?? sidebarWorkspaces[0]?.id ?? null;
  const homeInitialProjectId = homeEntryProjectId ?? (new URLSearchParams(location.search).get("assistant") === "1" ? null : homeDefaultProjectId);
  const [homeProjectId, setHomeProjectId] = useState<string | null>(homeInitialProjectId);
  const visibleWorkdayProject = workdayProjectForRoute(location.pathname, {
    homeProjectId: homePage ? homeProjectId : undefined,
    routeWorkspaceId,
    chatOwnerId: selectedSessionInfo ? selectedWorkspaceId : undefined,
  });
  const observedWorkspace = workspaces.find(workspace => workspace.id === visibleWorkdayProject);
  const timeProfile = useQuery(timeTrackingProfile(hostToken ? client : null));
  useEffect(() => {
    useWorkdayRoute.setState({ mounted: true, workspace: workspaceServerId(observedWorkspace) || null, agents: observedAgents });
  }, [observedWorkspace, observedAgents]);
  useEffect(() => () => useWorkdayRoute.setState({ mounted: false, workspace: null }), []);
  // The project page and a Home tab both own their workspace. The global
  // Home picker can still point at an entirely different project or assistant.
  const projectPage = projectViewFromPath(location.pathname);
  const hasHomeTab = usePanelTabStore(state => state.sessions[workspacePanelKey(selectedWorkspaceId)]?.tabs.some(
    tab => tab.type === "project-view" && tab.view === "home"));
  // With no tab open, a project shows Home as its start screen.
  const noProjectTabs = usePanelTabStore(state => !state.sessions[workspacePanelKey(selectedWorkspaceId)]?.tabs.length);
  const composerProjectId = homePage ? homeProjectId : selectedWorkspaceId;
  const homeAssistant = !composerProjectId || workspaces.find(item => item.id === composerProjectId)?.preset === "main-assistant";
  const homeComposerActive = homePage || projectPage === "home" || hasHomeTab || noProjectTabs && !homeAssistant;
  const homeModel = useChatModelPreferences(homeAssistant, homeComposerActive ? providerListQuery.data : undefined);
  const { picker: homePicker, startup: homeModelStartup } = useClassPicker({
    client, account: eigenweltEntitlementsQuery, providers: providerListQuery,
    scope: homeComposerActive ? "home:" + (composerProjectId ?? "assistant") : null, previous: homeModel, assistant: homeAssistant,
  });
  const homeSelection = homePicker?.model ?? homeModel.model;
  const homeModelBehavior = useModelBehavior({ providerList: providerListQuery.data, defaultModel: homeSelection,
    modelVariant: homePicker ? homePicker.variant : homeModel.variant });
  const homeSending = useRef(false);
  const pendingHomeMessage = useRef<PendingHomeMessage & { workspaceId: string } | null>(null);
  useEffect(() => {
    if (homePage) setHomeProjectId(homeInitialProjectId);
  }, [homePage, homeInitialProjectId]);
  // A retry belongs to this composer. A new draft in another Home must not
  // reuse the failed chat, even if both Homes point at the same project.
  useEffect(() => {
    pendingHomeMessage.current = null;
  }, [homePage, composerProjectId, homeComposerActive]);

  const handleHomeSend = async (text: string, attachments: HomeDraftAttachment[], draftParts: HomeDraftParts, onCreated?: (sessionId: string) => void) => {
    if (homeSending.current) throw new Error(t("home.sending_message"));
    if (homeModelStartup) throw new Error(t("provider_auth.loading_models"));
    if (homeAssistant && !assistantIncluded) {
      setAssistantUpgrade("intro");
      throw new Error(t("assistant.upgrade_included"));
    }
    if (!client) throw new Error(t("session_route.create_server_unavailable"));
    const model = homeSelection;
    if (!model) throw new Error(t(usableProviderCount > 0 ? "notifications.select_model" : "session_route.no_model"));
    if (!homePicker && homeModel.unavailable) throw new Error(t("session_route.model_unavailable"));
    homeSending.current = true;
    try {
      const files = attachments.flatMap(({ source }) => source instanceof File ? [source] : []);
      const references = attachments.flatMap(({ source }) => source instanceof File ? [] : [source]);
      let workspace = composerProjectId ? workspaces.find((item) => item.id === composerProjectId) : null;
      let assistantSessionId: string | null = null;
      if (composerProjectId && !workspace) throw new Error(t("workspace.not_found"));
      if (!workspace) {
        const current = await resolveAssistantChat(client, getReactQueryClient());
        workspace = mapDesktopWorkspace(current.workspace);
        assistantSessionId = current.day.sessionId;
        getReactQueryClient().setQueryData(["main-assistant", client.baseUrl], current);
        const assistantWorkspace = workspace;
        setWorkspaces(previous => previous.some(item => item.id === assistantWorkspace.id) ? previous : [...previous, assistantWorkspace]);
      }
      const targetWorkspace = workspace;
      const endpoint = resolveWorkspaceEndpoint(targetWorkspace, { baseUrl, token, hostToken });
      if (!endpoint?.token) throw new Error(t("session_route.create_server_unavailable"));
      // Requests are already scoped to this workspace. Persisting navigation
      // does not prepare the engine and must not delay the user's message.
      void endpoint.client.activateWorkspace(endpoint.workspaceId, { persist: true }).catch(() => undefined);
      if (isDesktopRuntime() && !endpoint.isRemote) {
        void workspaceSetSelected(targetWorkspace.id).catch(() => undefined);
        void workspaceSetRuntimeActive(targetWorkspace.id).catch(() => undefined);
      }
      const workspaceClient = createClient(endpoint.opencodeBaseUrl, targetWorkspace.path || undefined, { token: endpoint.token, hostToken: endpoint.hostToken, mode: "legalwork" });
      let pending = pendingHomeMessage.current;
      if (!pending || pending.workspaceId !== targetWorkspace.id) {
        pending = { workspaceId: targetWorkspace.id, sessionId: assistantSessionId, uploads: new Map() };
        pendingHomeMessage.current = pending;
      }
      const sessionId = await submitHomeMessage({
        workspaceId: endpoint.workspaceId,
        text,
        files,
        references,
        attachments,
        referenceClient: endpoint.client,
        pending,
        client: endpoint.client,
        createSession: async () => {
          const session = unwrap(await createSessionView(workspaceClient,{ directory: targetWorkspace.path || undefined }));
          rememberPendingCreatedSession(targetWorkspace.id, session.id);
          setSessionsByWorkspaceId((current) => {
            const next = { ...current, [targetWorkspace.id]: [session, ...(current[targetWorkspace.id] ?? [])] };
            sessionsByWorkspaceIdRef.current = next;
            return next;
          });
          captureAnalyticsEvent("task_created", { source: "home", surface: analyticsSurface() });
          return session;
        },
        sendPrompt: async (sessionId, prompt, fileContext, message) => {
          // Commands, skills, connectors, @ mentions and pasted text go as a chat's composer sends them.
          const draft = buildComposerDraft(prompt, [], draftParts.mentions, draftParts.pasteParts);
          const variant = homeModelBehavior.modelVariantValue ?? undefined;
          if (draft.command) {
            await sendSessionCommand(workspaceClient, { sessionID: sessionId, command: draft.command.name, arguments: draft.command.arguments,
              model: `${model.providerID}/${model.modelID}`, agent: selectedAgent ?? undefined, variant });
          } else {
            const root = targetWorkspace.path || "";
            const [environmentContext, pluginContext, promptParts] = await Promise.all([
              buildLegalworkEnvSystemContext(endpoint.client, { cacheKey: sessionId }),
              loadPluginSelectionContext({ parts: draft.parts, client: endpoint.client, workspaceId: endpoint.workspaceId,
                readStatuses: () => readMcpStatuses(workspaceClient, root || undefined) }),
              draftToParts(draft, root, workspaceClient, targetWorkspace.contentPath ?? undefined),
            ]);
            const turnContext = [environmentContext, fileContext, draft.modelContext, pluginContext].filter(Boolean).join("\n\n");
            await sendSessionPrompt(workspaceClient,{
              sessionID: sessionId,
              messageID: message.id,
              parts: [...promptParts, ...(turnContext ? [systemReminderPart(turnContext)] : [])],
              model,
              agent: selectedAgent ?? undefined,
              ...(variant ? { variant } : {}),
            });
            seedSubmittedMessage(endpoint.workspaceId, sessionId, {
              id: message.id,
              role: "user",
              metadata: { opencode: { created: message.created } },
              parts: [{ type: "text", text: promptParts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"), state: "done", providerMetadata: { opencode: { partId: message.partId } } }],
            });
          }
          markTaskRunStart(sessionId);
          captureAnalyticsEvent("task_message_sent", { session_id: sessionId, provider_id: model.providerID, model_id: model.modelID, surface: analyticsSurface() });
        },
      });
      homePicker?.moveToChat(sessionId);
      pendingHomeMessage.current = null;
      setLegacySelectedWorkspaceId(targetWorkspace.id);
      writeActiveWorkspaceId(targetWorkspace.id);
      writeLastSessionFor(targetWorkspace.id, sessionId);
      onCreated?.(sessionId);
      navigateToWorkspaceSession(targetWorkspace.id, sessionId);
      // The workspace and session lists were already updated above. A full
      // refresh here remounts the just-opened transcript behind loading UI.
    } finally {
      homeSending.current = false;
    }
  };

  const homeComposer = {
    onSend: handleHomeSend,
    // The composer's / and plug menus and @ mentions list the project's commands, tools and files.
    tools: selectedWorkspaceEndpoint && composerProjectId === selectedWorkspaceId ? {
      ...composerTools(selectedWorkspaceEndpoint.client, selectedWorkspaceEndpoint.workspaceId,
        async () => opencodeClient && selectedWorkspaceRoot ? readMcpStatuses(opencodeClient, selectedWorkspaceRoot) : {}),
      listCommands: listSlashCommands,
      searchFiles: surfaceProps?.searchFiles,
      onOpenSettingsSection: surfaceProps?.onOpenSettingsSection,
    } : undefined,
    disabled: effectiveLoading || createWorkspaceBusy || !client,
    providerConnectedCount: usableProviderCount,
    onConnect: () => void sessionProviderAuthStore.openProviderAuthModal({ returnFocusTarget: "composer" }),
    selectedModel: homeSelection,
    classPicker: homePicker,
    modelStartup: homeModelStartup,
    modelLocked: soloEigenweltModel,
    onModelChange: homeModel.onModelChange,
    modelVariant: homeModelBehavior.modelVariantValue,
    modelVariantLabel: homeModelBehavior.modelVariantLabel,
    modelBehaviorOptions: homeModelBehavior.modelBehaviorOptions,
    onModelVariantChange: (variant: string | null) => homePicker ? homePicker.select(homePicker.model, variant) : homeModel.onVariantChange(variant),
  };

  const workflowLibraryView = <SettingsSurface embedded singleView active={showWorkflows} initialPath="workflows" workspaceId={selectedWorkspaceId}
    onClose={() => { navigate(workspaceSessionRoute(selectedWorkspaceId, selectedSessionId)); }} />;
  const handleOpenWikiSession = async (wiki: WikiVault, prompt?: string) => {
    const endpoint = resolveWorkspaceEndpoint({ id: wiki.workspaceId, workspaceType: "local" }, { baseUrl, token, hostToken });
    if (!endpoint) throw new Error(t("wiki.offline"));
    const engineDirectory = wiki.engineDirectory || wiki.root;
    const wikiClient = createClient(endpoint.opencodeBaseUrl, engineDirectory, { token: endpoint.token, hostToken: endpoint.hostToken, mode: "legalwork" });
    const session = unwrap(await createSessionView(wikiClient,{ directory: engineDirectory, title: wiki.name }));
    if (prompt) useComposerStateStore.getState().setDraft(session.id, prompt);
    setLegacySelectedWorkspaceId(wiki.workspaceId);
    writeActiveWorkspaceId(wiki.workspaceId);
    writeLastSessionFor(wiki.workspaceId, session.id);
    rememberPendingCreatedSession(wiki.workspaceId, session.id);
    navigateToWorkspaceSession(wiki.workspaceId, session.id);
    void refreshRouteState();
    focusPromptSoon();
  };

  return (
    <FirstProjectContext.Provider value={firstProjectChat}>
    <WorkspaceProvider
      client={opencodeClient}
      opencodeBaseUrl={opencodeBaseUrl}
      selectedWorkspaceRoot={selectedWorkspaceRoot}
      workspaces={workspaces}
      baseUrl={baseUrl}
      token={token}
      onOpenSession={navigateToWorkspaceSession}
    >
    {opencodeClient && selectedWorkspaceEndpoint && opencodeBaseUrl && selectedWorkspaceServerToken ? (
      <ReactSessionRuntime
        assistantActive={assistantActive}
        // Use the server-side workspace id (the one without the `rem_`
        // prefix) so the React Query cache keys session-sync writes match
        // the keys SessionSurface reads from. Otherwise events arrive but
        // the UI never sees them and gets stuck on "thinking".
        workspaceId={selectedWorkspaceEndpoint.workspaceId}
        sessionId={selectedSessionId}
        activeSessionIds={activeSelectedWorkspaceSessionIds}
        opencodeBaseUrl={opencodeBaseUrl}
        legalworkToken={selectedWorkspaceServerToken}
        legalworkHostToken={selectedWorkspaceEndpoint.hostToken}
        onSessionLoaded={handleRuntimeSessionLoaded}
        onSessionUpdated={handleRuntimeSessionUpdated}
      />
    ) : null}
    {import.meta.env.DEV && previewStage === "welcome" ? (
      <WelcomePage connected={Boolean(client)} progress={onboardingProgress("welcome", onboardingFlow)}
        analyticsEnabled={previewAnalytics} onAnalyticsChange={setPreviewAnalytics}
        onStart={async () => setPreviewStage("ai")} />
    ) : null}
    {onboardingStage === "mail" || onboardingStage === "storage" ? (
      <ConnectionsStep key={onboardingStage} stage={onboardingStage}
        suggestProjects={firstProjects.available && (!sidebarWorkspaces.length || Boolean(previewStage))}
        client={selectedWorkspaceEndpoint?.client ?? client}
        workspaceId={selectedWorkspaceEndpoint?.workspaceId || selectedWorkspaceId}
        progress={stepProgress(onboardingStage)} onBack={backInOnboarding(onboardingStage)}
        onDone={() => continueOnboarding(onboardingStage)} />
    ) : null}
    {onboardingStage === "office" ? (
      <OfficeStep progress={stepProgress("office")} onBack={backInOnboarding("office")} autoAdvance={!officeVisited}
        onDone={result => {
          setOfficeVisited(result !== "unavailable");
          if (!previewStage) captureAnalyticsEvent("onboarding_office_done", { result });
          continueOnboarding("office");
        }} />
    ) : null}
    {onboardingStage === "projects" ? (
      <FirstProjectStep progress={stepProgress("projects")} projects={firstProjects.projects} pending={firstProjects.pending}
        error={firstProjectError} busy={firstProjectPhase !== null}
        onBack={() => {
          setFirstProjectError(null);
          setOnboardingStage(onboardingFlow.desktop && officeVisited ? "office" : "storage");
        }}
        onSkip={() => {
          setFirstProjectError(null);
          if (!previewStage) finishProjectSetup();
          continueOnboarding("projects");
        }}
        suggestManual={suggestManual}
        onCreate={(project, manual) => void handleCreateFirstProject(suggestedProjectInput(project), project, manual)} />
    ) : null}
    {onboardingStage === "done" && showWikis && !effectiveLoading && !local.prefs.researchSetupSeen && !local.prefs.researchCountry ? (
      <ResearchDatabasesStep client={selectedWorkspaceEndpoint?.client ?? client}
        workspaceId={selectedWorkspaceEndpoint?.workspaceId || selectedWorkspaceId}
        initialCountry={researchCountry} onCountryChange={setResearchCountry}
        onDone={() => local.setPrefs(previous => ({ ...previous, researchCountry, researchSetupSeen: true }))} />
    ) : null}
    {onboardingStage === "done" && mainPage === "projects" && !effectiveLoading && !sidebarWorkspaces.length && !local.prefs.projectSetupSeen ? (
      <ProjectStep client={client} busy={firstProjectPhase !== null} busyPhase={firstProjectPhase}
        error={firstProjectError} onSkip={finishProjectSetup} onCreateProject={handleCreateFirstProject} />
    ) : null}
    {aiPlansGateEnabled && <SyncProviderSetup
      client={client}
      workspaceId={selectedWorkspaceId}
      connection={eigenweltView}
      connectedProviders={providerListQuery.data ? getConnectedProviderItems(providerListQuery.data) : null}
      paused={providerModalOpen || onboardingStage !== "done" && onboardingStage !== "ai"}
      onChooseProvider={openProvidersFromPlans}
    />}
    {aiPlansScreenVisible ? (
      // Load firm policy after sign-in and before connecting services.
      <AiPlansOverlay
        assistantUpgrade={assistantPlansOpen}
        progress={onboardingStage === "ai" ? stepProgress("ai") : undefined}
        mode={onboardingStage === "ai" ? "onboarding" : "gate"}
        variant={assistantPlansOpen && eigenweltView?.connected ? "no-models" : aiPlansVariant ?? "new"}
        account={aiPlansAccount}
        serverReady={Boolean(selectedWorkspaceEndpoint)}
        projectApproval={selectedWorkspaceEndpoint ? <EngineProjectRecovery client={selectedWorkspaceEndpoint.client} workspaceId={selectedWorkspaceEndpoint.workspaceId} /> : null}
        initialSeats={eigenweltView?.entitlements?.seats}
        onStartSignIn={sessionProviderAuthStore.startEigenweltSignIn}
        onWaitSignIn={sessionProviderAuthStore.completeEigenweltSignIn}
        onSignedIn={(plan) => {
          // Connected: refetch the entitlements so the screen closes (and the
          // models are live) the moment the account shows up.
          aiPlansPathRef.current = plan === "sync" ? "own_model" : "eigenwelt";
          invalidateEigenweltEntitlements();
        }}
        onBringOwnModel={openProvidersFromPlans}
        onOpenBilling={() => void openDesktopUrl(eigenweltBillingUrl(eigenweltView?.platformURL))}
        onCheckModels={assistantPlansOpen ? async () => hasAssistantSubscription((await eigenweltEntitlementsQuery.refetch()).data) : checkEigenweltPlanModels}
        onUseOtherAccount={switchEigenweltAccount}
        onBack={assistantPlansOpen ? () => setAssistantUpgrade("intro") : undefined}
        onOpenUpdates={isDesktopRuntime() ? openPlansUpdates : undefined}
      />
    ) : null}
    <Dialog open={plansUpdatesOpen} onOpenChange={setPlansUpdatesOpen}>
      <DialogContent className="flex max-h-[calc(100vh-2rem)] min-h-0 flex-col gap-0 bg-background p-0 sm:max-w-2xl">
        <DialogHeader className="px-6 pb-1 pt-6">
          <DialogTitle>{t("settings.tab_updates")}</DialogTitle>
          <DialogDescription>{t("settings.tab_description_updates")}</DialogDescription>
        </DialogHeader>
        {plansUpdatesOpen ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <SettingsSurface embedded singleView initialPath="updates" workspaceId={selectedWorkspaceId} />
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
    <SessionPage
      selectEmbeddedWorkspace={selectEmbeddedWorkspace}
      timeWorkspaceId={timeChatWorkspace?.id}
      fileWorkspaceGroups={fileWorkspaceGroups}
      workflowLibraryView={workflowLibraryView}
      homePage={homePage}
      selectedSessionId={selectedSessionId}
      selectedWorkspaceId={selectedWorkspaceId}
      selectedWorkspaceDisplay={selectedWorkspace ? {
        id: selectedWorkspace.id,
        name: selectedWorkspace.name ?? undefined,
        displayName: workspaceLabel(selectedWorkspace),
        workspaceType: selectedWorkspace.workspaceType,
      } : { workspaceType: "local" }}
      selectedWorkspaceRoot={selectedWorkspaceRoot}
      selectedWorkspaceError={selectedWorkspaceError}
      runtimeWorkspaceId={selectedWorkspaceEndpoint?.workspaceId || null}
      opencodeBaseUrl={opencodeBaseUrl}
      workspaces={sidebarWorkspaces}
      clientConnected={canCreateChat}
      reconnect={{ error: reconnect.error, pending: reconnect.pending, onRetry: reconnect.retry }}
      legalworkServerClient={selectedWorkspaceEndpoint?.client ?? client}
      environmentClient={client}
      wikiWorkspace={activeWiki}
      wiki={{ client, serverUrl: baseUrl, workspaceId: selectedWorkspaceId, workspaces: sidebarWorkspaces, onWikisChanged: () => void refreshRouteState(), onOpenWikiSession: handleOpenWikiSession, onOpenWiki: openWikiWorkspace, selectedWikiId: activeWiki?.id, onSelectWiki: showWikis ? openWikiWorkspace : undefined, onManageWikis: () => navigate("/wikis?manage=1") }}
      legalworkServerToken={selectedWorkspaceServerToken}
      legalworkServerHostToken={selectedWorkspaceEndpoint?.hostToken}
      developerMode={developerMode}
      headerStatus={canCreateChat ? t("status.connected") : t("session.loading_detail")}
      busyHint={effectiveLoading ? t("session.loading_detail") : null}
      startupPhase={effectiveLoading ? "nativeInit" : "ready"}
      providerConnectedIds={providerConnectedIds}
      providerConnectedCount={usableProviderCount}
      providers={providers}
      onOpenSettings={() => handleOpenSettings("/settings/general")}
      onOpenProviderAuth={() => sessionProviderAuthStore.openProviderAuthModal({ returnFocusTarget: "composer" })}
      titlebarControlsHidden={aiPlansScreenVisible}
      providerAuthModal={sessionProviderAuthSnapshot.providerAuthModalOpen ? {
        open: true,
        allowChatGptSubscription: Boolean(
          eigenweltView?.connected && hasEigenweltFeature(eigenweltView.entitlements, "org_management"),
        ),
        loading: false,
        submitting: sessionProviderAuthSnapshot.providerAuthBusy,
        error: sessionProviderAuthSnapshot.providerAuthError,
        preferredProviderId: sessionProviderAuthSnapshot.providerAuthPreferredProviderId,
        startOAuth: sessionProviderAuthSnapshot.providerAuthStartOAuth,
        workerType: sessionProviderAuthSnapshot.providerAuthWorkerType,
        providers: sessionProviderAuthSnapshot.providerAuthProviders,
        connectedProviderIds: providerConnectedIds,
        authMethods: sessionProviderAuthSnapshot.providerAuthMethods,
        onSelect: sessionProviderAuthStore.startProviderAuth,
        onSubmitApiKey: async (providerId, apiKey, answer) => {
          const result = await sessionProviderAuthStore.submitProviderApiKey(providerId, apiKey, answer);
          if (onboardingStage === "done") {
            modelPicker.setRecentProviderIds(new Set([providerId]));
            modelPicker.setQuery("");
            modelPicker.setOpen(true);
          }
          return result;
        },
        onSubmitCustomProvider: sessionProviderAuthStore.submitCustomProvider,
        onFetchCustomModels: sessionProviderAuthStore.fetchCustomProviderModels,
        onRefreshCustomProvider: sessionProviderAuthStore.refreshCustomProvider,
        onReadCustomProvider: sessionProviderAuthStore.readCustomProviderForEdit,
        // From the plan screen's "own model" card: providers only.
        onEigenweltSignIn: providerModalFromPlans ? undefined : sessionProviderAuthStore.startEigenweltSignIn,
        onEigenweltWait: providerModalFromPlans ? undefined : sessionProviderAuthStore.completeEigenweltSignIn,
        onSubmitOAuth: sessionProviderAuthStore.completeProviderAuthOAuth,
        onRefreshProviders: sessionProviderAuthStore.refreshProviders,
        onClose: () => sessionProviderAuthStore.closeProviderAuthModal(),
      } : null}
      projectsPage={mainPage === "projects"}
      projectPage={projectPage}
      renderProjectComposer={onCreated => !homePage && selectedWorkspaceId ? <AppHome {...homeComposer} inProject projectId={selectedWorkspaceId}
        onSend={(text, attachments, parts) => handleHomeSend(text, attachments, parts, onCreated)} /> : null}
      onRenameProject={(name) => handleRenameWorkspace(selectedWorkspaceId, name)}
      onCreateProjectSession={async (shareRecording, onCreated) => {
        if (recordingSessionStarting.current) return;
        recordingSessionStarting.current = true;
        const recorder = useRecorderStore.getState();
        const recording = recorder.recording;
        try {
          await handleCreateChatInWorkspace(selectedWorkspaceId, {
            onCreated,
            shareRecordingId: shareRecording && recording && recording.id !== recorder.dictationRecordingId && !recorder.finalizing
              ? recording.id : undefined,
          });
        } finally { recordingSessionStarting.current = false; }
      }}
      projectCalendarView={<ProjectCalendarView
        scoped={{ projectId: selectedWorkspaceId, projectName: selectedWorkspace?.displayNameResolved || selectedWorkspaceId, client: selectedWorkspaceEndpoint?.client ?? client, personalClient: client, workspaceId: selectedWorkspaceEndpoint?.workspaceId ?? selectedWorkspaceId }}
        all={{ client, projects: calendarSources, remoteSources: [] }} />}
      projectTasksView={(embedded, inWorkspace) =>
        <TasksPane embedded={embedded} onViewAll={() => navigate(workspaceTasksRoute(selectedWorkspaceId))} client={selectedWorkspaceEndpoint?.client ?? client} workspaceId={selectedWorkspaceEndpoint?.workspaceId ?? selectedWorkspaceId} projectId={selectedWorkspaceEndpoint?.workspaceId ?? selectedWorkspaceId} detailMode={inWorkspace ? "panel" : "inline"} onOpenInProject={(projectId, task) => {
          const route = openTaskProject({ projectId, task, workspaces, sourceBaseUrl: (selectedWorkspaceEndpoint?.client ?? client)?.baseUrl, localServer: { baseUrl, token }, panels: usePanelTabStore.getState() });
          if (route) navigate(route);
          else toast.error(t("tasks.linked_project_unavailable"));
        }} baseUrl={baseUrl} token={token} workspaces={sidebarWorkspaces} defaultModel={local.prefs.defaultModel} onOpenSession={(workspaceId, sessionId) => navigateToWorkspaceSession(workspaceId, sessionId)} />
      }
      onStartProjectRecording={() => {
        const recorder = useRecorderStore.getState();
        if (recorder.recording) {
          void recorder.stopRecording().then(() => {
            const error = useRecorderStore.getState().error;
            if (error) toast.error(error);
          });
          return;
        }
        if (recorder.starting || recorder.importing) return;
        const project = { id: selectedWorkspaceId, name: selectedWorkspace?.displayNameResolved || selectedWorkspaceId };
        const setupAction = {
          label: t("recorder.open"),
          onClick: () => {
            showRecorderPane();
            setRecorderProject(project);
          },
        };
        if (!isElectronRuntime()) {
          toast.info(t("recorder.desktop_required_body"));
          return;
        }
        void recorder.init().then(async () => {
          await useRecorderStore.getState().refreshBootstrap();
          const ready = useRecorderStore.getState();
          if (!isTranscriptionReady(ready)) {
            toast.info(t(ready.transcriptionSource === "cloud" ? "recorder.transcription_not_ready" : "recorder.install_model_first"), { action: setupAction });
            return;
          }
          await ready.startRecording(undefined, { projectId: project.id });
          const started = useRecorderStore.getState();
          if (started.permissionsNeeded.length) {
            toast.info(t("recorder.setup_subtitle_flow"), { action: setupAction });
          } else if (started.error) {
            toast.error(started.error);
          }
        }).catch(() => {
          toast.error(t("recorder.transcriber_start_failed"));
        });
      }}
      openRequestsWorkspace={mainPage === "requests" ? () => {
        const last = readLastProjectId();
        const projectId = sidebarWorkspaces.find(w => w.id === last)?.id ?? homeDefaultProjectId;
        if (!projectId) return;
        openRequestsWorkspaceTab(projectId, location.search, t("requests.title"));
        navigate(workspaceSessionRoute(projectId) + "?view=workspace");
      } : undefined}
      renderRequests={(query,visible) => <FirmRequestsPage key={query} embeddedQuery={query} visible={visible} workspaceId={selectedWorkspaceId} startChat={(server,id)=>setRequestChat({server,id})} client={client} account={requestsAccess.account} checking={requestsAccess.checking || (Boolean(requestsAccess.account) && !client)} />}
      mainView={
        mainPage === "requests" ? <FirmRequestsPage workspaceId={selectedWorkspaceId} startChat={(server,id)=>setRequestChat({server,id})} client={client} account={requestsAccess.account} checking={requestsAccess.checking || (Boolean(requestsAccess.account) && !client)} />
        : timeSection === "billing-settings" ? <Navigate replace to={"/settings/billing" + location.search + location.hash} />
        : timeSection && timeProfile.isLoading ? <PageLoading><PageLoadingSpinner /></PageLoading>
        : timeSection && timeProfile.data?.enabled === false ? (
          <div className="m-auto grid justify-items-center gap-3 p-6 text-sm">
            <p>{t("timeWorkspace.trackingOff")}</p>
            <Button variant="outline" size="sm" onClick={() => navigate("/settings/time-tracking")}>{t("timesheets.ai_settings")}</Button>
          </div>
        ) : backOfficePage ? (client ? <BackOfficePage client={client} /> : <PageLoading><PageLoadingSpinner /></PageLoading>) : openingWiki ? <PageLoading role="status" aria-label={t("wiki.loading")}><PageLoadingSpinner /></PageLoading>
        : showWikis && (manageWikis || !activeWiki) ? <WikiManager client={client} serverUrl={baseUrl} workspaces={sidebarWorkspaces} onChanged={() => void refreshRouteState()} onOpen={openWikiWorkspace} onNewChat={handleOpenWikiSession} /> : scheduledPage ? (
          <ScheduledTasksPage client={client}
            projects={[...projectPickerWorkspaces].sort((a, b) => Number(b.id === selectedWorkspaceId) - Number(a.id === selectedWorkspaceId)).map(workspace => ({ id: workspace.id, name: workspace.preset === "main-assistant" ? assistant.data?.profile.name ?? t("assistant.title") : workspace.displayNameResolved || workspace.name || workspace.id, assistant: workspace.preset === "main-assistant", assistantIcon: assistant.data?.profile.icon }))}
            defaultModel={local.prefs.defaultModel ? { providerID: local.prefs.defaultModel.providerID, modelID: local.prefs.defaultModel.modelID } : null}
            openTaskId={new URLSearchParams(location.search).get("task")}
            onOpenSession={(workspaceId, sessionId) => navigateToWorkspaceSession(workspaceId, sessionId)} />
        ) : mainPage === "files" ? (
          <FilesPage client={client} workspaceId={filesWorkspaceId} />
        ) : calendarPage ? (
          <CalendarView client={client} projects={calendarSources} remoteSources={[]} />
        ) : homePage ? (
          <AppHome
            workspaces={sidebarWorkspaces}
            assistantProfile={assistant.data?.profile}
            projectId={homeProjectId}
            onCreateProject={() => {
              setSelectCreatedProjectForHome(true);
              setCreateWorkspaceError(null);
              setCreateWorkspaceOpen(true);
            }}
            onProjectChange={(id) => {
              if (id === homeProjectId) return;
              setHomeProjectId(id);
              pendingHomeMessage.current = null;
              if (id) setLegacySelectedWorkspaceId(id);
              if (location.pathname === "/home") navigate(id ? homeRoute(id) : "/home?assistant=1", { replace: true });
            }}
            {...homeComposer}
          />
        ) : mainPage === "apps" ? (
          <AppsPage client={client} workspaceId={selectedWorkspaceId} assistantIcon={assistant.data?.profile.icon}
            integrations={(section) => <SettingsSurface embedded singleView initialPath={section === "all" ? "extensions" : `extensions/${section}`} workspaceId={selectedWorkspaceId} />}
            openBuiltin={{
            // What the button of each of LegalWork's apps in the navigation rail does.
            navAssistant: assistantDisabled ? undefined : () => { void openAssistant(); },
            navProjects: () => navigate("/projects"),
            navScheduled: () => navigate("/scheduled"),
            navFiles: () => navigate("/files"),
            navCalendar: () => navigate("/calendar"),
            navTasks: showTasksPane,
            navRecorder: showRecorderPane,
            navWikis: () => preferredWiki ? openWikiWorkspace(preferredWiki) : navigate("/wikis"),
            navEvaluations: showEvalsPane,
            navTimeTracking: () => navigate("/time"),
            navRequests: () => navigate("/requests"),
          }} />
        ) : showWorkflows ? (
          workflowLibraryView
        ) : showEvals ? (
          <EvalsPane workspaceId={selectedWorkspaceId} />
        ) : showTasks ? (
          <TasksPane
            client={client}
            workspaceId={selectedWorkspaceId}
            baseUrl={baseUrl}
            token={token}
            workspaces={sidebarWorkspaces}
            defaultModel={local.prefs.defaultModel}
            openTask={openTask}
            onOpenInProject={(projectId, task) => {
              const route = openTaskProject({ projectId, task, workspaces, sourceBaseUrl: client?.baseUrl, localServer: { baseUrl, token }, panels: usePanelTabStore.getState() });
              if (route) navigate(route);
              else toast.error(t("tasks.linked_project_unavailable"));
            }}
            onOpenSession={(workspaceId, sessionId) => {
              writeActiveWorkspaceId(workspaceId || null);
              writeLastSessionFor(workspaceId, sessionId);
              navigateToWorkspaceSession(workspaceId, sessionId);
            }}
          />
        ) : showRecorder && recorderOff ? (
          <div className="mx-auto w-full max-w-2xl p-6">
            <OrgPolicyFeatureOff policyKey="recorder.allow" />
          </div>
        ) : showRecorder ? (
          <RecorderPane
            recordingId={new URLSearchParams(location.search).get("recording")}
            onRecordingChange={(id) => navigate(id ? `/recorder?recording=${encodeURIComponent(id)}` : "/recorder")}
            workspaceId={recorderProject?.id}
            project={recorderProject}
            projects={sidebarWorkspaces.map(workspace => ({
              id: workspace.id,
              name: workspace.displayNameResolved || workspace.name || workspace.id,
            }))}
            workspacePath={selectedWorkspace?.contentPath || selectedWorkspaceRoot || null}
            workspaceTargets={projectPickerWorkspaces
              .filter((workspace) => workspace.path?.trim())
              .map((workspace) => ({
                id: workspace.id,
                name: workspace.displayNameResolved,
                path: workspace.contentPath || workspace.path,
              }))
              // Selected workspace first, so the common case is one click away.
              .sort((a, b) => Number(b.id === selectedWorkspaceId) - Number(a.id === selectedWorkspaceId))}
          />
        ) : undefined
      }
      terminalOpen={terminalOpen}
      onTerminalOpenChange={setTerminalOpen}
      onSessionTabsChange={(tabs) => {
        sessionTabNavRef.current = { ...sessionTabNavRef.current, options: tabs };
      }}
      sidebar={{
        onOpenSearch: () => setCommandPaletteOpen(true),
        onNewChat: () => setNewChatOpen(true),
        onOpenAssistant: () => { void openAssistant(); },
        assistantActive,
        assistantGreetingUnread: assistantOnboarding.data?.greetingUnread,
        assistantProfile: assistant.data?.profile ?? savedAssistant.data?.profile,
        assistantWorkspaceId: assistant.data?.workspace.id,
        assistantDay: assistant.data?.day,
        onSaveAssistantProfile: saveAssistantProfile,
        assistantDisabled,
        onShowChats: () => navigate("/home"),
        onShowProjects: () => navigate("/projects"),
        onShowWikis: () => preferredWiki ? openWikiWorkspace(preferredWiki) : navigate("/wikis"),
        onShowEvals: showEvalsPane,
        onShowWorkflows: showWorkflowsPane,
        onShowExtensions: () => navigate(integrationsRoute("mcp")),
        onShowFileStorage: () => navigate(integrationsRoute("storage")),
        onShowRecorder: showRecorderPane,
        // Tasks live on this machine, so the surface exists for everyone — a
        // connected firm additionally syncs them with its Eigenwelt account.
        onShowTasks: showTasksPane,
        // The firm's Files page is a page of its own, like Tasks: no project's sidebar beside it.
        activeNav: timeSection ? "time" : backOfficePage ? "back-office" : mainPage === "projects" ? null : mainPage,
        workspaceSessionGroups,
        selectedWorkspaceId,
        selectedSessionId,
        developerMode: false,
        sessionStatusById: sidebarSessionStatusById,
        connectingWorkspaceId: null,
        workspaceConnectionStateById,
        newChatDisabled: !canCreateChat,
        sidebarHydratedFromCache: Object.values(sessionsByWorkspaceId).some((list) => list.length > 0),
        startupPhase: effectiveLoading ? "nativeInit" : "ready",
        onSelectWorkspace: async (workspaceId, options) => {
          if (workspaceId === selectedWorkspaceId) { if (options?.navigate !== false) navigate(workspaceProjectRoute(workspaceId)); return true; }
          setLegacySelectedWorkspaceId(workspaceId);
          writeActiveWorkspaceId(workspaceId || null);
          const workspace = workspaces.find((item) => item.id === workspaceId);
          if (client && workspace && !sessionsByWorkspaceId[workspaceId]?.length) {
            setRetryingWorkspaceIds((current) => Array.from(new Set([...current, workspaceId])));
            void loadWorkspaceSessionsInBackground([workspace]);
          }
          // Fire Tauri updates but don't await them — they're bookkeeping and
          // awaiting 2 IPC roundtrips on every click used to stall rapid
          // workspace switches behind a queue.
          if (isDesktopRuntime()) {
            void workspaceSetSelected(workspaceId).catch(() => undefined);
            void workspaceSetRuntimeActive(workspaceId).catch(() => undefined);
          }
          // Tell the LegalWork server this workspace is now active so it can
          // emit a config reload event that the OpenCode engine picks up.
          // Without this, the permissions from opencode.jsonc are never
          // applied on the workspace the user is already on at launch. See
          // issue #870.
          if (workspaceId) {
            const workspace = workspaces.find((item) => item.id === workspaceId) ?? null;
            const endpoint = endpointForWorkspace(workspace);
            if (endpoint) {
              void endpoint.client.activateWorkspace(endpoint.workspaceId, { persist: true }).catch(() => undefined);
            }
          }
          if (options?.navigate !== false) navigate(workspaceProjectRoute(workspaceId));
          return true;
        },
        onOpenSession: (workspaceId, sessionId) => {
          setLegacySelectedWorkspaceId(workspaceId);
          writeActiveWorkspaceId(workspaceId || null);
          writeLastSessionFor(workspaceId, sessionId);
          navigateToWorkspaceSession(workspaceId, sessionId);
        },
        onPrefetchSession: () => {},
        onCreateChatInWorkspace: handleCreateChatInWorkspace,
        onCreateChatWithPrompt: (workspaceId, prompt) => {
          void (async () => {
            const workspace = workspaces.find((item) => item.id === workspaceId);
            if (!workspace) return;
            const endpoint = resolveWorkspaceEndpoint(workspace, { baseUrl, token, hostToken });
            if (!endpoint?.token) return;
            const workspaceClient = createClient(
              endpoint.opencodeBaseUrl,
              workspace.path?.trim() || undefined,
              { token: endpoint.token, hostToken: endpoint.hostToken, mode: "legalwork" },
            );
            try {
              const session = unwrap(
                await createSessionView(workspaceClient,{ directory: workspace.path?.trim() || undefined }),
              );
              saveSessionDraft(workspaceId, session.id, { text: prompt, mode: "prompt" });
              writeActiveWorkspaceId(workspaceId || null);
              writeLastSessionFor(workspaceId, session.id);
              rememberPendingCreatedSession(workspaceId, session.id);
              setSessionsByWorkspaceId((current) => ({
                ...current,
                [workspaceId]: [session, ...(current[workspaceId] ?? [])],
              }));
              navigateToWorkspaceSession(workspaceId, session.id);
              focusPromptSoon();
            } catch {
              // Fall back to normal chat creation without prompt
              void handleCreateChatInWorkspace(workspaceId);
            }
          })();
        },
        onOpenRenameWorkspace: handleOpenRenameWorkspace,
        onRevealWorkspace: (id) => void handleRevealWorkspace(id),
        onForgetWorkspace: (id) => void handleForgetWorkspace(id),
        onOpenCreateWorkspace: () => {
          handleOpenCreateWorkspace();
        },
        onCreateChatInNewWorkspace: () => {
          void handleCreateChatInNewWorkspace();
        },
        onReorderWorkspaces: handleReorderWorkspaces,
      }}
      surface={surfaceProps}
      history={{
        canUndo: false,
        canRedo: false,
        busyAction: null,
        onUndo: () => {},
        onRedo: () => {},
      }}
      todos={todos}
      sessionLoadingById={(sessionId) => effectiveLoading && Boolean(sessionId && sessionId === selectedSessionId)}
      activePermission={activePermission}
      permissionReplyBusy={permissionReplyBusy}
      respondPermission={respondPermission}
      activeQuestion={activeQuestion}
      questionReplyBusy={questionReplyBusy}
      respondQuestion={respondQuestion}
      onOpenInteractionSession={navigateToSessionForControl}
      safeStringify={safeStringify}
      onRenameSession={
        opencodeClient
          ? async (sessionId, nextTitle) => {
              const trimmed = nextTitle.trim();
              if (!trimmed) return;
              const target = sessionTarget(sessionId);
              await target.client.session.update({ sessionID: sessionId, title: trimmed,  });
              await loadWorkspaceSessionsInBackground([target.workspace]);
              await refreshRouteState();
            }
          : undefined
      }
      onDeleteSession={
        client && selectedWorkspaceId
          ? async (sessionId) => {
              const { workspace, endpoint } = sessionTarget(sessionId);
              const deleteChat = async (discardReview?: string) => {
                await endpoint.client.deleteSession(endpoint.workspaceId, sessionId, discardReview);
                usePanelTabStore.getState().clearSession(sessionId);
                forgetSession(workspace.id, sessionId);
                await loadWorkspaceSessionsInBackground([workspace]);
                if (currentSessionRoute.current.sessionId === sessionId && currentSessionRoute.current.workspaceId === workspace.id) {
                  writeLastSessionFor(workspace.id, null);
                  navigate("/home");
                }
                await refreshRouteState();
              };
              const review = await deleteOrReviewSession(deleteChat);
              if (review) setViewDeleteRequest({ client: endpoint.client, workspaceId: endpoint.workspaceId, sessionId, review, onDelete: deleteChat });
            }
          : undefined
      }
      onArchiveSession={opencodeClient ? handleArchiveSession : undefined}
      notFoundMessage={routeNotFoundMessage}
    />
    {viewDeleteRequest && <SessionViewDeleteDialog request={viewDeleteRequest} onClose={() => setViewDeleteRequest(null)} />}
    {requestChat && requestsAccess.account && <NewChatDialog
      groups={workspaceSessionGroups}
      disabled={!canCreateChat}
      onClose={()=>setRequestChat(null)}
      onSelectProject={workspaceId=>void handleCreateChatInWorkspace(workspaceId,{initialPrompt:t("requests.chat_prompt",{id:requestChat.id,server:requestChat.server})})}
    />}
    {newChatOpen && <NewChatDialog
      groups={workspaceSessionGroups}
      disabled={!canCreateChat}
      onClose={() => setNewChatOpen(false)}
      onSelectProject={(workspaceId) => void handleCreateChatInWorkspace(workspaceId)}
      onCreateProject={handleOpenCreateWorkspace}
    />}
    <CreateProjectModal
      client={client}
      workspaceId={filesWorkspaceId}
      open={createWorkspaceOpen}
      onClose={() => {
        setCreateWorkspaceOpen(false);
        setCreateWorkspaceError(null);
      }}
      onConfirm={handleCreateProject}
      submitting={createWorkspaceBusy}
      error={createWorkspaceError}
    />
    <RenameWorkspaceModal
      open={renameWorkspaceId !== null}
      title={renameWorkspaceTitle}
      busy={renameWorkspaceBusy}
      canSave={!renameWorkspaceBusy && renameWorkspaceTitle.trim().length > 0}
      onClose={() => {
        if (renameWorkspaceBusy) return;
        setRenameWorkspaceId(null);
        setRenameWorkspaceTitle("");
      }}
      onSave={() => void handleSaveRenameWorkspace()}
      onTitleChange={setRenameWorkspaceTitle}
    />
    <CommandPalette
      open={commandPaletteOpen}
      onClose={() => setCommandPaletteOpen(false)}
      workspaces={searchWorkspaces}
      sessions={paletteSessionOptions}
      search={searchContents}
      project={searchProject}
      onOpenResult={openSearchResult}
    />
    <AssistantUpgradeModal open={assistantUpgrade === "intro" && !assistantIncluded} onDismiss={() => { pendingAssistantOpen.current = false; setAssistantUpgrade("closed"); }} onUpgrade={() => setAssistantUpgrade("plans")} />
    {/* Premium upsell challenge + keeps the recorder gate synced to the sub. */}
    <PremiumUpsellHost
      client={client}
      workspaceId={selectedWorkspaceId}
      onPremiumActivated={handleEigenweltPremiumActivated}
      onSignIn={async () => {
        try {
          const { authorizeUrl, sessionId } = await sessionProviderAuthStore.startEigenweltSignIn();
          await openDesktopUrl(authorizeUrl);
          const result = await sessionProviderAuthStore.completeEigenweltSignIn(sessionId);
          return result.connected;
        } catch {
          return false;
        }
      }}
    />
    <ModelPickerModal
      open={modelPicker.open}
      options={modelPicker.options}

      query={modelPicker.query}
      setQuery={modelPicker.setQuery}
      target="default"
      current={local.prefs.defaultModel ?? ({ providerID: "", modelID: "" } satisfies ModelRef)}
      onSelect={(next: ModelRef) => {
        local.setPrefs((previous) => ({
          ...previous,
          defaultModel: next,
          modelAutoSelected: false,
          modelVariant: previous.defaultModel?.providerID === next.providerID && previous.defaultModel.modelID === next.modelID
            ? previous.modelVariant
            : null,
        }));
        modelPicker.setOpen(false);
        focusPromptSoon();
      }}
      disabledProviders={disabledProviderIds}
      onBehaviorChange={() => {}}
      onToggleProvider={async (providerId, enable) => {
        try {await sessionProviderAuthStore.ensureProjectProviderDisabledState(providerId,!enable);await sessionProviderAuthStore.refreshProviders({dispose:true});}
        catch(error) {toast.error(error instanceof Error ? error.message:t("app.error_request_failed"));}
      }}
      onOpenSettings={() => {
        modelPicker.setOpen(false);
        handleOpenSettings("/settings/general");
      }}
      onClose={() => { modelPicker.setOpen(false); modelPicker.setRecentProviderIds(new Set()); }}
    />
    {client ? <ProjectShareHost client={client} /> : null}
    </WorkspaceProvider>
    </FirstProjectContext.Provider>
  );
}
