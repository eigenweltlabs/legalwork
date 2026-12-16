export type RisIntegrationStatus = { enabled: boolean; allowed: boolean; readOnly: boolean; source: string; requiresAuthentication: false };
import type { SupportContact } from "@legalwork/types/desktop-ipc";
import type { BackOfficeDataQuery } from "@legalwork/types/views";
import { trackLegalMemoryInterfaceRead } from "./legalmemory-interface-activity";
import { pendingProjectRemoval, waitForProjectRemoval } from "./project-removal-state";
import { LegalMemoryPermissionsSchema, type LegalMemoryPermissionReply } from "@legalwork/types/legalmemory";
import type { CalendarEventDraft } from "@legalwork/types/calendar-event-draft";
import type { LauncherSort, LauncherFileSourceKind, LauncherSearchResult, LauncherSearchFolder, LauncherFileTransferInput, LauncherPreview, AssistantContextItem, AssistantConversation, AssistantConversationPage, AssistantExecutionTarget, AssistantOutput, AssistantSubmission, AssistantSubmitInput, AssistantWorkItem, AssistantWorkStatus, LauncherCatalogEntry, LauncherInvocation, LauncherSearchKind, LauncherSearchResponse, LauncherStagedContext, QuickAction, QuickActionInput } from "@legalwork/types/launcher";
import type { EmailDraft } from "@legalwork/types/email-draft";
import type { ConnectorWriteSetting } from "@legalwork/types/connectors";
import type { PluginCreateOptions, PluginCreateRequest, PluginImportCandidate, PluginImportPreview, PluginImportProvider, PluginImportRequest, PluginImportUpdate } from "@legalwork/types/plugin-import";
import type { ResearchDatabaseSetup } from "@legalwork/types/legal-research";
import type { WikiSuggestion, WikiSuggestionInput, WikiContribution } from "@legalwork/types/wiki-suggestions";
import type { ProjectFileSource, ProjectFileLink } from "@legalwork/types/project-files";
import type { SessionQueue, QueueAction, SessionDispatch, SessionDispatchReceipt } from "@legalwork/types/session-queue";
import type { SessionCostSummary } from "@legalwork/types/session-cost";
import type { AssistantAvatarIcon, AssistantOnboardingState, AssistantProfile, AssistantSettings, AssistantSettingsCatalog, AssistantAttentionPage, AssistantAttentionItem, AssistantAttentionReply } from "@legalwork/types/main-assistant";
import type { ScheduledTask, ScheduledTaskInput, ScheduledRun, TaskSchedule } from "@legalwork/types/scheduled-tasks";
import type { CalculationPresentation } from "@legalwork/types/calculation";
import type { EigenweltCheckoutSelection } from "@legalwork/types/eigenwelt-checkout";
import type { CalendarItem, CalendarOccurrence, DeadlineCalculation } from "@legalwork/types/calendar";
import type { UsageControlAction, UsageControlView } from "@legalwork/types/usage-control";
import type { OrgPolicyKey } from "@legalwork/types/org-policy";
import type { OrgPolicyView } from "@legalwork/types/org-policy-view";
import type { FirmHubSkillFile, FirmHubView } from "@legalwork/types/firm-hub";
import type { RemoteFolderSelection, ProjectRemoteFolder, ProjectRemoteFolderStatus, ProjectFolders, ProjectFolderLocation, ProjectFolderAccessGap, ProjectFolderInput, ProjectFolderStatus } from "@legalwork/types/workspace";
import type { SearchSourceReference, SearchSourcePage } from "@legalwork/types/search";
import type { ContentSearchResponse } from "@legalwork/types/search";
import type { JevSearchProgress, JevSearchResults } from "@legalwork/types/corpus";
import { applyReviewUpdate, type ReviewUpdate, type QueryReviewResults, type CreateReview, type EditReview, type RunReview, type SavedReview, type ReviewSummary, type ReviewSettings, type ReviewCapabilities, type ReviewLibraryEntry, type SaveReviewLibrary, type ReviewSourceReference, type ReviewSourcePage, type ReviewRecognitionPage } from "@legalwork/types/reviews";
import type {
  ProjectContents,
  ProjectContentKind,
  ProjectDetails,
  ProjectField,
  ProjectRecordReference,
  ProjectTemplateCatalog,
  ProjectSyncOverview,
  ProjectSyncSettings,
  ProjectSyncStatus,
} from "@legalwork/types/workspace";
import type { SystemOneConfiguration, SystemOneOptions, SystemOneProviderInput, SystemOneQuestions, SystemOneRequest, SystemOneResult, SystemOneSelection, SystemOneSettings } from "@legalwork/types/systemone";
import type { DesktopActivitySample, CaptureAction, CaptureState, CaptureProposal, GuidelineRuleSuggestions, WorkdayModel, StopwatchAction, StopwatchState } from "@legalwork/types/time-capture";
import type { OcrServerInput, OcrSettingsView } from "@legalwork/types/ocr";
import { serverSentEvents, syncPokeOf, type LiveSubscriptionRequest, type SyncPoke } from "@legalwork/types/sync-events";
import { AppBundleSchema, AppListSchema, AppRegisterResultSchema, AppSecretListSchema, AppSummarySchema, FirmAppListSchema, type AppLogInput, type AppMountReport, type AppSecretInput } from "@legalwork/types/apps";
import type { FolderLink, FolderSharing, FolderSharingInput, StorageOAuthProvider, StorageOAuthStatus } from "@legalwork/types/file-storage";
import type { DmsActivityEntry, DmsRevision, DmsTrashItem } from "@legalwork/types/legal-storage";
import type { ConnectorStatus, ConnectorConnect, ConnectorFlow, ConnectorOAuthClient, ConnectorOAuthClientInput } from "@legalwork/types/connectors";
import { storageTransferEventSchema, type StorageInput, type StorageTeamStatus, type StorageWorkingCopy, type StorageConnection, type StorageRoot, type StoragePage, type StorageFilenameSearch, type StorageFilenameSearchPage, type StorageFile, type StorageTransfer, type StorageTransferProgress } from "@legalwork/types/file-storage";
import type { DeletedWiki, WikiGraphResponse, WikiCreateInput, WikiDocument, WikiEntry, WikiEntryOperation, WikiPage, WikiRegistration, WikiRevision, WikiSnapshot, WikiSyncStatus, WikiTrashEntry, WikiUpdateInput, WikiVault, WikiTeamOverview, WikiSharingInput } from "@legalwork/types/wiki";
import { ViewGenerationChunkSchema, type ViewGenerationChunk } from "@legalwork/types/views";
import type { SessionViewReview, ViewSaveSource, ViewInput, ViewOwner, ViewRecord, ViewSummary, ViewIssue, WikiDataQuery, WikiDataResult, WikiFields } from "@legalwork/types/views";
import type { SessionInfo, SessionMessageInfo, SessionStatus } from "@opencode/client";
import { SessionHistoryProvenanceSchema, type SessionHistoryProvenance } from "@legalwork/types/session-history";
import type { EngineProjectStatus } from "@legalwork/types/engine-project";
import type { MigrationProgressResponse } from "@legalwork/types/migration-progress";
import type { ConnectorConfigEdit, ConnectorDisplayItem } from "@legalwork/types/connector-config";
import { projectSession, projectMessages, type SessionView as Session, type Todo, type MessageView, type SessionSnapshotView } from "./opencode-view";
import { desktopFetch, desktopReadFetch, desktopStreamFetch } from "./desktop";
import { isDesktopRuntime } from "./runtime-env";
import type { ExecResult, OpencodeConfigFile, WorkspaceInfo, WorkspaceList } from "./desktop";
import type { ImportedMarketplace, ImportedPlugin } from "./extension-imports";
import type { EigenweltPlanId } from "./eigenwelt-plans";
import type {
  BenchmarkCatalogResponse,
  BenchmarkCustomTaskInput,
  BenchmarkAnalytics,
  BenchmarkImportResponse,
  BenchmarkImportZipResponse,
  BenchmarkItemDetail,
  BenchmarkRunCreateInput,
  BenchmarkRunDetail,
  BenchmarkRunProgress,
  BenchmarkRunSummary,
  BenchmarkTaskDefinition,
  BenchmarkTaskDocument,
  BenchmarkTaskItem,
  BenchmarkWorkType,
} from "./benchmark-types";
import { t } from "@/i18n";

export * from "./benchmark-types";

export type CustomProviderModelRefreshStatus = {
  enabled: boolean;
  availableModels?: string[];
  lastUpdatedAt?: number;
  lastError?: string | null;
  pendingReload?: boolean;
};

export type LegalworkServerCapabilities = {
  skills: { read: boolean; write: boolean; source: "legalwork" | "opencode" };
  skillResources?: { read: boolean; write: boolean };
  hub?: {
    skills?: {
      read: boolean;
      install: boolean;
      repo?: { owner: string; name: string; ref: string };
    };
  };
  plugins: { read: boolean; write: boolean };
  mcp: { read: boolean; write: boolean };
  commands: { read: boolean; write: boolean };
  config: { read: boolean; write: boolean };
  sandbox?: { enabled: boolean; backend: "none" | "docker" | "container" };
  proxy?: { opencode: boolean };
  toolProviders?: {
    browser?: {
      enabled: boolean;
      placement: "in-sandbox" | "host-machine" | "client-machine" | "external";
      mode: "none" | "headless" | "interactive";
    };
    files?: {
      injection: boolean;
      outbox: boolean;
      inboxPath: string;
      outboxPath: string;
      maxBytes: number;
    };
  };
};

export type LegalworkServerStatus = "connected" | "disconnected" | "limited";

export type LegalworkServerDiagnostics = {
  ok: boolean;
  version: string;
  uptimeMs: number;
  readOnly: boolean;
  approval: { mode: "manual" | "auto"; timeoutMs: number };
  corsOrigins: string[];
  workspaceCount: number;
  activeWorkspaceId?: string | null;
  selectedWorkspaceId?: string | null;
  workspace: LegalworkWorkspaceInfo | null;
  authorizedRoots: string[];
  server: { host: string; port: number; configPath?: string | null };
  tokenSource: { client: string; host: string };
};

export type LegalworkRuntimeServiceName = "legalwork-server" | "opencode";

export type LegalworkRuntimeServiceSnapshot = {
  name: LegalworkRuntimeServiceName;
  enabled: boolean;
  running: boolean;
  targetVersion: string | null;
  actualVersion: string | null;
  upgradeAvailable: boolean;
};

export type LegalworkRuntimeSnapshot = {
  ok: boolean;
  orchestrator?: {
    version: string;
    startedAt: number;
  };
  worker?: {
    workspace: string;
    sandboxMode: string;
  };
  upgrade?: {
    status: "idle" | "running" | "failed";
    startedAt: number | null;
    finishedAt: number | null;
    error: string | null;
    operationId: string | null;
    services: LegalworkRuntimeServiceName[];
  };
  services: LegalworkRuntimeServiceSnapshot[];
};

export type LegalworkServerSettings = {
  urlOverride?: string;
  portOverride?: number;
  token?: string;
  hostToken?: string;
  remoteAccessEnabled?: boolean;
};

export const LEGALWORK_PERSONALITY_VALUES = [
  "default",
  "pragmatic",
  "professional",
  "friendly",
  "candid",
] as const;

export type LegalworkPersonality = (typeof LEGALWORK_PERSONALITY_VALUES)[number];

export type LegalworkPersonalizationSettings = {
  customInstructions: string;
  personality: LegalworkPersonality;
};

/** One model from the Eigenwelt platform manifest / sign-in exchange. */
export type EigenweltManifestModel = {
  id: string;
  name?: string;
  description?: string;
  contextLength?: number;
  /** Longest single response the gateway allows, in tokens (absent when unknown). */
  maxOutputTokens?: number;
  toolCall?: boolean;
  reasoning?: boolean;
  /** Where the deployment runs: "EU" or an ISO 3166 alpha-2 code ("US"). */
  region?: string;
  /** Plain-English hosting label, e.g. "Europe". */
  hostedIn?: string;
  /** The model behind the Eigenwelt name, e.g. "DeepSeek V4 Flash". */
  upstreamModel?: string;
  /** What the model reads, e.g. ["text", "image", "pdf"]. Absent = text only. */
  inputModalities?: Array<"text" | "image" | "pdf">;
};

/** The signed-in seat's included usage for the current window (cents, plus a percentage). */
export type EigenweltUsage = {
  /** A week on current platforms, a day on platforms from before the weekly allowance. */
  window: "day" | "week" | "month";
  allowanceCents: number;
  remainingCents: number;
  /** Share of this window's allowance consumed, 0–100 (server-computed). */
  usedPercent: number;
  /** ISO timestamp when the allowance resets; null when unknown or without an allowance. */
  resetsAt: string | null;
  /** @deprecated The same numbers under the pre-weekly names; read the fields above. */
  dailyAllowanceCents: number;
  dailyRemainingCents: number;
  dailyUsedPercent: number;
  extraUsageEnabled: boolean;
  prepaidBalanceCents: number;
};

/** Subscription entitlements. OPTIONAL — absent means the free/legacy tier. */
export type EigenweltEntitlements = {
  /** The plan id doubles as its marketed name: "plus" (€29) or "pro" (€69). */
  plan: "sync" | "plus" | "pro" | "max" | null;
  subscriptionStatus: string | null;
  /**
   * ISO timestamp when the 7-day trial ends (or ended — compare against now);
   * null when unknown. A trial is live only while `subscriptionStatus` is
   * "trialing". Older servers omit the field entirely.
   */
  trialEndsAt?: string | null;
  features: string[];
  seats: number;
  usage: EigenweltUsage;
};

export type EigenweltAccountIdentity = import("@legalwork/types/desktop-ipc").EigenweltAccountIdentity;

/** Feature flags the platform may grant (subset the app gates surfaces on). */
export type EigenweltFeature =
  | "admin_hub"
  | "settings_presets"
  | "org_management"
  | "premium_models"
  | "intake"
  | "client_mcp";

/** App-safe connection view: entitlements + platformURL, never the secret token. */
export type EigenweltEntitlementsView = {
  entitlements: EigenweltEntitlements | null;
  account: EigenweltAccountIdentity | null;
  platformURL: string | null;
  /** Signed in with an Eigenwelt account — independent of the served model list. */
  connected: boolean;
  /** Temporary refresh failure; the saved account remains connected. */
  reconnecting?: boolean;
  /** The platform could not be reached: the plan shown is the last known one. */
  offline?: boolean;
  /**
   * Fingerprint of the model list the server currently serves (admins turn
   * models on and off on the platform); null when not connected. Only the
   * entitlements read sends it; older servers omit it.
   */
  modelsRevision?: string | null;
  /** The ids of the models the server's engine config serves right now. */
  servedModelIds?: string[];
  modelRouting?: Record<string, import("@legalwork/types/model-routing").ModelRouting>;
};

/** Payload delivered once "Sign in with Eigenwelt" completes in the browser. */
export type EigenweltSignInPayload = {
  preferredAiProvider?: "openai" | "other";
  systemOne?: SystemOneConfiguration;
  apiKey: string;
  baseURL: string;
  orgId?: string;
  orgName?: string;
  account?: EigenweltAccountIdentity;
  models: EigenweltManifestModel[];
  entitlements?: EigenweltEntitlements;
  /** Short-lived Bearer for the platform hub APIs (~15 min). Secret. */
  platformToken?: string;
  /** Epoch millis when `platformToken` expires; the server refreshes before then. */
  accessTokenExpiresAt?: number;
  /** Long-lived rotating refresh token (secret); persisted server-side only. */
  refreshToken?: string;
  /** Platform origin for hub/billing links, e.g. https://platform.eigenweltlabs.com. */
  platformURL?: string;
  /** The firm's own data service, when its data lives there (secret token). */
  dataAccess?: { url: string; token: string; expiresAt: number };
};

export type EigenweltSignInWaitResult = EigenweltSignInPayload | { pending: true };

export type EigenweltManifest = {
  systemOne?: SystemOneConfiguration;
  baseURL: string;
  models: EigenweltManifestModel[];
};

export type EigenweltHubKind =
  | "skill"
  | "workflow"
  | "mcp"
  | "plugin"
  | "integration"
  | "preset"
  | "review_set";

/** One shared item in the firm hub (list view — no payload). */
export type EigenweltHubItem = {
  id: string;
  kind: EigenweltHubKind;
  name: string;
  description: string;
  createdByUserId: string;
  version: number;
  updatedAt: string;
  /** Platform-pinned items sort first (optional; only newer platforms send it). */
  pinned?: boolean;
  /** Sharer identity (for "filter by team member"). */
  createdByName?: string | null;
  createdByEmail?: string | null;
  /** An encrypted key is attached and this caller may copy it. */
  hasSecret?: boolean;
  canAccessSecret?: boolean;
};

/** One item to push in a batch share. `ref` is the LOCAL identifier
 * (skill name, MCP name, or plugin spec/path). */
export type EigenweltHubShareItem = {
  kind: EigenweltHubKind;
  ref: string;
  description?: string;
  /** MCP only: include the configured key (encrypted, allow-scoped). */
  includeSecret?: boolean;
  /** Who may copy the key: "all" or a list of clerk user ids. */
  allow?: "all" | string[];
};

export type EigenweltHubBatchResult = {
  results: Array<{ ref?: string; id?: string; kind?: string; ok: boolean; error?: string; keyIncluded?: boolean }>;
};

export type EigenweltHubItemDetail = EigenweltHubItem & { payload: unknown };

/** Local record of an installed hub item — backs "update available" detection. */
export type EigenweltHubInstall = {
  version: number;
  kind: EigenweltHubKind;
  name: string;
  installedAt: number;
};

export type EigenweltHubInstallMap = Record<string, EigenweltHubInstall>;

// Tasks — the firm's work list as the LegalWork server holds it (task-store.ts
// there). Tasks are local first: every read and write below goes to the
// server's own store, which syncs with the firm's Eigenwelt account when one
// is connected. Nothing here carries a platform credential.
export type LegalworkTaskStatus = "open" | "in_progress" | "done" | "cancelled";
export type LegalworkTaskPriority = 0 | 1 | 2 | 3 | 4;
/** Where a task came from: filed on a LegalWork machine, or arrived at one of
 *  the firm's intake addresses on the platform and pulled down. */
export type LegalworkTaskOrigin = "desktop" | "intake";

export type LegalworkTaskAttachment = {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  /** Whether the bytes are on this machine; an intake attachment is fetched on first open. */
  cached: boolean;
};

export type LegalworkTaskSync = {
  /** The firm the task is synced with; null while it only exists here. */
  orgId: string | null;
  syncedAt: string | null;
  /** A local change is still waiting to reach the platform. */
  pending: boolean;
  error: string | null;
};

export type LegalworkTask = {
  projectId?: string | null;
  id: string;
  origin: LegalworkTaskOrigin;
  title: string;
  description: string;
  status: LegalworkTaskStatus;
  priority: LegalworkTaskPriority;
  tags: string[];
  dueDate: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  createdByUserId: string | null;
  // Intake-only; null on a task filed here.
  endpointId: string | null;
  endpointName: string | null;
  submissionId: string | null;
  assignmentNote: string | null;
  workflowHubItemId: string | null;
  workflowVersion: number | null;
  cloudRunId: string | null;
  lastLocalRunAt: string | null;
  attachments: LegalworkTaskAttachment[];
  createdAt: string;
  updatedAt: string;
  /** Set while the task is in the trash. */
  deletedAt: string | null;
  sync: LegalworkTaskSync;
  /** The sessions on this machine tied to the task, newest first. Local only. */
  sessions: LegalworkTaskSessionLink[];
  /** The agent session that filed the task, when an agent did. */
  createdSession: LegalworkTaskSessionLink | null;
};

/** How a task and a session are tied: the agent filed the task in it, or a
 *  workflow run / plain session was started from the task. */
export type LegalworkTaskSessionKind = "created" | "workflow" | "session";

export type LegalworkTaskSessionLink = {
  sessionId: string;
  workspaceId: string;
  kind: LegalworkTaskSessionKind;
  workflowName: string | null;
  startedAt: string;
};

export type LegalworkTaskMember = {
  userId: string;
  name: string | null;
  email: string | null;
  role: string;
};

export type LegalworkTaskEndpoint = { id: string; name: string };

export type LegalworkTaskListParams = {
  projectId?: string;
  assignee?: string;
  assignees?: string[];
  status?: LegalworkTaskStatus;
  statuses?: LegalworkTaskStatus[];
  endpointId?: string;
  endpointIds?: string[];
  tag?: string;
  tags?: string[];
  sort?: "created" | "updated" | "due" | "priority";
  order?: "asc" | "desc";
  limit?: number;
  cursor?: string;
  /** "only" lists the trash, "include" both; default is the live tasks. */
  deleted?: "only" | "include";
};

export type BackOfficeLinkChanges = { directoryId: string; userId: string; add: string[]; remove: string[] };

export type LegalworkTaskCreate = {
  /** Reuse an ID when retrying an ambiguous create response. */
  id?: string;
  backOfficeLinks?: BackOfficeLinkChanges;
  projectId?: string | null;
  title: string;
  description?: string;
  priority?: LegalworkTaskPriority;
  /** A calendar day (YYYY-MM-DD, the firm's local day) or an ISO timestamp. */
  dueDate?: string | null;
  assigneeUserId?: string | null;
  tags?: string[];
};

export type LegalworkTaskPatch = {
  projectId?: string | null;
  title?: string;
  description?: string;
  status?: LegalworkTaskStatus;
  assigneeUserId?: string | null;
  priority?: LegalworkTaskPriority;
  dueDate?: string | null;
  tags?: string[];
  /** Appended to the task's history; it never replaces triage's note. */
  note?: string;
  noteSource?: LegalworkTaskNoteSource;
  lastLocalRunAt?: string | null;
};

export type LegalworkTaskNoteSource = "member" | "agent";

/** One entry of a task's history, oldest first in the detail response. */
export type LegalworkTaskNote = {
  id: string;
  body: string;
  /** "agent" when an agent wrote it for the author (the LegalWork task tools). */
  source: LegalworkTaskNoteSource;
  /** Null for a note written on a machine that was not signed in at the time. */
  authorUserId: string | null;
  authorName: string | null;
  authorEmail: string | null;
  createdAt: string;
};

/** A title or description a colleague changed in the same words: theirs stayed, `mine` is what this member wrote. */
export type LegalworkTaskTextConflict = { field: "title" | "description"; mine: string; theirs: string; at: string };
export type LegalworkTaskConflictChoice = { field: "title" | "description"; keep: "mine" | "theirs"; note?: string };
export type LegalworkTaskDetail = { task: LegalworkTask; submission: unknown; notes: LegalworkTaskNote[]; conflicts: LegalworkTaskTextConflict[] };

/** Where the local store stands against the platform. */
export type LegalworkTaskSyncStatus = {
  connected: boolean;
  orgId: string | null;
  accountUserId: string | null;
  /** Local writes still waiting to be pushed. */
  pending: number;
  lastSyncAt: number | null;
  error: string | null;
  /** Signed out after a sign-out removed the firm's tasks from this machine. */
  signedOut: boolean;
};

/** Something to announce about a task (the server's task-notifications.ts). */
export type LegalworkTaskNotificationKind = "new" | "assigned" | "due_today" | "overdue" | "conflict";

/**
 * Whose the task is, for the signed-in member: `mine` (assigned to them, or
 * filed by them and not assigned), `unassigned`, or `others`.
 */
export type LegalworkTaskAudience = "mine" | "unassigned" | "others";

export type LegalworkTaskNotification = {
  id: string;
  kind: LegalworkTaskNotificationKind;
  taskId: string;
  /** The task's title when the notification was claimed. */
  title: string;
  origin: LegalworkTaskOrigin;
  dueDate: string | null;
  audience: LegalworkTaskAudience;
  createdAt: string;
};

// The shared WorkspaceWire contract now carries the opencode block; keep the
// historical name as an alias for the many existing imports.
export type LegalworkWorkspaceInfo = WorkspaceInfo;

export type LegalworkWorkspaceList = {
  warnings?: string[];
  items: LegalworkWorkspaceInfo[];
  workspaces?: WorkspaceInfo[];
  activeId?: string | null;
};

export type LegalworkRecorderLiveTranscriptStatus = {
  available: boolean;
  recordingActive: boolean;
  liveTranscriptActive: boolean;
  fileName: string | null;
  error: string | null;
};

export type LegalworkSessionMessage = MessageView;
export type SessionHistoryPage = { olderCursor?: string; newerCursor?: string; count: number; order?: "asc" | "desc" };
export type LegalworkSessionSnapshot = SessionSnapshotView & { historyPage?: SessionHistoryPage };
export type NativeSessionSnapshot = {session:SessionInfo;messages:SessionMessageInfo[];todos:Array<{content:string;status:string;priority?:string;id?:string}>;status:SessionStatus;historyProvenance?:SessionHistoryProvenance;historyPage?:SessionHistoryPage};
function projectSessionSnapshot(snapshot:NativeSessionSnapshot):LegalworkSessionSnapshot {
 const historical=snapshot.historyProvenance ? SessionHistoryProvenanceSchema.parse(snapshot.historyProvenance):undefined;
 return {...snapshot,historyProvenance:historical,session:projectSession(snapshot.session),messages:projectMessages(snapshot.session.id,snapshot.messages,historical?.messages),todos:snapshot.todos.map((todo,index)=>({...todo,id:todo.id ?? `${snapshot.session.id}:todo:${index}`,priority:todo.priority ?? "medium"}))};
}

export type LegalworkPluginItem = {
  spec: string;
  source: "config" | "dir.project" | "dir.global";
  scope: "project" | "global";
  path?: string;
};

export type LegalworkSkillItem = {
  name: string;
  path: string;
  description: string;
  scope: "project" | "global";
  trigger?: string;
  kind?: "workflow";
  workflowType?: "tabular" | "assistant";
  /** From the firm's hub: installed for everyone, or added by the member. Members cannot change it. */
  firm?: "automatic" | "optional";
};

export type LegalworkSkillContent = {
  item: LegalworkSkillItem;
  content: string;
};

/** A file attached to a skill — lives in the skill's own resources/ folder. */
export type LegalworkSkillResourceItem = {
  name: string;
  path: string;
  size: number;
  updatedAt: number;
};

export type LegalworkSkillResourceContent = {
  item: LegalworkSkillResourceItem;
  content: string;
};

export type LegalworkHubSkillItem = {
  name: string;
  description: string;
  trigger?: string;
  source: {
    owner: string;
    repo: string;
    ref: string;
    path: string;
  };
};

export type LegalworkHubRepo = {
  owner?: string;
  repo?: string;
  ref?: string;
};

export type LegalworkWorkspaceFileContent = {
  path: string;
  content: string;
  bytes: number;
  updatedAt: number;
};

export type LegalworkWorkspaceFileWriteResult = {
  ok: boolean;
  path: string;
  bytes: number;
  updatedAt: number;
  revision?: string;
  /** The file had changed since it was loaded, and was merged: `content` is what was written. */
  merged?: boolean;
  content?: string;
};

export type LegalworkWorkspaceFileOperation =
  | { type: "mkdir"; path: string; exclusive?: boolean }
  | { type: "rename"; from: string; to: string; overwrite?: boolean }
  | { type: "delete"; path: string; recursive?: boolean };

export type LegalworkWorkspaceFileDeleteResult = {
  ok: boolean;
  path: string;
  code?: string;
};

export type LegalworkAuthorizedFoldersResponse = {
  folders: string[];
  hiddenCount: number;
  workspaceRoot: string;
};

export type LegalworkAuthorizedFoldersUpdateResponse = {
  folders: string[];
  hiddenCount: number;
  updatedAt: number;
};

export type LegalworkRuntimeConfigMigrationResult = {
  migrated: boolean;
  keys: string[];
  legacyKeys: string[];
  userOpencodeKeys: string[];
  updatedAt: number | null;
  legacyError?: string | null;
};

export type LegalworkRuntimeConfigStatus = {
  runtime: Record<string, unknown>;
  runtimeKeys: string[];
  effectiveRuntime: Record<string, unknown>;
  sources?: {
    projectOpencode: { path: string; exists: boolean; keys: string[]; config: Record<string, unknown> };
    globalOpencode: { path: string; exists: boolean; keys: string[]; config: Record<string, unknown> };
    runtimeDatabase: { keys: string[]; config: Record<string, unknown> };
    injected: { keys: string[]; config: Record<string, unknown> };
  };
  legacyLegalwork: {
    path: string;
    keys: string[];
    error: string | null;
  };
  userOpencode: {
    path: string;
    exists: boolean;
    keys: string[];
    migratableKeys: string[];
  };
};

export type LegalworkCloudPluginInstallResult = {
  item: ImportedPlugin;
};

export type LegalworkCloudPluginsResult = {
  marketplaces: Record<string, ImportedMarketplace>;
  plugins: Record<string, ImportedPlugin>;
};

export type LegalworkClaudePluginComponent = {
  type: "mcp" | "skill" | "command" | "agent";
  name: string;
  description: string | null;
};

export type LegalworkClaudePluginPreview = {
  review?: PluginImportPreview;
  pluginId: string;
  name: string;
  description: string | null;
  version: string | null;
  source: { owner: string; repo: string; ref: string; dir: string | null };
  components: LegalworkClaudePluginComponent[];
  warnings: string[];
};

function arrayBufferToBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

export type LegalworkCommandItem = {
  name: string;
  description?: string;
  template: string;
  agent?: string;
  model?: string | null;
  subtask?: boolean;
  scope: "workspace" | "global";
};

export type LegalworkMcpItem = ConnectorDisplayItem;

/** What a remote MCP server told the server about signing in (see apps/server/src/mcp-probe.ts). */
export type LegalworkMcpProbeResult = {
  url: string;
  reachable: boolean;
  transport: "streamable-http" | "sse" | null;
  auth: "none" | "oauth" | "credentials" | "unknown";
  oauth?: {
    resourceMetadataUrl: string | null;
    authorizationServer: string | null;
    dynamicRegistration: boolean;
    clientIdMetadataDocuments: boolean;
    registrationEndpoint?: string | null;
    scopesSupported?: string[];
  };
  steps: Array<{
    id: "connect" | "resource_metadata" | "authorization_server";
    status: number | null;
    ok: boolean;
    detail?: string;
  }>;
  error?: string;
};

/** Whether the sign-in provider registered LegalWork as an OAuth client (see apps/server/src/mcp-probe.ts). */
export type LegalworkMcpRegisterClientResult =
  | { registered: true; client: { clientId: string; clientSecret?: string }; registrationEndpoint: string; redirectUri?: string }
  | { registered: false; reason: "unsupported" | "refused" | "unreachable"; status: number | null; message: string };

export type LegalworkMcpEngineSync = {
  status: "ok" | "failed";
  at: number;
  failures: Array<{ name: string; status?: number; message?: string }>;
};

export type LegalworkWorkspaceExport = {
  workspaceId: string;
  exportedAt: number;
  opencode?: Record<string, unknown>;
  legalwork?: Record<string, unknown>;
  skills?: Array<{ name: string; description?: string; trigger?: string; content: string }>;
  commands?: Array<{ name: string; description?: string; template?: string }>;
  files?: Array<{ path: string; content: string }>;
};

export type LegalworkWorkspaceImportChange = {
  kind: "opencode" | "legalwork" | "skill" | "command" | "file";
  action: "create" | "update" | "replace" | "delete" | "unchanged";
  label: string;
  path: string;
};

export type LegalworkWorkspaceImportPreview = {
  fingerprint: string;
  summary: {
    total: number;
    create: number;
    update: number;
    replace: number;
    delete: number;
    unchanged: number;
  };
  changes: LegalworkWorkspaceImportChange[];
};

export type LegalworkWorkspaceExportSensitiveMode = "auto" | "include" | "exclude";

export type LegalworkWorkspaceExportWarning = {
  id: string;
  label: string;
  detail: string;
};

export type LegalworkBlueprintSessionsMaterializeResult = {
  ok: boolean;
  created: Array<{ templateId: string; sessionId: string; title: string }>;
  existing: Array<{ templateId: string; sessionId: string }>;
  openSessionId: string | null;
};

export type LegalworkArtifactItem = {
  id: string;
  name?: string;
  path?: string;
  size?: number;
  createdAt?: number;
  updatedAt?: number;
  mime?: string;
};

export type LegalworkArtifactList = {
  items: LegalworkArtifactItem[];
};

export type GoogleWorkspaceAccount = {
  accountId: string | null;
  email: string | null;
  name: string | null;
  picture: string | null;
  sub: string | null;
  scopes?: string[];
  connectedAt?: string | null;
};

export type GoogleWorkspaceAuthStatus = {
  configured: boolean;
  missing: string[];
  customClient: boolean;
  vault: "encrypted" | "plaintext-dev" | "unavailable";
  connected: boolean;
  account: GoogleWorkspaceAccount | null;
  accounts: GoogleWorkspaceAccount[];
  activeAccountId: string | null;
  scopes: string[];
  connectedAt: string | null;
  error: string | null;
  testStatus: string | null;
  smokeTest: {
    driveFileId: string | null;
    driveFileName: string | null;
    gmailDraftId: string | null;
  } | null;
};

export type GoogleWorkspaceConnectStart = {
  flowId: string;
  authUrl: string;
  expiresAt: number;
};

export type GoogleWorkspaceConnectStatus = {
  flowId: string;
  status: "pending" | "connected" | "failed" | "expired";
  expiresAt: number;
  error: string | null;
  googleWorkspace: GoogleWorkspaceAuthStatus | null;
};

export type LegalworkExtensionActionCall = {
  extensionId: string;
  action: string;
  args?: Record<string, unknown>;
  context?: Record<string, unknown>;
};

export type LegalworkExtensionActionResult = {
  ok: boolean;
  extensionId: string;
  action: string;
  result: unknown;
  context?: Record<string, unknown>;
};

export type LegalworkResolvedArtifactTarget = {
  id: string;
  kind: "file" | "url";
  value: string;
  name: string;
  preview: "view" | "browser" | "markdown" | "sheet" | "slides" | "image" | "pdf" | "html" | "text" | "external";
  documentType?: "report" | "dashboard";
  confidence: number;
  reason: string;
  exists?: boolean;
  size?: number;
  updatedAt?: number;
  contentType?: string;
};

export type LegalworkWorkspaceFileStat = {
  ok: boolean;
  path: string;
  exists: boolean;
  /** Stable across workspace aliases and atomic file replacements. */
  fileId?: string;
  kind?: "file" | "dir" | "other";
  size?: number;
  updatedAt?: number;
};

export type LegalworkWorkspaceDirectoryEntry = {
  /** Only present when the server could inspect the directory. */
  empty?: boolean;
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  updatedAt?: number;
};

export type LegalworkWorkspaceDirectoryList = {
  path: string;
  entries: LegalworkWorkspaceDirectoryEntry[];
  truncated: boolean;
};

export type LegalMemoryTreeRoot = {
  source_id: string;
  display_name: string;
  kind: string;
  project_id: string | null;
  status: string;
  files: number;
};

export type LegalMemoryTreeFolder = {
  name: string;
  path: string;
  files: number;
};

export type LegalMemoryTreeFile = {
  source_object_id: string;
  source_id: string;
  name: string;
  path: string;
  mime_type: string | null;
  size_bytes: number | null;
  mtime: string | null;
  document_id: string;
};

export type LegalMemoryTreePage = {
  source_id: string;
  path: string;
  folders: LegalMemoryTreeFolder[];
  files: LegalMemoryTreeFile[];
  pagination: {
    total: number;
    offset: number;
    limit: number;
    returned: number;
    has_more: boolean;
  };
};

export type LegalworkInboxItem = {
  id: string;
  name?: string;
  path?: string;
  size?: number;
  updatedAt?: number;
};

export type LegalworkInboxList = {
  items: LegalworkInboxItem[];
};

export type LegalworkInboxUploadResult = {
  ok: boolean;
  path: string;
  bytes: number;
};

export type LegalworkBrowserPassword = {
  websites: import("@legalwork/types/browser-password-request").ConnectedWebsite[];
  id: string;
  label: string;
  origin: string;
  additionalOrigins?: string[];
  username: string;
  updatedAt: string;
};

export type LegalworkUserEnvItem = {
  key: string;
  updatedAt: number;
  hasValue: boolean;
  value?: string;
};

export type LegalworkActor = {
  type: "remote" | "host";
  clientId?: string;
  tokenHash?: string;
};

export type LegalworkAuditEntry = {
  id: string;
  workspaceId: string;
  actor: LegalworkActor;
  action: string;
  target: string;
  summary: string;
  timestamp: number;
};

export type LegalworkReloadTrigger = {
  type: "skill" | "plugin" | "config" | "mcp" | "agent" | "command";
  name?: string;
  action?: "added" | "removed" | "updated";
  path?: string;
};

export type LegalworkReloadEvent = {
  id: string;
  seq: number;
  workspaceId: string;
  reason: "plugins" | "skills" | "mcp" | "config" | "agents" | "commands";
  trigger?: LegalworkReloadTrigger;
  timestamp: number;
};

export type LegalworkSessionGroupDefinition = {
  id: string;
  label: string;
};

export type LegalworkSessionGroupState = {
  groups: LegalworkSessionGroupDefinition[];
  assignments: Record<string, string>;
};

export type LegalworkSessionGroupEvent = {
  id: string;
  seq: number;
  workspaceId: string;
  type: "session_groups.updated";
  action: "created" | "updated" | "deleted" | "assigned" | "reordered" | "imported";
  groupId?: string;
  sessionId?: string;
  timestamp: number;
};

// Fallback for explicit server-mode URL derivation. Desktop local workers replace this
// with the persisted runtime-discovered port once the host reports it.
export const DEFAULT_LEGALWORK_SERVER_PORT = 8787;

const STORAGE_URL_OVERRIDE = "legalwork.server.urlOverride";
const STORAGE_PORT_OVERRIDE = "legalwork.server.port";
const STORAGE_TOKEN = "legalwork.server.token";
const STORAGE_HOST_AUTH_KEY = "legalwork.server.hostToken";
const STORAGE_REMOTE_ACCESS = "legalwork.server.remoteAccessEnabled";

export function normalizeLegalworkServerUrl(input: string) {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withProtocol = /^https?:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withProtocol.replace(/\/+$/, "");
}

export function isLoopbackLegalworkServerUrl(input: string) {
  const normalized = normalizeLegalworkServerUrl(input) ?? "";
  if (!normalized) return false;
  try {
    const hostname = new URL(normalized).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

export function parseLegalworkWorkspaceIdFromUrl(input: string) {
  const normalized = normalizeLegalworkServerUrl(input) ?? "";
  if (!normalized) return null;

  try {
    const url = new URL(normalized);
    const segments = url.pathname.split("/").filter(Boolean);
    const legacyIndex = segments.indexOf("w");
    if (legacyIndex >= 0 && segments[legacyIndex + 1]) {
      return decodeURIComponent(segments[legacyIndex + 1]);
    }
    const workspaceIndex = segments.indexOf("workspace");
    if (workspaceIndex >= 0 && segments[workspaceIndex + 1]) {
      return decodeURIComponent(segments[workspaceIndex + 1]);
    }
    return null;
  } catch {
    const match = normalized.match(/\/(?:w|workspace)\/([^/?#]+)/);
    if (!match?.[1]) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
}

export function buildLegalworkWorkspaceBaseUrl(hostUrl: string, workspaceId?: string | null) {
  const normalized = normalizeLegalworkServerUrl(hostUrl) ?? "";
  if (!normalized) return null;

  try {
    const url = new URL(normalized);
    const segments = url.pathname.split("/").filter(Boolean);
    const workspaceIndex = segments.indexOf("workspace");
    const legacyIndex = segments.indexOf("w");
    const mountIndex = workspaceIndex >= 0 ? workspaceIndex : legacyIndex;
    if (mountIndex >= 0 && segments[mountIndex + 1]) {
      const prefix = segments.slice(0, mountIndex).join("/");
      url.pathname = `${prefix ? `/${prefix}` : ""}/workspace/${encodeURIComponent(
        decodeURIComponent(segments[mountIndex + 1]),
      )}`;
      return url.toString().replace(/\/+$/, "");
    }

    const id = (workspaceId ?? "").trim();
    if (!id) return url.toString().replace(/\/+$/, "");

    const basePath = url.pathname.replace(/\/+$/, "");
    url.pathname = `${basePath}/workspace/${encodeURIComponent(id)}`;
    return url.toString().replace(/\/+$/, "");
  } catch {
    const id = (workspaceId ?? "").trim();
    if (!id) return normalized;
    return `${normalized.replace(/\/+$/, "")}/workspace/${encodeURIComponent(id)}`;
  }
}

const LEGALWORK_INVITE_PARAM_URL = "ow_url";
const LEGALWORK_INVITE_PARAM_TOKEN = "ow_token";
const LEGALWORK_INVITE_PARAM_STARTUP = "ow_startup";
const LEGALWORK_INVITE_PARAM_AUTO_CONNECT = "ow_auto_connect";

export type LegalworkConnectInvite = {
  url: string;
  token?: string;
  startup?: "server";
  autoConnect?: boolean;
};

export function readLegalworkConnectInviteFromSearch(input: string | URLSearchParams) {
  const search =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input;

  const rawUrl = search.get(LEGALWORK_INVITE_PARAM_URL)?.trim() ?? "";
  const url = normalizeLegalworkServerUrl(rawUrl);
  if (!url) return null;

  const token = search.get(LEGALWORK_INVITE_PARAM_TOKEN)?.trim() ?? "";
  const startupRaw = search.get(LEGALWORK_INVITE_PARAM_STARTUP)?.trim() ?? "";
  const startup = startupRaw === "server" ? "server" : undefined;
  const autoConnect = search.get(LEGALWORK_INVITE_PARAM_AUTO_CONNECT)?.trim() === "1";

  return {
    url,
    token: token || undefined,
    startup,
    autoConnect: autoConnect || undefined,
  } satisfies LegalworkConnectInvite;
}

export function stripLegalworkConnectInviteFromUrl(input: string) {
  try {
    const url = new URL(input);
    url.searchParams.delete(LEGALWORK_INVITE_PARAM_URL);
    url.searchParams.delete(LEGALWORK_INVITE_PARAM_TOKEN);
    url.searchParams.delete(LEGALWORK_INVITE_PARAM_STARTUP);
    url.searchParams.delete(LEGALWORK_INVITE_PARAM_AUTO_CONNECT);
    return url.toString();
  } catch {
    return input;
  }
}

export function readLegalworkServerSettings(): LegalworkServerSettings {
  if (typeof window === "undefined") return {};
  try {
    const urlOverride = normalizeLegalworkServerUrl(
      window.localStorage.getItem(STORAGE_URL_OVERRIDE) ?? "",
    );
    const portRaw = window.localStorage.getItem(STORAGE_PORT_OVERRIDE) ?? "";
    const portOverride = portRaw ? Number(portRaw) : undefined;
    const token = window.localStorage.getItem(STORAGE_TOKEN) ?? undefined;
    const hostToken = window.localStorage.getItem(STORAGE_HOST_AUTH_KEY) ?? undefined;
    return {
      urlOverride: urlOverride ?? undefined,
      portOverride: Number.isNaN(portOverride) ? undefined : portOverride,
      token: token?.trim() || undefined,
      hostToken: hostToken?.trim() || undefined,
      remoteAccessEnabled: false,
    };
  } catch {
    return {};
  }
}

export function writeLegalworkServerSettings(next: LegalworkServerSettings): LegalworkServerSettings {
  if (typeof window === "undefined") return next;
  try {
    const urlOverride = normalizeLegalworkServerUrl(next.urlOverride ?? "");
    const portOverride = typeof next.portOverride === "number" ? next.portOverride : undefined;
    const token = next.token?.trim() || undefined;
    const hostToken = next.hostToken?.trim() || undefined;

    if (urlOverride) {
      window.localStorage.setItem(STORAGE_URL_OVERRIDE, urlOverride);
    } else {
      window.localStorage.removeItem(STORAGE_URL_OVERRIDE);
    }

    if (typeof portOverride === "number" && !Number.isNaN(portOverride)) {
      window.localStorage.setItem(STORAGE_PORT_OVERRIDE, String(portOverride));
    } else {
      window.localStorage.removeItem(STORAGE_PORT_OVERRIDE);
    }

    if (token) {
      window.localStorage.setItem(STORAGE_TOKEN, token);
    } else {
      window.localStorage.removeItem(STORAGE_TOKEN);
    }

    if (hostToken) {
      window.localStorage.setItem(STORAGE_HOST_AUTH_KEY, hostToken);
    } else {
      window.localStorage.removeItem(STORAGE_HOST_AUTH_KEY);
    }

    window.localStorage.removeItem(STORAGE_REMOTE_ACCESS);

    return readLegalworkServerSettings();
  } catch {
    return next;
  }
}

export function hydrateLegalworkServerSettingsFromEnv() {
  if (typeof window === "undefined") return;

  const envUrl = typeof import.meta.env?.VITE_LEGALWORK_URL === "string"
    ? import.meta.env.VITE_LEGALWORK_URL.trim()
    : "";
  const envPort = typeof import.meta.env?.VITE_LEGALWORK_PORT === "string"
    ? import.meta.env.VITE_LEGALWORK_PORT.trim()
    : "";
  const envToken = typeof import.meta.env?.VITE_LEGALWORK_TOKEN === "string"
    ? import.meta.env.VITE_LEGALWORK_TOKEN.trim()
    : "";
  const envHostToken = typeof import.meta.env?.VITE_LEGALWORK_HOST_TOKEN === "string"
    ? import.meta.env.VITE_LEGALWORK_HOST_TOKEN.trim()
    : "";

  if (!envUrl && !envPort && !envToken && !envHostToken) return;

  try {
    const current = readLegalworkServerSettings();
    const next: LegalworkServerSettings = { ...current };
    let changed = false;

    if (!current.urlOverride && envUrl) {
      next.urlOverride = normalizeLegalworkServerUrl(envUrl) ?? undefined;
      changed = true;
    }

    if (!current.portOverride && envPort) {
      const parsed = Number(envPort);
      if (Number.isFinite(parsed) && parsed > 0) {
        next.portOverride = parsed;
        changed = true;
      }
    }

    if (!current.token && envToken) {
      next.token = envToken;
      changed = true;
    }

    if (!current.hostToken && envHostToken) {
      next.hostToken = envHostToken;
      changed = true;
    }

    if (changed) {
      writeLegalworkServerSettings(next);
    }
  } catch {
    // ignore
  }
}

export function clearLegalworkServerSettings() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(STORAGE_URL_OVERRIDE);
    window.localStorage.removeItem(STORAGE_PORT_OVERRIDE);
    window.localStorage.removeItem(STORAGE_TOKEN);
    window.localStorage.removeItem(STORAGE_HOST_AUTH_KEY);
    window.localStorage.removeItem(STORAGE_REMOTE_ACCESS);
  } catch {
    // ignore
  }
}

export class LegalworkServerError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class LegalworkTransportError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

function buildHeaders(
  token?: string,
  hostToken?: string,
  extra?: Record<string, string>,
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (hostToken) {
    headers["X-LegalWork-Host-Token"] = hostToken;
  }
  if (extra) {
    Object.assign(headers, extra);
  }
  return headers;
}

function buildAuthHeaders(token?: string, hostToken?: string, extra?: Record<string, string>) {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (hostToken) {
    headers["X-LegalWork-Host-Token"] = hostToken;
  }
  if (extra) {
    Object.assign(headers, extra);
  }
  return headers;
}

// Use Tauri's fetch when running in the desktop app to avoid CORS issues.
// Stream URLs (SSE) bypass the plugin because its `fetch_read_body` IPC call
// blocks until the body closes — that freezes the webview for infinite bodies.
const LEGALWORK_STREAM_URL_RE = /\/events(\b|\?)|\/event-stream\b|\/stream\b/;

function isStreamUrl(url: string): boolean {
  return LEGALWORK_STREAM_URL_RE.test(url);
}

const resolveFetch = (url?: string) => {
  if (!isDesktopRuntime()) return globalThis.fetch;
  if (url && isStreamUrl(url)) {
    return typeof window !== "undefined" ? window.fetch.bind(window) : globalThis.fetch;
  }
  return desktopFetch;
};

const DEFAULT_LEGALWORK_SERVER_TIMEOUT_MS = 10_000;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// The desktop app keeps this window's console warnings in main.log, which
// support collects. A timeout or an unreachable server never reaches the
// server's own log, so every failed request is reported here.
async function fetchWithTimeout(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Response>;
async function fetchWithTimeout<T>(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number, consume: (response: Response, progress: () => void) => Promise<T>): Promise<T>;
async function fetchWithTimeout<T = Response>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume?: (response: Response, progress: () => void) => Promise<T>,
) {
  const startedAt = Date.now();
  const describe = () => `[legalwork-server] ${init.method ?? "GET"} ${url.split("?")[0]} failed after ${Date.now() - startedAt}ms:`;
  try {
    return await fetchWithDeadline(fetchImpl, url, init, timeoutMs, async (response, progress) => {
      if (!response.ok) {
        const label = describe();
        void response.clone().text().then(
          (body) => console.warn(label, response.status, body.slice(0, 1000)),
          () => console.warn(label, response.status),
        );
      }
      return consume ? consume(response, progress) : response;
    });
  } catch (error) {
    // A caller that cancels on purpose (init.signal) is not a failure.
    if (!init.signal?.aborted) console.warn(describe(), error instanceof Error ? error.message : error);
    throw error;
  }
}

async function fetchWithDeadline(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Response>;
async function fetchWithDeadline<T>(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number, consume: (response: Response, progress: () => void) => Promise<T>): Promise<T>;
async function fetchWithDeadline<T = Response>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume?: (response: Response, progress: () => void) => Promise<T>,
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    const response = await fetchImpl(url, init);
    return consume ? consume(response, () => {}) : response;
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const signal = controller?.signal;
  const initWithSignal = signal ? { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal } : init;

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let progress = () => {};
  const timeoutPromise = new Promise<never>((_, reject) => {
    progress = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        controller?.abort();
        reject(new Error(t("app.request_timed_out")));
      }, timeoutMs);
    };
    progress();
  });

  try {
    return await Promise.race([(async () => {
      const response = await fetchImpl(url, initWithSignal);
      if (consume) { progress(); return consume(response, progress); }
      return response;
    })(), timeoutPromise]);
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error && typeof error.name === "string" ? error.name : "";
    if (init.signal?.aborted) throw error;
    if (name === "AbortError") {
      throw new Error(t("app.request_timed_out"));
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

type JsonReply = { ok: boolean; status: number; statusText: string; text: string };
const pendingJsonReads = new Map<string, Promise<JsonReply>>();

async function readJsonText(response: Response, progress: () => void): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      progress();
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally { reader.releaseLock(); }
}

async function requestJson<T>(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; hostToken?: string; body?: unknown; binaryBody?: Blob; timeoutMs?: number; signal?: AbortSignal; readOnly?: boolean; identifyTransportError?: boolean } = {},
): Promise<T> {
  const url = `${baseUrl}${path}`;
  const method = options.method ?? "GET";
  const readOnly = method === "GET" || options.readOnly === true;
  const workspaceId = /^\/workspace\/([^/?]+)/.exec(path)?.[1];
  const body = options.binaryBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const timeoutMs = options.timeoutMs ?? DEFAULT_LEGALWORK_SERVER_TIMEOUT_MS;
  const fetchImpl = options.binaryBody ? globalThis.fetch.bind(globalThis) : method === "GET" && isDesktopRuntime() ? desktopReadFetch : resolveFetch(url);
  const read = async (): Promise<JsonReply> => {
    if (readOnly && workspaceId) await waitForProjectRemoval(baseUrl, workspaceId, options.signal);
    try {
      const response = await fetchWithTimeout(fetchImpl, url, {
        method, headers: { ...buildHeaders(options.token, options.hostToken), ...(options.binaryBody ? { "Content-Type": "application/octet-stream" } : {}) },
        body, signal: options.signal,
      }, timeoutMs, async (response, progress) => ({ ok: response.ok, status: response.status, statusText: response.statusText, text: await readJsonText(response, progress) }));
      if (!readOnly || !workspaceId || !pendingProjectRemoval(baseUrl, workspaceId)) return response;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (!readOnly || !workspaceId || !pendingProjectRemoval(baseUrl, workspaceId))
        throw options.identifyTransportError ? new LegalworkTransportError(error) : error;
    }
    // An earlier read can return a 404 after the server unregisters the
    // project. Do not publish it as a project error during removal. Retry
    // the read if deletion failed; confirmed deletion cancels it instead.
    await waitForProjectRemoval(baseUrl, workspaceId, options.signal);
    return read();
  };
  // Never share mutations or a caller's cancellation. Only concurrent reads
  // join; there is no result cache, and every caller parses its own value.
  const key = readOnly && !options.signal
    ? JSON.stringify([method, url, options.token, options.hostToken, timeoutMs, body]) : null;
  if (!readOnly) pendingJsonReads.clear();
  let pending = key ? pendingJsonReads.get(key) : undefined;
  if (!pending) {
    pending = read();
    if (key) {
      const own = pending;
      pendingJsonReads.set(key, own);
      void own.finally(() => { if (pendingJsonReads.get(key) === own) pendingJsonReads.delete(key); }).catch(() => {});
    }
  }
  const response = await pending;
  if (!response.ok) {
    let json: unknown;
    try { json = JSON.parse(response.text); } catch { /* Keep the HTTP status for non-JSON failures. */ }
    const payload = json && typeof json === "object" ? json : undefined;
    const code = payload && "code" in payload && typeof payload.code === "string" ? payload.code : "request_failed";
    const message = payload && "message" in payload && typeof payload.message === "string"
      ? payload.message : response.statusText || `HTTP ${response.status}`;
    throw new LegalworkServerError(response.status, code, message, payload && "details" in payload ? payload.details : undefined);
  }
  return (response.text ? JSON.parse(response.text) : null) as T;
}

async function requestStorageUpload(baseUrl: string, path: string, body: Blob | ArrayBuffer, contentType: string, token?: string, hostToken?: string, method = "POST"): Promise<{ ok: true; version: string }> {
  // Send bytes directly: the Electron text IPC fetch bridge cannot carry binary bodies.
  const response = await fetchWithTimeout(globalThis.fetch.bind(globalThis), `${baseUrl}${path}`, {
    method, headers: { ...buildAuthHeaders(token, hostToken), "Content-Type": contentType }, body,
  }, 900_000);
  const payload: unknown = await response.json();
  if (!payload || typeof payload !== "object") throw new Error(t("artifact.save_failed"));
  if (!response.ok) throw new LegalworkServerError(response.status,
    "code" in payload && typeof payload.code === "string" ? payload.code : "request_failed",
    "message" in payload && typeof payload.message === "string" ? payload.message : response.statusText);
  if (!("version" in payload) || typeof payload.version !== "string") throw new Error(t("artifact.save_failed"));
  return { ok: true, version: payload.version };
}

async function requestStorageTransfer(baseUrl: string, path: string, input: StorageTransfer, onProgress: (progress: StorageTransferProgress) => void, token?: string, hostToken?: string): Promise<{ ok: true; path: string }> {
  // Like binary uploads, a POST stream must bypass the desktop text bridge so updates arrive immediately.
  const response = await fetchWithTimeout(globalThis.fetch.bind(globalThis), `${baseUrl}${path}`, {
    method: "POST", headers: { ...buildHeaders(token, hostToken), Accept: "text/event-stream" }, body: JSON.stringify(input),
  }, 30_000);
  if (!response.ok) {
    const payload: unknown = await response.json();
    throw new LegalworkServerError(response.status,
      payload && typeof payload === "object" && "code" in payload && typeof payload.code === "string" ? payload.code : "request_failed",
      payload && typeof payload === "object" && "message" in payload && typeof payload.message === "string" ? payload.message : response.statusText);
  }
  if (!response.body) throw new Error(t("storage.transfer_interrupted"));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let destination: string | null = null;
  const feed = serverSentEvents((data) => {
    const event = storageTransferEventSchema.safeParse(JSON.parse(data));
    if (!event.success) throw new Error(t("storage.transfer_interrupted"));
    const value = event.data;
    if (value.type === "progress") onProgress(value.progress);
    else if (value.type === "result") destination = value.path;
    else throw new LegalworkServerError(value.status, value.code, value.message);
  });
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
      feed(decoder.decode(chunk.value, { stream: true }));
    if (destination === null) throw new Error(t("storage.transfer_interrupted"));
    return { ok: true, path: destination };
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function requestMultipartRaw(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; hostToken?: string; body?: FormData; timeoutMs?: number } = {},
): Promise<{ ok: boolean; status: number; text: string }>{
  const url = `${baseUrl}${path}`;
  const fetchImpl = resolveFetch(url);
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: options.method ?? "POST",
      headers: buildAuthHeaders(options.token, options.hostToken),
      body: options.body,
    },
    options.timeoutMs ?? DEFAULT_LEGALWORK_SERVER_TIMEOUT_MS,
  );
  const text = await response.text();
  return { ok: response.ok, status: response.status, text };
}

async function requestBinary(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; hostToken?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ data: ArrayBuffer; contentType: string | null; filename: string | null; updatedAt: number | null }>{
  const url = `${baseUrl}${path}`;
  const fetchImpl = resolveFetch(url);
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: options.method ?? "GET",
      headers: options.body
        ? buildHeaders(options.token, options.hostToken)
        : buildAuthHeaders(options.token, options.hostToken),
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    },
    options.timeoutMs ?? DEFAULT_LEGALWORK_SERVER_TIMEOUT_MS,
  );

  if (!response.ok) {
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const code = typeof json?.code === "string" ? json.code : "request_failed";
    const message = typeof json?.message === "string" ? json.message : response.statusText;
    throw new LegalworkServerError(response.status, code, message, json?.details);
  }

  const contentType = response.headers.get("content-type");
  const disposition = response.headers.get("content-disposition") ?? "";
  const filenameMatch = disposition.match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i);
  const filenameRaw = filenameMatch?.[1] ?? filenameMatch?.[2] ?? null;
  const filename = filenameRaw ? decodeURIComponent(filenameRaw) : null;
  const updatedAtHeader = response.headers.get("x-legalwork-updated-at");
  const parsedUpdatedAt = updatedAtHeader === null ? null : Number(updatedAtHeader);
  const updatedAt = parsedUpdatedAt !== null && Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : null;
  const data = await response.arrayBuffer();
  return { data, contentType, filename, updatedAt };
}

let legalMemoryClientSequence = 0;
const credentialScopes = new Map<string, string>();

export const LEGALWORK_DRAFT_ACCOUNT_EVENT = "legalwork:draft-account-changed";

function notifyDraftAccountChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(LEGALWORK_DRAFT_ACCOUNT_EVENT));
  try { window.localStorage.setItem(LEGALWORK_DRAFT_ACCOUNT_EVENT, crypto.randomUUID()); } catch { /* window-local notification still applies */ }
}

type LegalworkServerClientOptions = { baseUrl: string; token?: string; hostToken?: string; managedDesktop?: boolean; draftAccount?: string };

export async function resolveLauncherDraftAccount(options: LegalworkServerClientOptions): Promise<string | undefined> {
  try {
    const { account } = await requestJson<{ account: string }>(options.baseUrl.replace(/\/+$/, ""), "/launcher/draft-account", {
      token: options.token, hostToken: options.hostToken, timeoutMs: 3_000,
    });
    if (!/^[a-f0-9]{64}$/.test(account)) throw new Error("The server's draft account is invalid.");
    return account;
  } catch (error) {
    // Older servers do not expose an account fingerprint.
    if (error instanceof LegalworkServerError && error.status === 404) return undefined;
    throw error;
  }
}

export function createLegalworkServerClient(options: LegalworkServerClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const token = options.token;
  const hostToken = options.hostToken;
  // Scope sensitive read caches without placing either credential in a query key.
  const credentialKey = JSON.stringify([token, hostToken]);
  const credentialScope = credentialScopes.get(credentialKey) ?? crypto.randomUUID();
  credentialScopes.set(credentialKey, credentialScope);

  const timeouts = {
    health: 3_000,
    capabilities: 6_000,
    listWorkspaces: 8_000,
    activateWorkspace: 10_000,
    deleteWorkspace: 10_000,
    deleteSession: 12_000,
    sessionRead: 12_000,
    // Listing sessions can bootstrap the engine and install plugin dependencies.
    sessionList: 90_000,
    status: 6_000,
    config: 10_000,
    // Account transitions flush synced changes and publish settings across
    // saved projects. They outlive an ordinary config read and must not be
    // reported as failures while the server is still committing them.
    accountTransition: 180_000,
    // Entitlements can refresh the platform token and publish a changed model
    // catalog before returning. Keep this bounded, but longer than config I/O.
    accountRead: 60_000,
    // Connector creation waits for OAuth discovery and engine registration
    // across local workspaces before it is safe to open sign-in.
    mcpSetup: 90_000,
    workspaceExport: 30_000,
    // A dragged folder is many downloads behind one call.
    legalMemoryFolderExport: 300_000,
    // A big repo is many GitHub downloads behind one call.
    githubSkills: 300_000,
    workspaceImport: 30_000,
    binary: 60_000,
    benchmark: 15_000,
    benchmarkCatalog: 45_000,
  };

  async function applyWorkspaceFileOperations(workspaceId: string, operations: LegalworkWorkspaceFileOperation[]) {
    if (!operations.length) return [];
    const created = await requestJson<{ session: { id: string } }>(
      baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/files/sessions`,
      { token, hostToken, method: "POST", body: { write: true } },
    );
    const sessionPath = `/files/sessions/${encodeURIComponent(created.session.id)}`;
    try {
      const result = await requestJson<{ items: Array<{ ok?: boolean; path?: string; code?: string; message?: string }> }>(
        baseUrl, `${sessionPath}/ops`,
        { token, hostToken, method: "POST", body: { operations }, timeoutMs: 60_000 },
      );
      return result.items;
    } finally {
      await requestJson<{ ok: boolean }>(baseUrl, sessionPath, {
        token, hostToken, method: "DELETE",
      }).catch(() => undefined);
    }
  }

  const legalMemoryClientID = ++legalMemoryClientSequence;
  const permissions = async (workspaceId: string, signal?: AbortSignal) => LegalMemoryPermissionsSchema.parse(await requestJson(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/legalmemory/permissions`, { token, hostToken, signal, timeoutMs: 0 }));
  const replyPermission = (workspaceId: string, body: LegalMemoryPermissionReply, signal?: AbortSignal) => requestJson<{ replied: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/legalmemory/permissions`, { token, hostToken, signal, timeoutMs: 0, method: "POST", body });
  const legalMemoryRequest = async <T>(workspaceId: string, path: string, body: unknown, options?: { signal?: AbortSignal }): Promise<T> => {
    const controller = new AbortController();
    const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const finish = trackLegalMemoryInterfaceRead({ id: `${legalMemoryClientID}:${workspaceId}`, workspaceId,
      permissions: signal => permissions(workspaceId, signal), reply: (input, signal) => replyPermission(workspaceId, input, signal) }, controller);
    try { return await requestJson<T>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/legalmemory/${path}`, { token, hostToken, method: "POST", body, signal, timeoutMs: 0 }); }
    finally { finish(); }
  };

  return {
    /** `app`: the registered app the call comes through; the server journals its writes as that app's. */
    backOffice: (path = "", options: { method?: string; body?: unknown; team?: boolean; timeoutMs?:number; app?: string } = {}) => requestJson<unknown>(baseUrl, `/back-office${path}${path.includes("?") ? "&" : "?"}scope=${options.team === undefined ? "auto" : options.team ? "team" : "local"}${options.app ? `&app=${encodeURIComponent(options.app)}` : ""}`, { token, hostToken, method: options.method, body: options.body, timeoutMs: options.timeoutMs ?? timeouts.binary, identifyTransportError: true }),
    // LegalWork Apps: the registry of the native server (apps/server/src/apps).
    listApps: async () => AppListSchema.parse(await requestJson<unknown>(baseUrl, "/apps", { token, hostToken, timeoutMs: timeouts.config })).apps,
    /** The saved apps and the previews that wait for the member to save them. */
    listAppsAndDrafts: async () => AppListSchema.parse(await requestJson<unknown>(baseUrl, "/apps", { token, hostToken, timeoutMs: timeouts.config })),
    saveAppDraft: async (id: string) => AppSummarySchema.parse((await requestJson<{ app: unknown }>(baseUrl, `/apps/${encodeURIComponent(id)}/save`, { token, hostToken, method: "POST", timeoutMs: timeouts.config })).app),
    /** The member's own name for their app: the saved app and its preview carry it from then on. */
    renameApp: async (id: string, name: string) => AppSummarySchema.parse((await requestJson<{ app: unknown }>(baseUrl, `/apps/${encodeURIComponent(id)}/rename`, { token, hostToken, method: "POST", body: { name }, timeoutMs: timeouts.config })).app),
    discardAppDraft: (id: string) => requestJson<{ ok: boolean }>(baseUrl, `/apps/${encodeURIComponent(id)}/draft`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.config }),
    /** Checks a folder of a project and shows it as a preview. A folder that does not pass comes back as `ok: false` with what to fix. */
    registerApp: async (input: { path: string; workspaceId: string; sessionId?: string }) => AppRegisterResultSchema.parse(await requestJson<unknown>(baseUrl, "/apps/register", { token, hostToken, method: "POST", body: input, timeoutMs: timeouts.binary })),
    appBundle: async (id: string, draft = false) => AppBundleSchema.parse(await requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/bundle${draft ? "?draft=1" : ""}`, { token, hostToken, timeoutMs: timeouts.binary })),
    removeApp: (id: string) => requestJson<{ ok: true }>(baseUrl, `/apps/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.config }),
    reportAppMount: async (id: string, report: AppMountReport) => AppSummarySchema.parse((await requestJson<{ app: unknown }>(baseUrl, `/apps/${encodeURIComponent(id)}/report`, { token, hostToken, method: "POST", body: report, timeoutMs: timeouts.config })).app),
    // What an app's frame asks for through its bridge, besides Back Office records: the app's own routes, which hold it to its app.json.
    appData: (id: string, path: string, options: { method?: string; body?: unknown } = {}) =>
      requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/data${path}`, { token, hostToken, method: options.method, body: options.body, timeoutMs: timeouts.binary, identifyTransportError: true }),
    appLog: async (id: string, input: AppLogInput) => { await requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/log`, { token, hostToken, method: "POST", body: input, timeoutMs: timeouts.config }); },
    firmApps: async () => FirmAppListSchema.parse(await requestJson<unknown>(baseUrl, "/apps/firm", { token, hostToken, timeoutMs: timeouts.accountRead })),
    setFirmAppAdded: async (hubId: string, added: boolean) => FirmAppListSchema.parse(await requestJson<unknown>(baseUrl, `/apps/firm/${encodeURIComponent(hubId)}`, { token, hostToken, method: "POST", body: { added }, timeoutMs: timeouts.accountRead })),
    shareApp: async (id: string, secrets: string[] = []) => AppSummarySchema.parse((await requestJson<{ app: unknown }>(baseUrl, `/apps/${encodeURIComponent(id)}/share`, { token, hostToken, method: "POST", body: { secrets }, timeoutMs: timeouts.accountRead })).app),
    // An app's secrets by name. Values go to the server and never come back.
    appSecrets: async (id: string) => AppSecretListSchema.parse(await requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/secrets`, { token, hostToken, timeoutMs: timeouts.config })),
    setAppSecret: async (id: string, name: string, input: AppSecretInput) =>
      AppSecretListSchema.parse(await requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`, { token, hostToken, method: "PUT", body: input, timeoutMs: timeouts.accountRead })),
    removeAppSecret: async (id: string, name: string) =>
      AppSecretListSchema.parse(await requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.accountRead })),
    shareAppSecret: async (id: string, name: string, shared: boolean) =>
      AppSecretListSchema.parse(await requestJson<unknown>(baseUrl, `/apps/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}/share`, { token, hostToken, method: "POST", body: { shared }, timeoutMs: timeouts.accountRead })),
    unshareApp: async (id: string) => AppSummarySchema.parse((await requestJson<{ app: unknown }>(baseUrl, `/apps/${encodeURIComponent(id)}/share`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.accountRead })).app),
    downloadTimesheetAdjustment: (id: string, scope: string) => requestBinary(baseUrl, `/back-office/timesheet/adjustments/${encodeURIComponent(id)}/document?scope=${encodeURIComponent(scope)}`, { token, hostToken, timeoutMs: timeouts.binary }),
    downloadBackOfficeFile: (recordId: string, fieldId: string, fileId: string, options: { team?: boolean; eventId?: string } = {}) => requestBinary(baseUrl, `/back-office/records/${encodeURIComponent(recordId)}/files/${encodeURIComponent(fieldId)}/${encodeURIComponent(fileId)}?scope=${options.team === undefined ? "auto" : options.team ? "team" : "local"}${options.eventId ? `&eventId=${encodeURIComponent(options.eventId)}` : ""}`, { token, hostToken, timeoutMs: timeouts.binary }),
    uploadBackOfficeFile: (recordId: string, fieldId: string, name: string, data: ArrayBuffer, objectId: string) => requestJson<unknown>(baseUrl, `/back-office/records/${encodeURIComponent(recordId)}/files/${encodeURIComponent(fieldId)}?scope=auto`, { token, hostToken, method: "POST", body: { name, dataBase64: arrayBufferToBase64(data), objectId }, timeoutMs: timeouts.binary }),

    baseUrl,
    token,
    matchesManagedDesktopServer: (runtime: Pick<import("@legalwork/types/desktop-ipc").LegalworkServerInfo, "running" | "baseUrl" | "hostToken" | "instanceId">, instanceId?: string) =>
      Boolean(options.managedDesktop && runtime.running && hostToken && hostToken === runtime.hostToken && runtime.baseUrl &&
        normalizeLegalworkServerUrl(runtime.baseUrl) === baseUrl && instanceId && instanceId === runtime.instanceId),
    draftProfile: JSON.stringify([options.managedDesktop && hostToken ? "managed-desktop" : baseUrl, token ?? "", hostToken ?? "", options.draftAccount ?? ""]),
    credentialScope,
    hasHostAccess: Boolean(hostToken),
    clientRequestAssignments: (params:URLSearchParams, signal?:AbortSignal) =>
      requestJson<import("@legalwork/types/client-requests").RequestAssignmentsPage>(baseUrl,"/client-request-assignments?"+params,{token,hostToken,signal,timeoutMs:timeouts.accountRead}),
    clientRequests: (params: URLSearchParams, signal?: AbortSignal) =>
      requestJson<import("@legalwork/types/client-requests").ClientRequestsPage>(baseUrl, "/client-requests?" + params, { token, hostToken, signal, timeoutMs: 25_000 }),
    clientRequestDetail: (scope: URLSearchParams, server: string, id: string, signal?: AbortSignal) =>
      requestJson<import("@legalwork/types/client-requests").ClientRequestDetail>(baseUrl, requestPath(server, id) + "?" + scope, { token, hostToken, signal }),
    clientRequestFile: (scope: URLSearchParams, server: string, id: string, file: string) =>
      requestJson<import("@legalwork/types/client-requests").RequestAttachment>(baseUrl, requestPath(server, id) + "/files/" + encodeURIComponent(file) + "?" + scope, { token, hostToken, timeoutMs: timeouts.binary }),
    replyToClientRequest: (scope: URLSearchParams, server: string, id: string, text: string, idempotencyKey: string) =>
      requestJson(baseUrl, requestPath(server, id) + "/replies?" + scope, { token, hostToken, method: "POST", body: { text, idempotencyKey } }),
    setClientRequestAssignee: (scope: URLSearchParams, server: string, id: string, assignee: string | null) =>
      requestJson(baseUrl, requestPath(server, id) + "?" + scope, { token, hostToken, method: "PATCH", body: { assignee } }),
    setClientRequestStatus: (scope: URLSearchParams, server: string, id: string, status: import("@legalwork/types/client-requests").RequestStatus) =>
      requestJson(baseUrl, requestPath(server, id) + "?" + scope, { token, hostToken, method: "PATCH", body: { status } }),
    wikiContributions: (wikiId: string) => requestJson<{ items: WikiContribution[]; unavailableProjects: string[] }>(baseUrl, `/wikis/${encodeURIComponent(wikiId)}/suggestions`, { token, hostToken }),
    wikiRevision: (wikiId: string, path: string, revisionId: string) => requestJson<WikiDocument>(baseUrl, `/wikis/${encodeURIComponent(wikiId)}/history/${encodeURIComponent(revisionId)}?path=${encodeURIComponent(path)}`, { token, hostToken }),
    wikiSuggestions: (workspaceId: string) => requestJson<{ items: Omit<WikiSuggestion, "content">[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/wiki-suggestions`, { token, hostToken }),
    wikiSuggestion: (workspaceId: string, id: string) => requestJson<WikiSuggestion>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/wiki-suggestions/${encodeURIComponent(id)}`, { token, hostToken }),
    downloadWikiSuggestionAttachment: (workspaceId: string, id: string, sha256: string, revision: string) => requestBinary(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/wiki-suggestions/${encodeURIComponent(id)}/attachments/${encodeURIComponent(sha256)}?revision=${encodeURIComponent(revision)}`, { token, hostToken, timeoutMs: timeouts.binary }),
    updateWikiSuggestion: (workspaceId: string, id: string, input: WikiSuggestionInput & { revision: string }) => requestJson<WikiSuggestion>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/wiki-suggestions/${encodeURIComponent(id)}`, { token, hostToken, method: "PUT", body: input }),
    reviewWikiSuggestion: (workspaceId: string, id: string, action: "save" | "dismiss", revision: string) => requestJson<WikiSuggestion>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/wiki-suggestions/${encodeURIComponent(id)}/${action}`, { token, hostToken, method: "POST", body: { revision } }),
    wikiProjects: (wikiId: string, sessionId: string) => requestJson<{ items: { id: string; name: string; granted: boolean }[] }>(baseUrl, `/wikis/${encodeURIComponent(wikiId)}/sessions/${encodeURIComponent(sessionId)}/projects`, { token, hostToken }),
    requestWikiProjectAccess: (wikiId: string, sessionId: string, projectId: string) => requestJson<{ granted: boolean }>(baseUrl, `/wikis/${encodeURIComponent(wikiId)}/sessions/${encodeURIComponent(sessionId)}/projects/${encodeURIComponent(projectId)}/access`, { token, hostToken, method: "POST", body: {}, timeoutMs: 900_000 }),
    revokeWikiProjectAccess: (wikiId: string, sessionId: string, projectId: string) => requestJson<{ granted: boolean }>(baseUrl, `/wikis/${encodeURIComponent(wikiId)}/sessions/${encodeURIComponent(sessionId)}/projects/${encodeURIComponent(projectId)}/access`, { token, hostToken, method: "DELETE" }),
    listWikis: () => requestJson<{ items: WikiVault[] }>(baseUrl, "/wikis", { token, hostToken }),
    ensureLegalResearchWiki: (language: "en" | "de", country?: string) => requestJson<{ wiki: WikiRegistration | null; created: boolean; updated?: boolean }>(baseUrl, "/wikis/legal-research/ensure", { token, hostToken, method: "POST", body: { language, ...(country ? { country } : {}) } }),
    wikiTeam: () => requestJson<WikiTeamOverview>(baseUrl, "/wikis/team", { token, hostToken, timeoutMs: 30_000 }),
    joinWiki: (input: { wikiId: string; root?: string }) => requestJson<{ wiki: WikiVault }>(baseUrl, "/wikis/join", { token, hostToken, method: "POST", body: input, timeoutMs: 300_000 }),
    shareWiki: (id: string, input: WikiSharingInput) => requestJson<{ wiki: WikiVault }>(baseUrl, `/wikis/${encodeURIComponent(id)}/share`, { token, hostToken, method: "POST", body: input, timeoutMs: 300_000 }),
    updateWikiSharing: (id: string, input: WikiSharingInput) => requestJson<{ wiki: WikiVault }>(baseUrl, `/wikis/${encodeURIComponent(id)}/share`, { token, hostToken, method: "PATCH", body: input, timeoutMs: 30_000 }),
    stopWikiSharing: (id: string) => requestJson<{ wiki: WikiVault }>(baseUrl, `/wikis/${encodeURIComponent(id)}/share`, { token, hostToken, method: "DELETE", timeoutMs: 30_000 }),
    createWiki: (input: WikiCreateInput) => requestJson<{ wiki: WikiVault; sharingError?: string }>(baseUrl, "/wikis", { token, hostToken, method: "POST", body: input, timeoutMs: 300_000 }),
    wikiSnapshot: (id: string) => requestJson<WikiSnapshot>(baseUrl, `/wikis/${encodeURIComponent(id)}`, { token, hostToken, timeoutMs: 30_000 }),
    viewGenerationEvents: async (workspaceId: string, sessionId: string, onChunk: (chunk: ViewGenerationChunk) => void, signal: AbortSignal) => {
      const response = await (isDesktopRuntime() ? desktopStreamFetch : globalThis.fetch)(`${baseUrl}/workspace/${encodeURIComponent(workspaceId)}/view-generations/${encodeURIComponent(sessionId)}`, {
        headers: buildAuthHeaders(token, hostToken, { Accept: "text/event-stream" }), signal,
      });
      if (!response.ok || !response.body) throw new LegalworkServerError(response.status, "request_failed", response.statusText);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const feed = serverSentEvents(data => {
        try { const chunk = ViewGenerationChunkSchema.safeParse(JSON.parse(data)); if (chunk.success) onChunk(chunk.data); } catch { /* Ignore invalid stream frames. */ }
      });
      try { for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) feed(decoder.decode(chunk.value, { stream: true })); }
      finally { reader.releaseLock(); }
    },
    listViews: (owner: ViewOwner) => requestJson<{ items: ViewSummary[]; issues: ViewIssue[] }>(baseUrl, `/${owner.kind === "wiki" ? "wikis" : "workspace"}/${encodeURIComponent(owner.id)}/ui-views`, { token, hostToken }),
    readView: (owner: ViewOwner, id: string) => requestJson<ViewRecord>(baseUrl, `/${owner.kind === "wiki" ? "wikis" : "workspace"}/${encodeURIComponent(owner.id)}/ui-views/${encodeURIComponent(id)}`, { token, hostToken }),
    createView: (owner: ViewOwner, input: ViewInput, savedFrom?: ViewSaveSource) => requestJson<ViewRecord>(baseUrl, `/${owner.kind === "wiki" ? "wikis" : "workspace"}/${encodeURIComponent(owner.id)}/ui-views${savedFrom ? `?source=${encodeURIComponent(JSON.stringify(savedFrom))}` : ""}`, { token, hostToken, method: "POST", body: input }),
    updateView: (owner: ViewOwner, id: string, input: { baseRevision: string; input: ViewInput }, savedFrom?: ViewSaveSource) => requestJson<ViewRecord>(baseUrl, `/${owner.kind === "wiki" ? "wikis" : "workspace"}/${encodeURIComponent(owner.id)}/ui-views/${encodeURIComponent(id)}${savedFrom ? `?source=${encodeURIComponent(JSON.stringify(savedFrom))}` : ""}`, { token, hostToken, method: "PUT", body: input }),
    queryBackOffice: (query: BackOfficeDataQuery) => requestJson<WikiDataResult>(baseUrl, "/back-office/dashboard-query", { token, hostToken, method: "POST", body: query, readOnly: true }),
    queryWiki: (id: string, query: WikiDataQuery) => requestJson<WikiDataResult>(baseUrl, `/wikis/${encodeURIComponent(id)}/query`, { token, hostToken, method: "POST", body: query, readOnly: true }),
    updateWikiProperties: (id: string, input: { path: string; baseRevision: string; patch: { set: Record<string, string> } }) => requestJson<WikiDocument>(baseUrl, `/wikis/${encodeURIComponent(id)}/properties`, { token, hostToken, method: "PATCH", body: input }),
    wikiFields: (id: string) => requestJson<WikiFields>(baseUrl, `/wikis/${encodeURIComponent(id)}/fields`, { token, hostToken }),
    wikiGraphRevision: (id: string) => requestJson<{ revision: string }>(baseUrl, `/wikis/${encodeURIComponent(id)}/graph/revision`, { token, hostToken, timeoutMs: 120_000 }),
    wikiGraph: (id: string, revision?: string) => requestJson<WikiGraphResponse>(baseUrl, `/wikis/${encodeURIComponent(id)}/graph${revision ? `?revision=${encodeURIComponent(revision)}` : ""}`, { token, hostToken, timeoutMs: 120_000 }),
    wikiEntry: (id: string, path: string) => requestJson<WikiEntry>(baseUrl, `/wikis/${encodeURIComponent(id)}/entry?path=${encodeURIComponent(path)}`, { token, hostToken, timeoutMs: 30_000 }),
    changeWikiEntry: (id: string, input: WikiEntryOperation) => requestJson<{ ok: true }>(baseUrl, `/wikis/${encodeURIComponent(id)}/entries`, { token, hostToken, method: "POST", body: input, timeoutMs: 60_000 }),
    wikiTrash: (id: string) => requestJson<{ items: WikiTrashEntry[] }>(baseUrl, `/wikis/${encodeURIComponent(id)}/trash`, { token, hostToken }),
    updateWiki: (id: string, input: WikiUpdateInput) => requestJson<{ wiki: WikiVault }>(baseUrl, `/wikis/${encodeURIComponent(id)}`, { token, hostToken, method: "PATCH", body: input }),
    deletedWikis: () => requestJson<{ items: DeletedWiki[] }>(baseUrl, "/wikis/deleted", { token, hostToken }),
    archiveWiki: (id: string, removeOnly = false) => requestJson<{ ok: true }>(baseUrl, `/wikis/${encodeURIComponent(id)}/archive`, { token, hostToken, method: "POST", body: { removeOnly }, timeoutMs: 30_000 }),
    restoreWiki: (id: string) => requestJson<{ wiki: WikiVault }>(baseUrl, `/wikis/${encodeURIComponent(id)}/restore-wiki`, { token, hostToken, method: "POST" }),
    forgetWiki: (id: string) => requestJson<{ ok: true }>(baseUrl, `/wikis/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE" }),
    readWikiPage: (id: string, path: string) => requestJson<WikiDocument>(baseUrl, `/wikis/${encodeURIComponent(id)}/page?path=${encodeURIComponent(path)}`, { token, hostToken }),
    writeWikiPage: (id: string, input: { path: string; content: string; baseRevision?: string }) => requestJson<WikiDocument>(baseUrl, `/wikis/${encodeURIComponent(id)}/page`, { token, hostToken, method: "PUT", body: input }),
    deleteWikiPage: (id: string, input: { path: string; baseRevision: string }) => requestJson<{ ok: true }>(baseUrl, `/wikis/${encodeURIComponent(id)}/page`, { token, hostToken, method: "DELETE", body: input }),
    wikiHistory: (id: string, path: string) => requestJson<{ items: WikiRevision[] }>(baseUrl, `/wikis/${encodeURIComponent(id)}/history${path ? `?path=${encodeURIComponent(path)}` : ""}`, { token, hostToken }),
    restoreWikiPage: (id: string, input: { path: string; revisionId: string; baseRevision?: string }) => requestJson<WikiDocument>(baseUrl, `/wikis/${encodeURIComponent(id)}/restore`, { token, hostToken, method: "POST", body: input }),
    uploadWikiAsset: (id: string, path: string, data: ArrayBuffer) => requestJson<{ path: string }>(baseUrl, `/wikis/${encodeURIComponent(id)}/asset`, { token, hostToken, method: "POST", body: { path, dataBase64: arrayBufferToBase64(data) }, timeoutMs: timeouts.binary }),
    downloadWikiAsset: (id: string, path: string) => requestBinary(baseUrl, `/wikis/${encodeURIComponent(id)}/asset?path=${encodeURIComponent(path)}`, { token, hostToken, timeoutMs: timeouts.binary }),
    syncWiki: (id: string) => requestJson<WikiSyncStatus>(baseUrl, `/wikis/${encodeURIComponent(id)}/sync`, { token, hostToken, method: "POST", timeoutMs: 300_000 }),
    searchWiki: (id: string, query: string, type?: string, signal?: AbortSignal) => requestJson<{ items: WikiPage[] }>(baseUrl, `/wikis/${encodeURIComponent(id)}/search?q=${encodeURIComponent(query)}${type ? `&type=${encodeURIComponent(type)}` : ""}`, { token, hostToken, signal }),
    health: () =>
      requestJson<{ ok: boolean; version: string; uptimeMs: number; engine?: { status: "starting" | "migrating" | "ready" | "error" } }>(baseUrl, "/health", { token, hostToken, timeoutMs: timeouts.health }),
    migrationProgress: () => requestJson<MigrationProgressResponse>(baseUrl, "/migration/progress", { token, hostToken, timeoutMs: timeouts.health }),
    runtimeVersions: () =>
      requestJson<LegalworkRuntimeSnapshot>(baseUrl, "/runtime/versions", { token, hostToken, timeoutMs: timeouts.status }),
    status: () => requestJson<LegalworkServerDiagnostics>(baseUrl, "/status", { token, hostToken, timeoutMs: timeouts.status }),
    // Sync analytics consent and our per-launch distinct id; the server
    // answers with the id now in force (in-memory) for the caller to adopt.
    setAnalyticsIdentity: (payload: { analyticsEnabled: boolean; distinctId: string }) =>
      requestJson<{ ok: boolean; distinctId?: string }>(baseUrl, "/analytics/identity", {
        token,
        hostToken,
        method: "PUT",
        body: payload,
        timeoutMs: timeouts.status,
      }),
    getModelCatalogSettings: () =>
      requestJson<{ onlineUpdatesEnabled: boolean }>(baseUrl, "/model-catalog/settings", { token, hostToken, timeoutMs: timeouts.config }),
    setModelCatalogSettings: (onlineUpdatesEnabled: boolean) =>
      requestJson<{ onlineUpdatesEnabled: boolean }>(baseUrl, "/model-catalog/settings", {
        token, hostToken, method: "PUT", body: { onlineUpdatesEnabled }, timeoutMs: timeouts.config,
      }),
    getPersonalization: () =>
      requestJson<{ settings: LegalworkPersonalizationSettings }>(baseUrl, "/personalization", {
        token,
        hostToken,
        timeoutMs: timeouts.config,
      }),
    activityProfile: () => requestJson<{ profileId: string; directoryId: string; scope: string; user: string; principal: string; enabled: boolean; workspaceActivity: boolean; desktopActivity?: boolean }>(baseUrl, "/private-timesheet/activity", {token,hostToken}),
    recordDesktopTimeActivity: (context: { profileId: string; scope: string; principal: string; user: string }, sample: DesktopActivitySample, signal?: AbortSignal) =>
      requestJson<{ ok: boolean }>(baseUrl, "/private-timesheet/desktop-activity?" + new URLSearchParams(context), {
        token, hostToken, method: "POST", body: sample, signal,
      }),
    workdayAppActivity: (profileId: string, date: string, zone: string, signal?: AbortSignal) =>
      requestJson<(CaptureProposal & { projectName?: string })[]>(baseUrl, "/private-timesheet/activity?" + new URLSearchParams({ profileId, date, zone }), { token, hostToken, signal }),
    observeActivity: (profileId:string, observations: {projectId:string|null;stream:string;kind:"foreground"|"passive"|"agent"|"window";title?:string;surface?:"chat"|"document"|"view";sessionId?:string;watching?:boolean;agentVisibility?:"foreground"|"background";start:number;end:number}[]) =>
      requestJson<{ok:boolean}>(baseUrl, "/private-timesheet/activity", {token,hostToken,method:"POST",body:{profileId, observations}}),
    privateStopwatch: (action?: StopwatchAction, profileId?: string, includeMatters = false) =>
      requestJson<StopwatchState>(baseUrl, "/private-timesheet/stopwatch" + (profileId || includeMatters ? "?" + new URLSearchParams({ ...(profileId ? { profileId } : {}), ...(includeMatters ? { includeMatters: "1" } : {}) }) : ""), {
        token, hostToken, method: action ? "POST" : "GET", body: action,
      }),
    privateTimeConversation: (profileId: string, signal?: AbortSignal) =>
      requestJson<{ workspace: LegalworkWorkspaceInfo; day: { sessionId: string; date: string } }>(baseUrl,
        "/private-timesheet/conversation?" + new URLSearchParams({ profileId }), { token, hostToken, method: "POST", signal, timeoutMs: 90_000 }),
    privateTimeHistory: (profileId: string, before?: string, limit = 1, after?: string) =>
      requestJson<{ days: { date: string; sessionId: string }[]; nextBefore: string | null }>(baseUrl,
        "/private-timesheet/conversation?" + new URLSearchParams({ profileId, limit: String(limit), ...(before && { before }), ...(after && { after }) }), { token, hostToken }),
    privateWorkdayOriginal: (digest: string, context: {scope:string;user:string;principal:string;profileId?:string}) =>
      requestJson<Pick<CaptureProposal,"date"|"activity"|"narrative"|"workedMinutes"|"estimatedMinutes"|"digest">>(baseUrl,
        "/private-timesheet/original/"+encodeURIComponent(digest)+"?"+new URLSearchParams(context),{token,hostToken}),
    privateWorkday: (context: {date:string;user:string;principal:string;scope:string;profileId?:string}, action?: CaptureAction, signal?: AbortSignal) =>
      requestJson<CaptureState>(baseUrl, "/private-timesheet/workday?" + new URLSearchParams(context), {
        token, hostToken, method: action ? "POST" : "GET", body: action, signal, timeoutMs: 180_000,
      }),
    privateGuidelineText: (context: {date:string;user:string;principal:string;scope:string;profileId?:string}, file: Blob, signal: AbortSignal) =>
      requestJson<{ text: string; textlessPages: number[] }>(baseUrl,
        "/private-timesheet/workday?" + new URLSearchParams({ ...context, preview: "guideline-pdf" }), {
          token, hostToken, method: "POST", binaryBody: file, signal, timeoutMs: 360_000,
        }),
    privateGuidelineRules: (context: {date:string;user:string;principal:string;scope:string;profileId?:string}, text: string, model: WorkdayModel | undefined, signal: AbortSignal) =>
      requestJson<GuidelineRuleSuggestions>(baseUrl,
        "/private-timesheet/workday?" + new URLSearchParams({ ...context, preview: "guideline-rules" }), {
          token, hostToken, method: "POST", body: { text, model }, signal, timeoutMs: 180_000,
        }),
    getOcrSettings: () => requestJson<OcrSettingsView>(baseUrl, "/ocr/settings", { token, hostToken, timeoutMs: timeouts.config }),
    setOcrAutoDownload: (enabled: boolean) => requestJson<OcrSettingsView>(baseUrl, "/ocr/auto-download", { token, hostToken, method: "PUT", body: { enabled }, timeoutMs: timeouts.config }),
    setDefaultOcrEngine: (engineId: string) => requestJson<OcrSettingsView>(baseUrl, "/ocr/default", { token, hostToken, method: "PUT", body: { engineId }, timeoutMs: timeouts.config }),
    saveOcrServer: (input: OcrServerInput, id?: string) => requestJson<OcrSettingsView>(baseUrl, id ? `/ocr/servers/${encodeURIComponent(id)}` : "/ocr/servers", { token, hostToken, method: id ? "PUT" : "POST", body: input, timeoutMs: timeouts.config }),
    setOcrMemberKey: (id: string, apiKey: string | null) => requestJson<OcrSettingsView>(baseUrl, `/ocr/firm-engines/${encodeURIComponent(id)}/key`, { token, hostToken, method: "PUT", body: { apiKey }, timeoutMs: timeouts.config }),
    removeOcrServer: (id: string) => requestJson<OcrSettingsView>(baseUrl, `/ocr/servers/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.config }),
    installOcrEngine: (id: string) => requestJson<OcrSettingsView>(baseUrl, `/ocr/engines/${encodeURIComponent(id)}/install`, { token, hostToken, method: "POST", timeoutMs: timeouts.config }),
    cancelOcrInstall: () => requestJson<OcrSettingsView>(baseUrl, "/ocr/install", { token, hostToken, method: "DELETE", timeoutMs: timeouts.config }),
    testOcrEngine: (id: string) => requestJson<{ ok: boolean }>(baseUrl, `/ocr/engines/${encodeURIComponent(id)}/test`, { token, hostToken, method: "POST", timeoutMs: 130_000 }),
    getProjectPersonalization: (workspaceId: string) =>
      requestJson<{ customInstructions: string; revision: number }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/personalization`, {
        token,
        hostToken,
        timeoutMs: timeouts.config,
      }),
    setProjectPersonalization: (workspaceId: string, customInstructions: string, revision: number) =>
      requestJson<{ customInstructions: string; revision: number }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/personalization`, {
        token,
        hostToken,
        method: "PUT",
        body: { customInstructions, revision },
        timeoutMs: timeouts.config,
      }),
    setPersonalization: (settings: LegalworkPersonalizationSettings) =>
      requestJson<{ settings: LegalworkPersonalizationSettings; updatedAt: number }>(baseUrl, "/personalization", {
        token,
        hostToken,
        method: "PUT",
        body: settings,
        timeoutMs: timeouts.config,
      }),
    deleteLocalMemories: () =>
      requestJson<{ ok: boolean; deletedDirectories: number }>(baseUrl, "/personalization/memories", {
        token,
        hostToken,
        method: "DELETE",
        body: { confirm: true },
        timeoutMs: timeouts.config,
      }),
    capabilities: () => requestJson<LegalworkServerCapabilities>(baseUrl, "/capabilities", { token, hostToken, timeoutMs: timeouts.capabilities }),
    connectorSettings: (id: string) => requestJson<ConnectorWriteSetting>(baseUrl, `/connectors/${encodeURIComponent(id)}/settings`, { token, hostToken, timeoutMs: timeouts.config }),
    connectorSavedStatus: (id?: string) => requestJson<ConnectorStatus>(baseUrl, id ? `/connectors/${encodeURIComponent(id)}/saved` : "/connectors/saved", { token, hostToken, timeoutMs: timeouts.status }),
    setConnectorSettings: (id: string, writeAccess: boolean) => requestJson<ConnectorWriteSetting>(baseUrl, `/connectors/${encodeURIComponent(id)}/settings`, { token, hostToken, method: "PUT", body: { writeAccess }, timeoutMs: timeouts.config }),
    connectorStatus: (id?: string, forceRefresh = false) => requestJson<ConnectorStatus>(baseUrl, id ? `/connectors/${encodeURIComponent(id)}${forceRefresh ? "?refresh=true" : ""}` : "/connectors", { token, hostToken, timeoutMs: 120_000 }),
    connectorStorageLocations: (id: string, connectionId: string, kind: "sites" | "drives", options?: { siteId?: string; pageToken?: string; query?: string }) => requestJson<{ sites?: { id: string; displayName?: string; webUrl?: string }[]; drives?: { id: string; name?: string; webUrl?: string }[]; nextPageToken?: string | null }>(baseUrl, `/connectors/${encodeURIComponent(id)}/storage-locations?${new URLSearchParams({ connectionId, kind, ...options })}`, { token, hostToken, timeoutMs: timeouts.status }),
    connectorActivation: (id: string, connectionId: string, active: boolean) => requestJson<{ active: boolean }>(baseUrl, `/connectors/${encodeURIComponent(id)}/activation`, { token, hostToken, method: "PUT", body: { connectionId, active } }),
    connectorConnect: (id: string, connectionId?: string, method?: "nango" | "custom") => requestJson<ConnectorConnect>(baseUrl, `/connectors/${encodeURIComponent(id)}/connect`, { token, hostToken, method: "POST", body: { ...(method ? { method } : {}), ...(connectionId ? { connectionId } : {}) }, timeoutMs: 60_000 }),
    connectorOAuthClient: (id: string) => requestJson<ConnectorOAuthClient>(baseUrl, `/connectors/${encodeURIComponent(id)}/oauth-client`, { token, hostToken, timeoutMs: timeouts.status }),
    connectorSaveOAuthClient: (id: string, details: ConnectorOAuthClientInput) => requestJson<ConnectorOAuthClient>(baseUrl, `/connectors/${encodeURIComponent(id)}/oauth-client`, { token, hostToken, method: "PUT", body: details, timeoutMs: timeouts.status }),
    connectorRemoveOAuthClient: (id: string) => requestJson<ConnectorOAuthClient>(baseUrl, `/connectors/${encodeURIComponent(id)}/oauth-client`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.status }),
    connectorFlowStatus: (flowId: string) => requestJson<ConnectorFlow>(baseUrl, `/connectors/flows/${encodeURIComponent(flowId)}`, { token, hostToken, timeoutMs: 60_000 }),
    connectorCancelFlow: (flowId: string) => requestJson<{ ok: true }>(baseUrl, `/connectors/flows/${encodeURIComponent(flowId)}`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.status }),
    connectorDisconnect: (id: string, connectionId: string) => requestJson<ConnectorStatus>(baseUrl, `/connectors/${encodeURIComponent(id)}/connections/${encodeURIComponent(connectionId)}`, { token, hostToken, method: "DELETE", timeoutMs: 60_000 }),
    connectorTest: (id: string, connectionId: string) => requestJson<{ ok: boolean }>(baseUrl, `/connectors/${encodeURIComponent(id)}/connections/${encodeURIComponent(connectionId)}/test`, { token, hostToken, method: "POST", timeoutMs: 120_000 }),
    canApprove: Boolean(hostToken),
    pendingHostApprovals: () => requestJson<{ items: import("@legalwork/types/desktop-ipc").HostApprovalRequest[] }>(baseUrl, "/approvals", { token, hostToken, timeoutMs: timeouts.status }),
    replyHostApproval: (request: import("@legalwork/types/desktop-ipc").HostApprovalRequest, reply: "allow" | "deny" | "always") =>
      requestJson<{ ok: true; allowed: boolean }>(baseUrl, `/approvals/${encodeURIComponent(request.id)}`, {
        token, hostToken, method: "POST", body: { reply, workspaceId: request.workspaceId, sessionID: request.sessionID }, timeoutMs: timeouts.config,
      }),
    sandboxStatus: () => requestJson<{ enabled: boolean; supported: boolean; backend: string; policy: { mode: "enforced" | "default"; locked: boolean; orgName: string | null } | null; available: boolean | null; reason?: string; networkMode: "allow" | "block" | "approve"; sync: "local" | "syncing" | "synced" | "pending" | "conflict" }>(baseUrl, "/sandbox/status", { token, hostToken, timeoutMs: 15_000 }),
    setSandboxSettings: (settings: { enabled: boolean; networkMode: "allow" | "block" | "approve" }) => requestJson<unknown>(baseUrl, "/sandbox/settings", { token, hostToken, method: "PATCH", body: settings, timeoutMs: timeouts.config }),
    setSandboxNetworkMode: (mode: "allow" | "block" | "approve") => requestJson<{ networkMode: "allow" | "block" | "approve" }>(baseUrl, "/sandbox/network", { token, hostToken, method: "PATCH", body: { mode }, timeoutMs: timeouts.config }),
    sessionSandbox: (workspace: string, session: string) => requestJson<{ enabled: boolean; supported: boolean; networkMode: "allow" | "block" | "approve"; source: "application" | "session" | "parent" | "organization"; policy: { mode: "enforced" | "default"; locked: boolean; orgName: string | null } | null; application: { enabled: boolean; networkMode: "allow" | "block" | "approve" } }>(baseUrl, `/workspace/${encodeURIComponent(workspace)}/sandbox/session/${encodeURIComponent(session)}`, { token, hostToken, timeoutMs: timeouts.status }),
    setSessionSandbox: (workspace: string, session: string, settings: { enabled: boolean; networkMode: "allow" | "block" | "approve" } | null) => requestJson<unknown>(baseUrl, `/workspace/${encodeURIComponent(workspace)}/sandbox/session/${encodeURIComponent(session)}`, { token, hostToken, method: "PATCH", body: { settings }, timeoutMs: timeouts.config }),
    prepareSandbox: () => requestJson<{ ready: boolean }>(baseUrl, "/sandbox/prepare", { token, hostToken, method: "POST", timeoutMs: 660_000 }),
    risStatus: () => requestJson<RisIntegrationStatus>(baseUrl, "/integrations/ris", { token, hostToken, timeoutMs: timeouts.status }),
    risSaveSettings: (enabled: boolean) => requestJson<RisIntegrationStatus>(baseUrl, "/integrations/ris", { token, hostToken, method: "PUT", body: { enabled }, timeoutMs: timeouts.status }),
    risTestConnection: () => requestJson<{ ok: boolean; checkedAt: string }>(baseUrl, "/integrations/ris/test", { token, hostToken, method: "POST", timeoutMs: 60_000 }),
    googleWorkspaceStatus: () => requestJson<GoogleWorkspaceAuthStatus>(baseUrl, "/experimental/google-workspace/status", { token, hostToken, timeoutMs: timeouts.status }),
    googleWorkspaceConnectStart: (options?: { gmailRead?: boolean; features?: string[] }) => requestJson<GoogleWorkspaceConnectStart>(baseUrl, "/experimental/google-workspace/connect/start", { token, hostToken, method: "POST", body: { gmailRead: options?.gmailRead === true, features: options?.features ?? [] }, timeoutMs: timeouts.status }),
    googleWorkspaceConnectStatus: (flowId: string) => requestJson<GoogleWorkspaceConnectStatus>(baseUrl, `/experimental/google-workspace/connect/status/${encodeURIComponent(flowId)}`, { token, hostToken, timeoutMs: timeouts.status }),
    googleWorkspaceDisconnect: (accountId?: string | null) => requestJson<GoogleWorkspaceAuthStatus>(baseUrl, "/experimental/google-workspace/disconnect", { token, hostToken, method: "POST", body: accountId ? { accountId } : {}, timeoutMs: timeouts.status }),
    googleWorkspaceSetActiveAccount: (accountId: string) => requestJson<GoogleWorkspaceAuthStatus>(baseUrl, "/experimental/google-workspace/active-account", { token, hostToken, method: "POST", body: { accountId }, timeoutMs: timeouts.status }),
    googleWorkspaceTestConnection: () => requestJson<GoogleWorkspaceAuthStatus>(baseUrl, "/experimental/google-workspace/test", { token, hostToken, method: "POST", timeoutMs: 60_000 }),
    googleWorkspaceRunScopeSmokeTest: () => requestJson<GoogleWorkspaceAuthStatus>(baseUrl, "/experimental/google-workspace/smoke-test", { token, hostToken, method: "POST", timeoutMs: 120_000 }),
    callExtensionAction: (payload: LegalworkExtensionActionCall) =>
      requestJson<LegalworkExtensionActionResult>(baseUrl, "/experimental/extensions/call", {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.binary,
      }),
    dispatchSession: (workspaceId: string, sessionId: string, input: SessionDispatch, options?: { signal?: AbortSignal }) =>
      requestJson<SessionDispatchReceipt>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/dispatch`,
        { token, hostToken, method: "POST", body: input, signal: options?.signal, timeoutMs: input.waitForCompletion ? 0 : timeouts.binary }),
    sessionMessageQueue: async (workspaceId: string, sessionId: string, previous?: SessionQueue): Promise<SessionQueue> => {
      const queue = await requestJson<SessionQueue | null>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/queue${previous ? `?revision=${previous.revision}` : ""}`, { token, hostToken, timeoutMs: timeouts.sessionRead });
      if (queue) return queue;
      if (previous) return previous;
      throw new Error("Missing message queue response.");
    },
    updateSessionMessageQueue: (workspaceId: string, sessionId: string, action: QueueAction) => requestJson<SessionQueue>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/queue`, { token, hostToken, method: "POST", body: action, timeoutMs: timeouts.binary }),
    listWorkspaces: () => requestJson<LegalworkWorkspaceList>(baseUrl, "/workspaces", { token, hostToken, timeoutMs: timeouts.listWorkspaces }),
    getRecorderLiveTranscript: (workspaceId: string) =>
      requestJson<LegalworkRecorderLiveTranscriptStatus>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/recorder/live-transcript`,
        { token, hostToken, timeoutMs: timeouts.status },
      ),
    setRecorderLiveTranscript: (workspaceId: string, enabled: boolean) =>
      requestJson<LegalworkRecorderLiveTranscriptStatus>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/recorder/live-transcript`,
        { token, hostToken, method: "POST", body: { enabled }, timeoutMs: timeouts.status },
      ),
    getProjectDefaults: () => requestJson<{ folderPath: string }>(baseUrl, "/workspaces/project-defaults", { token, hostToken }),
    getProjectContents: (workspaceId: string, input: { kind?: ProjectContentKind; path?: string; cursor?: string; limit?: number } = {}) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value));
      return requestJson<ProjectContents>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/contents?${query}`, { token, hostToken });
    },
    listReviews: (workspaceId: string) => requestJson<{ reviews: ReviewSummary[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews`, { token, hostToken }),
    getReview: async (workspaceId: string, reviewId: string, previous?: SavedReview) => {
      const path = `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}`;
      const update = await requestJson<ReviewUpdate>(baseUrl, `${path}/updates${previous ? `?revision=${previous.revision}` : ""}`, { token, hostToken });
      return applyReviewUpdate(previous, update) ?? requestJson<SavedReview>(baseUrl, path, { token, hostToken });
    },
    getJevSearchProgress: (workspaceId: string, jobId: string) => requestJson<JevSearchProgress>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/corpus/${encodeURIComponent(jobId)}`, { token, hostToken }),
    getJevSearchResults: (workspaceId: string, jobId: string, answer: string, offset = 0) => requestJson<JevSearchResults>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/corpus/${encodeURIComponent(jobId)}/results?${new URLSearchParams({ answer, offset: String(offset) })}`, { token, hostToken }),
    queryReviewRows: (workspaceId: string, reviewId: string, input: Omit<QueryReviewResults, "cursor" | "limit" | "view">) => requestJson<{ revision: number; documentIds: string[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/rows/query`, { token, hostToken, method: "POST", body: input, readOnly: true }),
    deleteReview: (workspaceId: string, reviewId: string, revision: number) => requestJson<{ ok: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}`, { token, hostToken, method: "DELETE", body: { revision } }),
    createReview: (workspaceId: string, input: CreateReview) => requestJson<SavedReview>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews`, { token, hostToken, method: "POST", body: input }),
    editReview: (workspaceId: string, reviewId: string, input: EditReview) => requestJson<SavedReview>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}`, { token, hostToken, method: "PATCH", body: input }),
    getReviewSession: (workspaceId: string, reviewId: string) => requestJson<{ sessionId: string | null }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/session`, { token, hostToken }),
    openReviewSession: (workspaceId: string, reviewId: string) => requestJson<{ sessionId: string; prefill: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/session`, { token, hostToken, method: "POST" }),
    startReview: (workspaceId: string, reviewId: string, input: RunReview) => requestJson<SavedReview>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/start`, { token, hostToken, method: "POST", body: input }),
    cancelReview: (workspaceId: string, reviewId: string) => requestJson<SavedReview>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/cancel`, { token, hostToken, method: "POST" }),
    reviewCapabilities: (workspaceId: string, reviewId?: string) => requestJson<ReviewCapabilities>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews${reviewId ? `/${encodeURIComponent(reviewId)}` : ""}/settings`, { token, hostToken }),
    saveReviewSettings: (workspaceId: string, settings: ReviewSettings, review?: Pick<SavedReview, "id" | "revision">) => requestJson<ReviewSettings | SavedReview>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews${review ? `/${encodeURIComponent(review.id)}` : ""}/settings`, { token, hostToken, method: "PUT", body: review ? { settings, revision: review.revision } : settings }),
    resetReviewDefaults: (workspaceId: string) => requestJson<ReviewCapabilities>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/settings`, { token, hostToken, method: "DELETE" }),
    reviewLibrary: (workspaceId: string, language: "en" | "de") => requestJson<{ entries: ReviewLibraryEntry[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/library?language=${language}`, { token, hostToken }),
    saveReviewLibrary: (workspaceId: string, input: SaveReviewLibrary) => requestJson<ReviewLibraryEntry>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/library`, { token, hostToken, method: "POST", body: input }),
    removeReviewLibrary: (workspaceId: string, id: string) => requestJson<{ ok: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/library/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE" }),
    reviewCitationPage: (workspaceId: string, citation: ReviewSourceReference, page?: number) => requestJson<ReviewSourcePage>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(citation.reviewId)}/source/${encodeURIComponent(citation.documentId)}/${encodeURIComponent(citation.columnKey)}/${citation.citationIndex}?completedAt=${citation.completedAt}${page === undefined ? "" : `&page=${encodeURIComponent(page)}`}`, { token, hostToken }),
    reviewRecognitionPage: (workspaceId: string, reviewId: string, documentId: string, page?: number) => requestJson<ReviewRecognitionPage>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/recognition/${encodeURIComponent(documentId)}${page === undefined ? "" : `?page=${encodeURIComponent(page)}`}`, { token, hostToken }),
    reviewSource: (workspaceId: string, reviewId: string, documentId: string, sourceHash?: string) => requestJson<{ path: string; sourceHash: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/reviews/${encodeURIComponent(reviewId)}/source/${encodeURIComponent(documentId)}${sourceHash ? `?sourceHash=${encodeURIComponent(sourceHash)}` : ""}`, { token, hostToken }),
    getProjectTemplates: () => requestJson<ProjectTemplateCatalog>(baseUrl, "/workspaces/project-templates", { token, hostToken }),
    saveProjectTemplates: (catalog: ProjectTemplateCatalog) => requestJson<ProjectTemplateCatalog>(baseUrl, "/workspaces/project-templates", { token, hostToken, method: "PUT", body: catalog }),
    getProjectDetails: (workspaceId: string) => requestJson<ProjectDetails>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project`, { token, hostToken }),
    updateProjectDetails: (workspaceId: string, payload: { revision: number; fields: ProjectField[] }) =>
      requestJson<ProjectDetails>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project`, { token, hostToken, method: "PATCH", body: payload }),
    createLocalWorkspace: (payload: { folderPath?: string; folderMode?: "default" | "selected"; name: string; preset: string; templateId?: string | null; templateLanguage?: "en" | "de"; projectFields?: ProjectField[]; matters?: ProjectRecordReference; remoteFolders?: RemoteFolderSelection[]; initializeFromFolders?: boolean; fromRemoteFolder?: boolean ; localFolders?: string[]; folders?: ProjectFolderInput[] }) =>
      requestJson<WorkspaceList>(baseUrl, "/workspaces/local", {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: payload.remoteFolders?.length ? 180_000 : timeouts.activateWorkspace,
      }),
    // Long timeout: the server shows a native dialog and waits for the human.
    pickWorkspaceFolder: (payload?: { title?: string; defaultPath?: string; returnFocusTo?: string }) =>
      requestJson<{ supported: boolean; path: string | null }>(baseUrl, "/workspaces/pick-folder", {
        token,
        hostToken,
        method: "POST",
        body: payload ?? {},
        timeoutMs: 300_000,
      }),
    updateWorkspaceDisplayName: (workspaceId: string, displayName: string | null) =>
      requestJson<WorkspaceList>(baseUrl, `/workspaces/${encodeURIComponent(workspaceId)}/display-name`, {
        token,
        hostToken,
        method: "PATCH",
        body: { displayName },
        timeoutMs: timeouts.activateWorkspace,
      }),
    activateWorkspace: (workspaceId: string, options?: { persist?: boolean }) => {
      const query = options?.persist ? "?persist=true" : "";
      return requestJson<{ activeId: string; workspace: LegalworkWorkspaceInfo; persisted: boolean }>(
        baseUrl,
        `/workspaces/${encodeURIComponent(workspaceId)}/activate${query}`,
        { token, hostToken, method: "POST", timeoutMs: timeouts.activateWorkspace },
      );
    },
    deleteWorkspace: (workspaceId: string) =>
      requestJson<{ ok: boolean; deleted: boolean; persisted: boolean; activeId: string | null; items: LegalworkWorkspaceInfo[]; workspaces?: WorkspaceInfo[] }>(
        baseUrl,
        `/workspaces/${encodeURIComponent(workspaceId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.deleteWorkspace },
      ),
    sessionViewReview: (workspaceId: string, sessionId: string) => requestJson<SessionViewReview>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/views`, { token, hostToken }),
    deleteSession: (workspaceId: string, sessionId: string, discardReview?: string) =>
      requestJson<{ ok: boolean }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}${discardReview ? `?discardReview=${encodeURIComponent(discardReview)}` : ""}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.deleteSession },
      ),
    listSessions: (
      workspaceId: string,
      options?: { roots?: boolean; start?: number; search?: string; limit?: number },
    ) => {
      const query = new URLSearchParams();
      if (typeof options?.roots === "boolean") query.set("roots", String(options.roots));
      if (typeof options?.start === "number") query.set("start", String(options.start));
      if (options?.search?.trim()) query.set("search", options.search.trim());
      if (typeof options?.limit === "number") query.set("limit", String(options.limit));
      const suffix = query.size ? `?${query.toString()}` : "";
      return requestJson<{ items: SessionInfo[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/sessions${suffix}`,
        { token, hostToken, timeoutMs: timeouts.sessionList },
      ).then(result=>({items:result.items.map(projectSession)}));
    },
    benchmarkGetCatalog: (
      workspaceId: string,
      options?: { verticals?: string[]; workTypes?: BenchmarkWorkType[]; search?: string; refresh?: boolean },
    ) => {
      const query = new URLSearchParams();
      if (options?.verticals?.length) query.set("vertical", options.verticals.join(","));
      if (options?.workTypes?.length) query.set("workType", options.workTypes.join(","));
      if (options?.search?.trim()) query.set("search", options.search.trim());
      if (options?.refresh) query.set("refresh", "true");
      const suffix = query.size ? `?${query.toString()}` : "";
      return requestJson<BenchmarkCatalogResponse>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/catalog${suffix}`,
        { token, hostToken, timeoutMs: timeouts.benchmarkCatalog },
      );
    },
    benchmarkGetCatalogTask: (workspaceId: string, key: string) =>
      requestJson<{ key: string; ref: string; task: BenchmarkTaskDefinition }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/catalog/task?key=${encodeURIComponent(key)}`,
        { token, hostToken, timeoutMs: timeouts.benchmarkCatalog },
      ),
    benchmarkListTasks: (workspaceId: string) =>
      requestJson<{ items: BenchmarkTaskItem[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks`,
        { token, hostToken, timeoutMs: timeouts.benchmark },
      ),
    benchmarkImportTasks: (workspaceId: string, keys: string[]) =>
      requestJson<BenchmarkImportResponse>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks/import`,
        { token, hostToken, method: "POST", body: { keys }, timeoutMs: timeouts.benchmarkCatalog },
      ),
    benchmarkCreateTask: (workspaceId: string, payload: BenchmarkCustomTaskInput) =>
      requestJson<{ item: BenchmarkTaskItem }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.benchmark },
      ),
    benchmarkUpdateTask: (workspaceId: string, taskId: string, payload: BenchmarkCustomTaskInput) =>
      requestJson<{ item: BenchmarkTaskItem }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks/${encodeURIComponent(taskId)}`,
        { token, hostToken, method: "PUT", body: payload, timeoutMs: timeouts.benchmark },
      ),
    benchmarkDeleteTask: (workspaceId: string, taskId: string) =>
      requestJson<{ ok: boolean }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks/${encodeURIComponent(taskId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.benchmark },
      ),
    benchmarkGetTaskDocuments: (workspaceId: string, taskId: string) =>
      requestJson<{ items: BenchmarkTaskDocument[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks/${encodeURIComponent(taskId)}/documents`,
        { token, hostToken, timeoutMs: timeouts.benchmarkCatalog },
      ),
    benchmarkGetAnalytics: (workspaceId: string, options?: { tags?: string[] }) => {
      const query = options?.tags?.length ? `?tags=${encodeURIComponent(options.tags.join(","))}` : "";
      return requestJson<BenchmarkAnalytics>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/analytics${query}`,
        { token, hostToken, timeoutMs: timeouts.benchmark },
      );
    },
    benchmarkExportTasks: (workspaceId: string, taskIds: string[]) =>
      requestBinary(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks/export`,
        { token, hostToken, method: "POST", body: { taskIds }, timeoutMs: timeouts.benchmarkCatalog },
      ),
    benchmarkImportZip: (workspaceId: string, zipBase64: string) =>
      requestJson<BenchmarkImportZipResponse>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tasks/import-zip`,
        { token, hostToken, method: "POST", body: { zipBase64 }, timeoutMs: timeouts.benchmarkCatalog },
      ),
    benchmarkListRuns: (workspaceId: string, options?: { limit?: number; start?: number }) => {
      const query = new URLSearchParams();
      if (typeof options?.limit === "number") query.set("limit", String(options.limit));
      if (typeof options?.start === "number") query.set("start", String(options.start));
      const suffix = query.size ? `?${query.toString()}` : "";
      return requestJson<{ items: BenchmarkRunSummary[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs${suffix}`,
        { token, hostToken, timeoutMs: timeouts.benchmark },
      );
    },
    benchmarkCreateRun: (workspaceId: string, payload: BenchmarkRunCreateInput) =>
      requestJson<{ run: BenchmarkRunSummary }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.benchmarkCatalog },
      ),
    /** Tool ids the engine exposes, for the ablation arm picker. */
    benchmarkToolIds: (workspaceId: string) =>
      requestJson<{ items: string[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/tool-ids`,
        { token, hostToken, timeoutMs: timeouts.benchmarkCatalog },
      ),
    benchmarkGetRun: (workspaceId: string, runId: string) =>
      requestJson<BenchmarkRunDetail>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}`,
        { token, hostToken, timeoutMs: timeouts.benchmark },
      ),
    benchmarkGetRunProgress: (workspaceId: string, runId: string) =>
      requestJson<BenchmarkRunProgress>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}/progress`,
        { token, hostToken, timeoutMs: timeouts.benchmark },
      ),
    benchmarkGetRunItem: (workspaceId: string, runId: string, itemId: string) =>
      requestJson<BenchmarkItemDetail>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}`,
        { token, hostToken, timeoutMs: timeouts.benchmark },
      ),
    benchmarkGetRunItemSession:(workspaceId:string,runId:string,itemId:string)=>requestJson<{item:NativeSessionSnapshot}>(baseUrl,`/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}/session`,{token,hostToken,timeoutMs:timeouts.sessionRead}).then(result=>({item:projectSessionSnapshot(result.item)})),
    benchmarkAbortRun: (workspaceId: string, runId: string) =>
      requestJson<{ run: BenchmarkRunSummary }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}/abort`,
        { token, hostToken, method: "POST", timeoutMs: timeouts.benchmark },
      ),
    benchmarkResumeRun: (workspaceId: string, runId: string) =>
      requestJson<{ run: BenchmarkRunSummary }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}/resume`,
        { token, hostToken, method: "POST", timeoutMs: timeouts.benchmark },
      ),
    benchmarkDeleteRun: (workspaceId: string, runId: string) =>
      requestJson<{ ok: boolean }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/benchmarks/runs/${encodeURIComponent(runId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.benchmark },
      ),
    getSessionGroups: (workspaceId: string, signal?: AbortSignal) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number | null }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups`,
        { token, hostToken, timeoutMs: timeouts.sessionRead, signal },
      ),
    putSessionGroups: (workspaceId: string, state: LegalworkSessionGroupState) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups`,
        { token, hostToken, method: "PUT", body: { state }, timeoutMs: timeouts.config },
      ),
    createSessionGroup: (workspaceId: string, input: { id?: string; label: string }) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups`,
        { token, hostToken, method: "POST", body: input, timeoutMs: timeouts.config },
      ),
    reorderSessionGroups: (workspaceId: string, groupIds: string[]) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups/reorder`,
        { token, hostToken, method: "PATCH", body: { groupIds }, timeoutMs: timeouts.config },
      ),
    assignSessionGroup: (workspaceId: string, sessionId: string, groupId: string | null) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups/assignments/${encodeURIComponent(sessionId)}`,
        { token, hostToken, method: "PATCH", body: { groupId }, timeoutMs: timeouts.config },
      ),
    renameSessionGroup: (workspaceId: string, groupId: string, label: string) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups/${encodeURIComponent(groupId)}`,
        { token, hostToken, method: "PATCH", body: { label }, timeoutMs: timeouts.config },
      ),
    removeSessionGroup: (workspaceId: string, groupId: string) =>
      requestJson<{ state: LegalworkSessionGroupState; updatedAt: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups/${encodeURIComponent(groupId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.config },
      ),
    listSessionGroupsBatch: (cursors: Record<string, number | null>, signal?: AbortSignal) =>
      requestJson<{ items: { workspaceId: string; cursor: number; state?: LegalworkSessionGroupState; updatedAt?: number | null }[] }>(
        baseUrl, `/session-groups/events?${new URLSearchParams({ cursors: JSON.stringify(cursors) })}`, { token, hostToken, signal },
      ),
    listSessionGroupEvents: (workspaceId: string, options?: { since?: number; signal?: AbortSignal }) => {
      const query = typeof options?.since === "number" ? `?since=${options.since}` : "";
      return requestJson<{ items: LegalworkSessionGroupEvent[]; cursor?: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/session-groups/events${query}`,
        { token, hostToken, signal: options?.signal },
      );
    },
    searchSourcePage: (workspaceId: string, source: SearchSourceReference) => requestJson<SearchSourcePage>(baseUrl,
      `/workspace/${encodeURIComponent(workspaceId)}/search-source`, { method: "POST", body: source, token, hostToken }),
    searchContents: (workspaceId: string, kind: "sessions" | "tasks" | "files", query: string, signal?: AbortSignal, options?: { projectOnly?: boolean; retry?: boolean; prepare?: boolean }) =>
      requestJson<ContentSearchResponse>(baseUrl,
        kind === "tasks" ? `/tasks/search?${new URLSearchParams({ q: query, ...(options?.projectOnly ? { projectId: workspaceId } : {}) })}` : `/workspace/${encodeURIComponent(workspaceId)}/search/${kind}?${new URLSearchParams({ q: query, ...(options?.retry ? { retry: "true" } : {}), ...(options?.prepare ? { prepare: "true" } : {}) })}`,
        { token, hostToken, signal, timeoutMs: 60_000 }),
    getSession: (workspaceId: string, sessionId: string) =>
      requestJson<{ item: SessionInfo }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
        { token, hostToken, timeoutMs: timeouts.sessionRead },
      ).then(result=>({item:projectSession(result.item)})),
    getSessionCosts: (workspaceId: string, sessionId: string, signal?: AbortSignal) =>
      requestJson<SessionCostSummary>(baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/costs`,
        { token, hostToken, signal, timeoutMs: timeouts.sessionRead }),
    getSessionMessages: (workspaceId: string, sessionId: string, options?: { limit?: number; fileReferences?: boolean }) => {
      const query = new URLSearchParams();
      if (options?.fileReferences) query.set("files", "references");
      if (typeof options?.limit === "number") query.set("limit", String(options.limit));
      const suffix = query.size ? `?${query.toString()}` : "";
      return requestJson<{ items: SessionMessageInfo[]; historyProvenance?:SessionHistoryProvenance }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/messages${suffix}`,
        { token, hostToken, timeoutMs: timeouts.sessionRead },
      ).then(result=>({items:projectMessages(sessionId,result.items,result.historyProvenance ? SessionHistoryProvenanceSchema.parse(result.historyProvenance).messages:undefined)}));
    },
    recordSessionUsageLimit: (workspaceId: string, sessionId: string, messageId: string, limit?: import("@legalwork/types/provider-usage-limit").UsageLimitDetails | null) =>
      requestJson<{ ok: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/usage-limit`, {
        token, hostToken, method: "POST", body: { messageId, ...(limit ? { limit } : {}) },
      }),
    getSessionSnapshot: (workspaceId: string, sessionId: string, options?: { limit?: number; fileReferences?: boolean; page?: boolean; cursor?: string; pageOrder?: "asc" | "desc"; signal?: AbortSignal }) => {
      const query = new URLSearchParams();
      if (options?.fileReferences) query.set("files", "references");
      if (typeof options?.limit === "number") query.set("limit", String(options.limit));
      if (options?.page) query.set("page", "true");
      if (options?.cursor) query.set("cursor", options.cursor);
      if (options?.pageOrder) query.set("pageOrder", options.pageOrder);
      const suffix = query.size ? `?${query.toString()}` : "";
      return requestJson<{ item: NativeSessionSnapshot }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/snapshot${suffix}`,
        { token, hostToken, timeoutMs: timeouts.sessionRead, signal: options?.signal },
      ).then(result=>({item:projectSessionSnapshot(result.item)}));
    },
    exportWorkspace: (
      workspaceId: string,
      options?: { sensitiveMode?: LegalworkWorkspaceExportSensitiveMode },
    ) => {
      const query = new URLSearchParams();
      if (options?.sensitiveMode) {
        query.set("sensitive", options.sensitiveMode);
      }
      const suffix = query.size ? `?${query.toString()}` : "";
      return requestJson<LegalworkWorkspaceExport>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/export${suffix}`, {
        token,
        hostToken,
        timeoutMs: timeouts.workspaceExport,
      });
    },
    importWorkspace: (workspaceId: string, payload: Record<string, unknown>) =>
      requestJson<{ ok: boolean; preview?: LegalworkWorkspaceImportPreview }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/import`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.workspaceImport,
      }),
    previewWorkspaceImport: (workspaceId: string, payload: Record<string, unknown>) =>
      requestJson<LegalworkWorkspaceImportPreview>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/import/preview`,
        {
          token,
          hostToken,
          method: "POST",
          body: payload,
          timeoutMs: timeouts.workspaceImport,
        },
      ),
    materializeBlueprintSessions: (workspaceId: string) =>
      requestJson<LegalworkBlueprintSessionsMaterializeResult>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/blueprint/sessions/materialize`,
        {
          token,
          hostToken,
          method: "POST",
          timeoutMs: timeouts.workspaceImport,
        },
      ),
    discoverProviderModels: (workspaceId: string, input: { baseURL: string; apiKey: string; providerId?: string }) =>
      requestJson<{ models: string[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/provider-models`, {
        token,
        hostToken,
        method: "POST",
        body: input,
        timeoutMs: 15_000,
      }),
    refreshCustomProviderModels: (workspaceId: string, input: { providerId?: string; force?: boolean; reloadRequired?: boolean; catalog?: boolean } = {}) =>
      requestJson<{ providers: Record<string, CustomProviderModelRefreshStatus>; reloaded: boolean }>(
        baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/provider-model-refresh`,
        { token, hostToken, method: "POST", body: input, timeoutMs: 60_000 },
      ),
    getConfig: (workspaceId: string) =>
      requestJson<{ opencode: Record<string, unknown>; legalwork: Record<string, unknown>; providerDisplay?: Record<string, { hasCustomEndpoint: boolean; editable: boolean }>; authoredConfig?: { status: "resolved" | "approval_required" | "configuration_conflict" | "unavailable"; paths: string[] }; updatedAt?: number | null }>(
        baseUrl,
        `/workspace/${workspaceId}/config`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    listAuthorizedFolders: (workspaceId: string) =>
      requestJson<LegalworkAuthorizedFoldersResponse>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/authorized-folders`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    setAuthorizedFolders: (workspaceId: string, folders: string[]) =>
      requestJson<LegalworkAuthorizedFoldersUpdateResponse>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/authorized-folders`,
        {
          token,
          hostToken,
          method: "PUT",
          body: { folders },
          timeoutMs: timeouts.config,
        },
      ),
    migrateRuntimeConfig: (workspaceId: string) =>
      requestJson<LegalworkRuntimeConfigMigrationResult>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/runtime-config/migrate`,
        {
          token,
          hostToken,
          method: "POST",
          timeoutMs: timeouts.config,
        },
      ),
    getRuntimeConfigStatus: (workspaceId: string) =>
      requestJson<LegalworkRuntimeConfigStatus>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/runtime-config`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    listProviderCredentials: (workspaceId: string, providerId: string) =>
      requestJson<{ items: Array<{ id: string; integrationID: string; label: string; active: boolean; type: "key" | "oauth" | "external" }> }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/providers/${encodeURIComponent(providerId)}/credentials`, { token, hostToken }),
    disconnectProviderCredential: (workspaceId: string, providerId: string, credentialId: string) =>
      requestJson<{ ok: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/providers/${encodeURIComponent(providerId)}/credentials/${encodeURIComponent(credentialId)}`, { token, hostToken, method: "DELETE" }),
    setProviderEnabled: (workspaceId: string, providerId: string, enabled: boolean) =>
      requestJson<{ updatedAt: number }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/providers/${encodeURIComponent(providerId)}/enabled`, {
        token,
        hostToken,
        method: "PATCH",
        body: { enabled },
      }),
    getEngineProjectStatus: (workspaceId: string) =>
      requestJson<EngineProjectStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/engine-project`, { token, hostToken }),
    retryEngineRecovery: (workspaceId: string) =>
      requestJson<EngineProjectStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/engine-project/retry-recovery`, {
        token, hostToken, method: "POST",
      }),
    patchConfig: (workspaceId: string, payload: { opencode?: Record<string, unknown>; legalwork?: Record<string, unknown> }) =>
      requestJson<{ updatedAt?: number | null }>(baseUrl, `/workspace/${workspaceId}/config`, {
        token,
        hostToken,
        method: "PATCH",
        body: payload,
      }),
    listCloudPlugins: (workspaceId: string) =>
      requestJson<LegalworkCloudPluginsResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/cloud-plugins`, {
        token,
        hostToken,
        timeoutMs: timeouts.config,
      }),
    installCloudPlugin: (workspaceId: string, payload: { marketplaceId: string | null; marketplace?: Record<string, unknown> | null; resolved: Record<string, unknown> }) =>
      requestJson<LegalworkCloudPluginInstallResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/cloud-plugins`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.config,
      }),
    removeCloudPlugin: (workspaceId: string, pluginId: string) =>
      requestJson<LegalworkCloudPluginInstallResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/cloud-plugins/${encodeURIComponent(pluginId)}`, {
        token,
        hostToken,
        method: "DELETE",
        timeoutMs: timeouts.config,
      }),
    checkPluginImportUpdate: (workspaceId: string, pluginId: string) => requestJson<PluginImportUpdate>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/plugin-imports/${encodeURIComponent(pluginId)}/update`, { token, hostToken, timeoutMs: 90_000 }),
    rollbackPluginImport: (workspaceId: string, pluginId: string) => requestJson<LegalworkCloudPluginInstallResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/plugin-imports/${encodeURIComponent(pluginId)}/rollback`, { token, hostToken, method: "POST", body: {} }),
    readPackageComponent: (workspaceId: string, pluginId: string, path: string) =>
      requestJson<{ content: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/cloud-plugins/${encodeURIComponent(pluginId)}/file?path=${encodeURIComponent(path)}`, { token, hostToken, timeoutMs: timeouts.config }),
    pluginCreateOptions: (workspaceId: string) =>
      requestJson<PluginCreateOptions>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/workflow-plugins/options`, { token, hostToken, timeoutMs: timeouts.config }),
    createWorkflowPlugin: (workspaceId: string, payload: PluginCreateRequest) =>
      requestJson<LegalworkCloudPluginInstallResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/workflow-plugins`, { token, hostToken, method: "POST", body: payload, timeoutMs: 120000 }),
    discoverPluginImports: (workspaceId: string, provider: PluginImportProvider) =>
      requestJson<{ items: PluginImportCandidate[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/plugin-imports/discover?provider=${provider}`, { token, hostToken, timeoutMs: 30_000 }),
    previewPluginImports: (workspaceId: string, payload: PluginImportRequest) =>
      requestJson<{ items: PluginImportPreview[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/plugin-imports/preview`, { token, hostToken, method: "POST", body: payload, timeoutMs: 120000 }),
    installPluginImport: (workspaceId: string, payload: PluginImportRequest) =>
      requestJson<LegalworkCloudPluginInstallResult & { preview: PluginImportPreview }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/plugin-imports/install`, { token, hostToken, method: "POST", body: payload, timeoutMs: 120000 }),
    previewClaudePlugin: (workspaceId: string, payload: { url: string; ref?: string }) =>
      requestJson<{ preview: LegalworkClaudePluginPreview }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/claude-plugins`, {
        token,
        hostToken,
        method: "POST",
        body: { ...payload, dryRun: true },
        timeoutMs: timeouts.config,
      }),
    installClaudePlugin: (workspaceId: string, payload: { url: string; ref?: string; digest?: string; validationId?: string; acknowledgePartial?: boolean }) =>
      requestJson<LegalworkCloudPluginInstallResult & { preview: LegalworkClaudePluginPreview }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/claude-plugins`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.config,
      }),
    readOpencodeConfigFile: async (workspaceId: string, scope: "project" | "global" = "project") => {
      if (!hostToken?.trim()) throw new Error("Raw OpenCode configuration requires trusted host access.");
      const query = `?scope=${scope}`;
      return requestJson<OpencodeConfigFile>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/opencode-config${query}`, {
        token,
        hostToken,
      });
    },
    writeOpencodeConfigFile: async (workspaceId: string, scope: "project" | "global", content: string) => {
      if (!hostToken?.trim()) throw new Error("Raw OpenCode configuration requires trusted host access.");
      return requestJson<ExecResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/opencode-config`, {
        token,
        hostToken,
        method: "POST",
        body: { scope, content },
      });
    },
    // Eigenwelt platform connect: the server owns the OAuth loopback + code
    // exchange; the app opens the authorize URL and long-polls for the payload.
    // `plan` (from the plan screen) sends a firm without a subscription to that
    // plan's checkout; `intent` lands a signed-out browser on sign-in.
    eigenweltOauthStart: (opts?: { intent?: "sign-in"; plan?: EigenweltPlanId; checkout?: EigenweltCheckoutSelection }) =>
      requestJson<{ sessionId: string; authorizeUrl: string }>(baseUrl, "/api/eigenwelt/oauth/start", {
        token,
        hostToken,
        method: "POST",
        ...(opts?.intent || opts?.plan
          ? {
              body: {
                ...(opts.intent ? { intent: opts.intent } : {}),
                ...(opts.plan ? { plan: opts.plan } : {}),
                ...(opts.checkout ? { checkout: opts.checkout } : {}),
              },
            }
          : {}),
        timeoutMs: timeouts.config,
      }),
    eigenweltOauthWait: (sessionId: string) =>
      // Long poll: the server holds the request up to ~120s before answering
      // {pending:true}, so the HTTP timeout must comfortably exceed that.
      requestJson<EigenweltSignInWaitResult>(
        baseUrl,
        `/api/eigenwelt/oauth/wait/${encodeURIComponent(sessionId)}`,
        { token, hostToken, timeoutMs: 130_000 },
      ),
    systemOneSettings: () => requestJson<SystemOneSettings>(baseUrl, "/systemone/settings", { token, hostToken, timeoutMs: 30_000 }),
    systemOneSaveProvider: (provider: SystemOneProviderInput) => requestJson<{ ok: true }>(baseUrl, "/systemone/providers", { token, hostToken, method: "PUT", body: provider }),
    systemOneDeleteProvider: (providerId: string) => requestJson<{ ok: true }>(baseUrl, `/systemone/providers/${encodeURIComponent(providerId)}`, { token, hostToken, method: "DELETE" }),
    systemOneSetMemberKey: (providerId: string, apiKey: string | null) => requestJson<{ ok: true }>(baseUrl, `/systemone/firm-providers/${encodeURIComponent(providerId)}/key`, { token, hostToken, method: "PUT", body: { apiKey } }),
    systemOneSelect: (selection: SystemOneSelection) => requestJson<{ ok: true }>(baseUrl, "/systemone/selection", { token, hostToken, method: "PUT", body: selection, timeoutMs: 30_000 }),
    systemOneTest: (selection: SystemOneSelection, signal?: AbortSignal) => requestJson<{ ok: true }>(baseUrl, "/systemone/test", { token, hostToken, method: "POST", body: selection, signal, timeoutMs: 150_000 }),
    systemOne: <const Q extends SystemOneQuestions>(request: Omit<SystemOneRequest, "questions"> & { questions: Q }, options: SystemOneOptions = {}) =>
      requestJson<SystemOneResult<Q>>(baseUrl, "/systemone", { token, hostToken, method: "POST", body: { request, providerId: options.providerId }, signal: options.signal, timeoutMs: 150_000 }),
    eigenweltCachedModelRouting: () =>
      requestJson<{
        account: Pick<EigenweltAccountIdentity, "orgId" | "userId"> | null;
        platformURL: string | null;
        modelRouting: NonNullable<EigenweltEntitlementsView["modelRouting"]>;
      } | null>(baseUrl, "/api/eigenwelt/model-routing", { token, hostToken, timeoutMs: timeouts.config }),
    eigenweltModels: () =>
      requestJson<EigenweltManifest>(baseUrl, "/api/eigenwelt/models", {
        token,
        hostToken,
        timeoutMs: timeouts.config,
      }),
    // Persist the connected firm's entitlements + platformURL + the secret
    // access + refresh tokens (server-side only). Called right after a
    // successful sign-in; passing platformToken:null signs out (revoke + clear).
    eigenweltSaveConnection: (
      workspaceId: string,
      payload: {
        entitlements?: EigenweltEntitlements | null;
        account?: EigenweltAccountIdentity | null;
        platformURL?: string | null;
        platformToken?: string | null;
        refreshToken?: string | null;
        accessTokenExpiresAt?: number | null;
        // Sign-in only: the firm's own data service, when its data lives there.
        dataAccess?: { url: string; token: string; expiresAt: number };
        // Sign-in only: the global gateway manifest. The server caches it and
        // injects the `eigenwelt` provider into every workspace.
        baseURL?: string;
        apiKey?: string;
        models?: EigenweltManifestModel[];
        systemOne?: SystemOneConfiguration;
        // Sign-out: clears the connection + the global manifest, and removes
        // the firm's tasks from this machine after a last push. Answers 409
        // `tasks_pending` (details.pending) while changes could not be
        // pushed; `force` signs out regardless, losing them.
        disconnect?: boolean;
        force?: boolean;
      },
    ) =>
      requestJson<EigenweltEntitlementsView>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/eigenwelt/connection`, {
        token,
        hostToken,
        method: "PUT",
        body: payload,
        timeoutMs: timeouts.accountTransition,
      }).then(result => {
        if (payload.disconnect || payload.account !== undefined) notifyDraftAccountChanged();
        return result;
      }),
    // `refresh: true` forces the server to re-pull entitlements from the
    // platform NOW (bypassing the access-token skew short-circuit) — used by the
    // post-checkout "waiting for your subscription" poll so a fresh sub shows up
    // within seconds instead of on the next lazy token refresh.
    eigenweltUsage: (workspaceId: string) => requestJson<UsageControlView>(baseUrl,
      `/workspace/${encodeURIComponent(workspaceId)}/eigenwelt/usage`, { token, hostToken }),
    eigenweltUsageAction: (workspaceId: string, action: UsageControlAction) => requestJson<unknown>(baseUrl,
      `/workspace/${encodeURIComponent(workspaceId)}/eigenwelt/usage`, { token, hostToken, method: "POST", body: action }),
    supportContact: (signal?: AbortSignal) => requestJson<{ contact: SupportContact | null }>(baseUrl, "/support/contact", { hostToken, signal }),
    // `reconnect`: offline, try to reach the platform now instead of at the next scheduled attempt.
    eigenweltEntitlements: (workspaceId: string, opts?: { refresh?: boolean; reconnect?: "user" | "network" }) =>
      requestJson<EigenweltEntitlementsView>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/eigenwelt/entitlements${eigenweltEntitlementsQuery(opts)}`,
        { token, hostToken, timeoutMs: timeouts.accountRead },
      ),
    // Manual model refresh: re-pull the gateway manifest and rewrite the
    // eigenwelt provider's model list without re-authenticating.
    eigenweltRefreshModels: (workspaceId: string) =>
      requestJson<{ modelCount: number; changed: boolean }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/eigenwelt/refresh-models`,
        { token, hostToken, method: "POST", timeoutMs: timeouts.config },
      ),
    // Firm Hub: the server proxies these to the platform with the stored token.
    hubList: (workspaceId: string, kind?: EigenweltHubKind) => {
      // No kind → every team category at once (with sharer identity + key flags).
      const query = kind ? `?kind=${encodeURIComponent(kind)}` : "?all=1";
      return requestJson<{ items: EigenweltHubItem[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub${query}`,
        { token, hostToken, timeoutMs: timeouts.config },
      );
    },
    hubShareBatch: (workspaceId: string, items: EigenweltHubShareItem[]) =>
      requestJson<EigenweltHubBatchResult>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/share/batch`,
        {
          token,
          hostToken,
          method: "POST",
          body: { items, acknowledgeSharingRisk: true },
          timeoutMs: timeouts.workspaceExport,
        },
      ),
    hubInstallBatch: (workspaceId: string, itemIds: string[], options: { allowOverwrite: boolean }) =>
      requestJson<EigenweltHubBatchResult>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/install/batch`,
        {
          token,
          hostToken,
          method: "POST",
          body: { itemIds, acknowledgeExecutableRisk: true, allowOverwrite: options.allowOverwrite },
          timeoutMs: timeouts.workspaceImport,
        },
      ),
    hubGet: (workspaceId: string, itemId: string) =>
      requestJson<EigenweltHubItemDetail>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/${encodeURIComponent(itemId)}`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    hubShareWorkflow: (workspaceId: string, payload: { skill: string; name?: string; description?: string }) =>
      requestJson<{ ok: boolean; id: string; version: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/share/workflow`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.workspaceExport },
      ),
    storageOAuthProviders: (workspaceId: string) =>
      requestJson<{ providers: StorageOAuthProvider[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/oauth/providers`, { token, hostToken }),
    storageOAuthStatus: (workspaceId: string, id: string) =>
      requestJson<StorageOAuthStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/oauth`, { token, hostToken }),
    storageOAuthStart: (workspaceId: string, id: string) =>
      requestJson<{ authUrl: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/oauth`, { token, hostToken, method: "POST" }),
    storageOAuthDisconnect: (workspaceId: string, id: string) =>
      requestJson<{ ok: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/oauth`, { token, hostToken, method: "DELETE" }),
    storageConnections: (workspaceId: string) =>
      requestJson<{ connections: StorageConnection[]; team?: StorageTeamStatus }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage`, { token, hostToken, timeoutMs: 30_000 }),
    saveStorageConnection: (workspaceId: string, input: StorageInput, id?: string, version?: number) =>
      requestJson<{ connection: StorageConnection }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage${id ? `/${encodeURIComponent(id)}` : ""}${version ? `?version=${version}` : ""}`, { token, hostToken, method: id ? "PUT" : "POST", body: input, timeoutMs: 60_000 }),
    testStorageConnection: (workspaceId: string, input: StorageInput, id?: string) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/test${id ? `?connectionId=${encodeURIComponent(id)}` : ""}`, { token, hostToken, method: "POST", body: input, timeoutMs: 90_000 }),
    removeStorageConnection: (workspaceId: string, id: string, version?: number) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`, { token, hostToken, method: "DELETE", timeoutMs: 30_000 }),
    shareStorageConnection: (workspaceId: string, input: StorageInput) =>
      requestJson<{ connection: StorageConnection }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/team`, { token, hostToken, method: "POST", body: input, timeoutMs: 60_000 }),
    setTeamStorageInstalled: (workspaceId: string, id: string, installed: boolean) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/installation`, { token, hostToken, method: "POST", body: { installed }, timeoutMs: 30_000 }),
    projectFolderSources: () => requestJson<{ sources: (Omit<RemoteFolderSelection, "path"> & { name: string; provider?: string })[]; error?: string }>(baseUrl, "/storage/project-sources", { token, hostToken, timeoutMs: 60_000 }),
    projectRemoteFolders: (workspaceId: string) => requestJson<{ revision: number; initialization: string; folders: ProjectRemoteFolderStatus[]; removed?: ProjectRemoteFolder[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/remote-folders`, { token, hostToken, timeoutMs: 120_000 }),
    linkProjectFolders: (workspaceId: string, revision: number, folders: RemoteFolderSelection[]) => requestJson<ProjectDetails>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/remote-folders`, { token, hostToken, method: "POST", body: { revision, folders }, timeoutMs: 120_000 }),
    reconnectProjectFolder: (workspaceId: string, folderId: string) => requestJson<ProjectDetails>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/remote-folders/${encodeURIComponent(folderId)}/connect`, { token, hostToken, method: "POST", body: {}, timeoutMs: 30_000 }),
    unlinkProjectFolder: (workspaceId: string, revision: number, folderId: string) => requestJson<ProjectDetails>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/remote-folders/${encodeURIComponent(folderId)}`, { token, hostToken, method: "DELETE", body: { revision }, timeoutMs: 30_000 }),
    projectFolders: (workspaceId: string) => requestJson<ProjectFolders>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders`, { token, hostToken, timeoutMs: 30_000 }),
    connectProjectFolders: (workspaceId: string, paths: string[]) => requestJson<ProjectFolders>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders`, { token, hostToken, method: "POST", body: { paths }, timeoutMs: 30_000 }),
    connectSharedProjectFolder: (workspaceId: string, folderId: string, path?: string) => requestJson<ProjectFolders>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/shared/${encodeURIComponent(folderId)}`, { token, hostToken, method: "POST", body: path ? { path } : {}, timeoutMs: 30_000 }),
    disconnectProjectFolder: (workspaceId: string, folderId: string) => requestJson<ProjectFolders>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/${encodeURIComponent(folderId)}`, { token, hostToken, method: "DELETE", timeoutMs: 30_000 }),
    folderLocation: (path: string) => requestJson<ProjectFolderLocation>(baseUrl, "/folders/location", { token, hostToken, method: "POST", body: { path }, timeoutMs: 30_000 }),
    /** A project's folder connections (layout 2); `layout: "legacy"` for projects made before them. */
    projectFolderConnections: (workspaceId: string) => requestJson<{ layout: 2 | "legacy"; folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2`, { token, hostToken, timeoutMs: 30_000 }),
    addProjectFolderConnection: (workspaceId: string, folder: ProjectFolderInput) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2`, { token, hostToken, method: "POST", body: { folder }, timeoutMs: 120_000 }),
    removeProjectFolderConnection: (workspaceId: string, connectionId: string) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/${encodeURIComponent(connectionId)}`, { token, hostToken, method: "DELETE", timeoutMs: 30_000 }),
    shareProjectFolderConnection: (workspaceId: string, connectionId: string, shared: boolean) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/${encodeURIComponent(connectionId)}`, { token, hostToken, method: "PATCH", body: { shared }, timeoutMs: 30_000 }),
    makeMainProjectFolderConnection: (workspaceId: string, connectionId: string) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/${encodeURIComponent(connectionId)}/main`, { token, hostToken, method: "POST", timeoutMs: 30_000 }),
    /** Uploads the folder into a new Legal storage folder; the connection shows `copying` until done. */
    copyProjectFolderToLegalStorage: (workspaceId: string, connectionId: string, input: { parentId: string | null; name: string }) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/${encodeURIComponent(connectionId)}/copy-to-legal-storage`, { token, hostToken, method: "POST", body: input, timeoutMs: 3_600_000 }),
    /** Lets the files deleted here go from the Legal storage folder too (to its Trash); sync held them back. */
    /** A colleague's folder on a drive: where it is on this computer, chosen or confirmed here. */
    chooseProjectFolderHere: (workspaceId: string, connectionId: string, path: string) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/${encodeURIComponent(connectionId)}/here`, { token, hostToken, method: "POST", body: { path }, timeoutMs: 30_000 }),
    allowProjectFolderDeletions: (workspaceId: string, connectionId: string) => requestJson<{ folders: ProjectFolderStatus[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/${encodeURIComponent(connectionId)}/allow-deletions`, { token, hostToken, method: "POST", timeoutMs: 300_000 }),
    syncProjectFolderConnections: (workspaceId: string) => requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/sync`, { token, hostToken, method: "POST", timeoutMs: 300_000 }),
    /** Who of the project's people (or of `userIds`, people not saved yet) cannot open its shared Legal storage folders. */
    projectFolderAccess: (workspaceId: string, userIds?: string[]) => requestJson<{ gaps: ProjectFolderAccessGap[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/folders/v2/access${userIds ? `?${new URLSearchParams({ userIds: userIds.join(",") })}` : ""}`, { token, hostToken, timeoutMs: 60_000 }),
    /** Where a project's notes are: a project with folder connections keeps them in `notesFolder` (absolute); others in `Notes` of their folder. */
    projectSetup: (workspaceId: string) => requestJson<{ notesFolder?: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/setup`, { token, hostToken, timeoutMs: 30_000 }),
    storageRoots: (workspaceId: string) =>
      requestJson<{ roots: StorageRoot[]; unavailableRoots?: StorageRoot[]; teamError?: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/roots`, { token, hostToken, timeoutMs: 30_000 }),
    storageChildren: (workspaceId: string, id: string, path: string, cursor?: string) =>
      requestJson<StoragePage>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/children?${new URLSearchParams({ path, ...(cursor ? { cursor } : {}) })}`, { token, hostToken, timeoutMs: 90_000 }),
    storageFilenameSearch: (workspaceId: string, id: string, input: StorageFilenameSearch, signal?: AbortSignal) =>
      requestJson<StorageFilenameSearchPage>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/filename-search`, { token, hostToken, method: "POST", body: input, signal, timeoutMs: 90_000 }),
    readStorageFile: (workspaceId: string, id: string, path: string) =>
      requestJson<StorageFile>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/file?${new URLSearchParams({ path })}`, { token, hostToken, timeoutMs: 120_000 }),
    checkoutStorageFile: (workspaceId: string, id: string, path: string) =>
      requestJson<StorageWorkingCopy>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/checkout`, { token, hostToken, method: "POST", body: { path }, timeoutMs: 900_000 }),
    saveStorageWorkingCopy: (workspaceId: string, id: string, path: string, localPath: string, version: string, contentType: string) =>
      requestJson<{ ok: true; version: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/from-workspace`, { token, hostToken, method: "POST", body: { path, localPath, version, contentType, mode: "replace" }, timeoutMs: 900_000 }),
    keepStorageLocalCopy: (workspaceId: string, id: string, localPath: string, targetPath: string) =>
      requestJson<{ path: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/local-copy`, { token, hostToken, method: "POST", body: { localPath, targetPath }, timeoutMs: 900_000 }),
    writeStorageFile: (workspaceId: string, id: string, path: string, data: Blob | ArrayBuffer, contentType: string, version?: string) =>
      requestStorageUpload(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/content?${new URLSearchParams({ path, ...(version ? { version } : {}) })}`, data, contentType, token, hostToken, version ? "PUT" : "POST"),
    setStorageFolderLink: (workspaceId: string, id: string, path: string, record: FolderLink | null) =>
      requestJson<unknown>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/folder-link`, { token, hostToken, method: "PUT", body: { path, record }, timeoutMs: 90_000 }),
    folderSharing: (workspaceId: string, id: string, path: string) =>
      requestJson<FolderSharing>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/folder-sharing?${new URLSearchParams({ path })}`, { token, hostToken, timeoutMs: 60_000 }),
    saveFolderSharing: (workspaceId: string, id: string, path: string, input: FolderSharingInput) =>
      requestJson<FolderSharing>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/folder-sharing`, { token, hostToken, method: "PUT", body: { path, ...input }, timeoutMs: 60_000 }),
    /** Legal storage: a file's versions. */
    legalStorageVersions: (workspaceId: string, path: string) =>
      requestJson<{ fileId: string; revisions: DmsRevision[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/versions?${new URLSearchParams({ path })}`, { token, hostToken, timeoutMs: 60_000 }),
    /** Legal storage: makes an earlier version the current one, as a new version. */
    restoreLegalStorageVersion: (workspaceId: string, path: string, revision: number) =>
      requestJson<{ revision: DmsRevision }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/versions/restore`, { token, hostToken, method: "POST", body: { path, revision }, timeoutMs: 120_000 }),
    /** Legal storage: saves a version to a read-only copy on this computer, to open it. */
    /** Legal storage: a file to open in its own app, from its folder synced to this computer; saving it there makes a new version. */
    openLegalStorageFileHere: (workspaceId: string, path: string) =>
      requestJson<{ localPath: string; readOnly: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/open-local`, { token, hostToken, method: "POST", body: { path }, timeoutMs: 900_000 }),
    openLegalStorageVersion: (workspaceId: string, path: string, revision: number) =>
      requestJson<{ localPath: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/versions/open`, { token, hostToken, method: "POST", body: { path, revision }, timeoutMs: 900_000 }),
    /** Legal storage: who did what in a folder and everything in it, newest first, a page at a time (its managers). */
    legalStorageActivity: (workspaceId: string, path: string, cursor?: string) =>
      requestJson<{ entries: DmsActivityEntry[]; nextCursor: string | null }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/activity?${new URLSearchParams({ path, ...(cursor ? { cursor } : {}) })}`, { token, hostToken, timeoutMs: 60_000 }),
    legalStorageTrash: (workspaceId: string) =>
      requestJson<{ items: DmsTrashItem[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/trash`, { token, hostToken, timeoutMs: 60_000 }),
    restoreLegalStorageTrashItem: (workspaceId: string, item: Pick<DmsTrashItem, "kind" | "id">) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/firm/trash/restore`, { token, hostToken, method: "POST", body: { kind: item.kind, id: item.id }, timeoutMs: 120_000 }),
    createStorageFolder: (workspaceId: string, id: string, path: string) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/folders`, { token, hostToken, method: "POST", body: { path }, timeoutMs: 90_000 }),
    deleteStorageFile: (workspaceId: string, id: string, path: string) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/file?${new URLSearchParams({ path })}`, { token, hostToken, method: "DELETE", timeoutMs: 90_000 }),
    deleteStorageFolder: (workspaceId: string, id: string, path: string) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/folders?${new URLSearchParams({ path, recursive: "true" })}`, { token, hostToken, method: "DELETE", timeoutMs: 900_000 }),
    renameStorageEntry: (workspaceId: string, id: string, path: string, name: string, kind: "file" | "folder") =>
      requestJson<{ ok: true; path: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/rename`, { token, hostToken, method: "POST", body: { path, name, kind }, timeoutMs: 900_000 }),
    transferStorageEntry: (workspaceId: string, id: string, input: StorageTransfer, onProgress?: (progress: StorageTransferProgress) => void) => {
      const path = `/workspace/${encodeURIComponent(workspaceId)}/storage/${encodeURIComponent(id)}/transfer`;
      return onProgress ? requestStorageTransfer(baseUrl, path, input, onProgress, token, hostToken)
        : requestJson<{ ok: true; path: string }>(baseUrl, path, { token, hostToken, method: "POST", body: input, timeoutMs: 900_000 });
    },

    legalMemoryPermissions: permissions,
    legalMemoryReplyPermission: replyPermission,
    legalMemoryTreeRoots: (workspaceId: string, options?: { signal?: AbortSignal }) =>
      legalMemoryRequest<{ roots: LegalMemoryTreeRoot[] }>(workspaceId, "tree/roots", {}, options),
    legalMemoryTreeChildren: (workspaceId: string, payload: { source_id: string; path?: string; offset?: number; limit?: number }, options?: { signal?: AbortSignal }) =>
      legalMemoryRequest<LegalMemoryTreePage>(workspaceId, "tree/children", payload, options),
    legalMemoryTreeSearch: (workspaceId: string, payload: { query: string; limit?: number }, options?: { signal?: AbortSignal }) =>
      legalMemoryRequest<{ files: LegalMemoryTreeFile[] }>(workspaceId, "tree/search", payload, options),
    legalMemoryGraph: (workspaceId: string, payload: { document_id: string }, options?: { signal?: AbortSignal }) =>
      legalMemoryRequest<{ ok: boolean; graph: unknown }>(workspaceId, "graph", payload, options),
    legalMemoryOpen: (workspaceId: string, payload: { document_id: string }, options?: { signal?: AbortSignal }) =>
      legalMemoryRequest<{ ok: boolean; path: string; bytes: number; mimeType: string }>(workspaceId, "open", payload, options),
    legalMemoryOpenFolder: (workspaceId: string, payload: { source_id: string; path: string; name: string }, options?: { signal?: AbortSignal }) =>
      legalMemoryRequest<{ ok: boolean; path: string; files: number; bytes: number; skipped: number; truncated: boolean }>(workspaceId, "open-folder", payload, options),
    hubShareIntegration: (workspaceId: string, payload: { mcp: string; name?: string; description?: string }) =>
      requestJson<{ ok: boolean; id: string; version: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/share/integration`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.config },
      ),
    hubSharePreset: (workspaceId: string, payload: { name: string; description?: string; payload: unknown }) =>
      requestJson<{ ok: boolean; id: string; version: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/share/preset`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.config },
      ),
    hubInstall: (workspaceId: string, itemId: string, options: { allowOverwrite: boolean }) =>
      requestJson<{ ok: boolean; kind: EigenweltHubKind; name: string; version?: number }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/install/${encodeURIComponent(itemId)}`,
        {
          token,
          hostToken,
          method: "POST",
          body: { acknowledgeExecutableRisk: true, allowOverwrite: options.allowOverwrite },
          timeoutMs: timeouts.workspaceImport,
        },
      ),
    // Local install records ({id: {version, kind, name}}) that back the
    // Firm Hub's "update available" comparison. Never carries platform secrets.
    hubInstalls: (workspaceId: string) =>
      requestJson<{ installs: EigenweltHubInstallMap }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/installs`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    hubRecordInstall: (
      workspaceId: string,
      payload: { id: string; version: number; kind: EigenweltHubKind; name?: string },
    ) =>
      requestJson<{ ok: boolean; installs: EigenweltHubInstallMap }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/installs`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.config },
      ),
    hubDelete: (workspaceId: string, itemId: string) =>
      requestJson<{ ok: boolean; id: string }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/hub/${encodeURIComponent(itemId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.config },
      ),
    // Tasks: the server's own store (task-store.ts), local first. The
    // workspace in the path only scopes the request — tasks are the machine's.
    listTasks: (workspaceId: string, params?: LegalworkTaskListParams) => {
      const query = new URLSearchParams();
      if (params?.projectId) query.set("projectId", params.projectId);
      if (params?.assignee) query.set("assignee", params.assignee);
      for (const assignee of params?.assignees ?? []) query.append("assignee", assignee);
      if (params?.status) query.set("status", params.status);
      for (const status of params?.statuses ?? []) query.append("status", status);
      if (params?.endpointId) query.set("endpointId", params.endpointId);
      for (const endpointId of params?.endpointIds ?? []) query.append("endpointId", endpointId);
      if (params?.tag) query.set("tag", params.tag);
      for (const tag of params?.tags ?? []) query.append("tag", tag);
      if (params?.sort) query.set("sort", params.sort);
      if (params?.order) query.set("order", params.order);
      if (params?.limit !== undefined) query.set("limit", String(params.limit));
      if (params?.cursor) query.set("cursor", params.cursor);
      if (params?.deleted) query.set("deleted", params.deleted);
      const search = query.toString();
      return requestJson<{ tasks: LegalworkTask[]; nextCursor: string | null }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks${search ? `?${search}` : ""}`,
        { token, hostToken, timeoutMs: timeouts.config },
      );
    },
    getTask: (workspaceId: string, taskId: string) =>
      requestJson<LegalworkTaskDetail>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    resolveTaskConflict: (workspaceId: string, taskId: string, choice: LegalworkTaskConflictChoice) =>
      requestJson<LegalworkTaskDetail>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/conflicts`,
        { token, hostToken, method: "POST", body: choice, timeoutMs: timeouts.config },
      ),
    createTask: (workspaceId: string, payload: LegalworkTaskCreate) =>
      requestJson<{ ok: boolean; task: LegalworkTask }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.config },
      ),
    patchTask: (workspaceId: string, taskId: string, patch: LegalworkTaskPatch) =>
      requestJson<{ ok: boolean; task: LegalworkTask }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}`,
        { token, hostToken, method: "PATCH", body: patch, timeoutMs: timeouts.config },
      ),
    // Soft: the task goes to the trash and comes back with restoreTask.
    deleteTask: (workspaceId: string, taskId: string) =>
      requestJson<{ ok: boolean; task: LegalworkTask }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.config },
      ),
    restoreTask: (workspaceId: string, taskId: string) =>
      requestJson<{ ok: boolean; task: LegalworkTask }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/restore`,
        { token, hostToken, method: "POST", timeoutMs: timeouts.config },
      ),
    /** Tie a session started from the task to it (kept on this machine only). */
    recordTaskSession: (
      workspaceId: string,
      taskId: string,
      link: { sessionId: string; workspaceId: string; kind: "workflow" | "session"; workflowName?: string | null },
    ) =>
      requestJson<{ ok: boolean; task: LegalworkTask }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/sessions`,
        { token, hostToken, method: "POST", body: link, timeoutMs: timeouts.config },
      ),
    uploadTaskAttachments: async (workspaceId: string, taskId: string, files: File[]) => {
      const form = new FormData();
      for (const file of files) form.append("files[]", file, file.name);
      const result = await requestMultipartRaw(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/attachments`,
        { token, hostToken, method: "POST", body: form, timeoutMs: timeouts.binary },
      );
      // The server always answers `{ code, message }` on failure, so the code is
      // the only fallback needed when a body is missing entirely.
      let parsed: { ok?: boolean; task?: LegalworkTask | null; code?: string; message?: string } | null = null;
      try {
        parsed = result.text ? JSON.parse(result.text) : null;
      } catch {
        parsed = null;
      }
      if (!result.ok) {
        const code = typeof parsed?.code === "string" ? parsed.code : "request_failed";
        throw new LegalworkServerError(result.status, code, parsed?.message ?? code);
      }
      return { ok: true, task: parsed?.task ?? null };
    },
    deleteTaskAttachment: (workspaceId: string, taskId: string, attachmentId: string) =>
      requestJson<{ ok: boolean; task: LegalworkTask }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { token, hostToken, method: "DELETE", timeoutMs: timeouts.config },
      ),
    downloadTaskAttachment: (workspaceId: string, taskId: string, attachmentId: string) =>
      requestBinary(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { token, hostToken, timeoutMs: timeouts.binary },
      ),
    listTaskMembers: (workspaceId: string) =>
      requestJson<{ members: LegalworkTaskMember[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/task-members`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    /** Every synced project's state, and a revision that moves when projects arrive, leave or are renamed. */
    projectSyncOverview: () =>
      requestJson<ProjectSyncOverview>(baseUrl, "/project-sync", { token, hostToken, timeoutMs: timeouts.status }),
    /**
     * Hear this server's sync events (GET /sync/events), each handed to
     * `onPoke` as it comes, until the stream ends or `signal` aborts.
     */
    syncEvents: async (onPoke: (poke: SyncPoke) => void, signal: AbortSignal) => {
      const url = `${baseUrl}/sync/events`;
      const response = await (isDesktopRuntime() ? desktopStreamFetch : globalThis.fetch)(url, {
        headers: buildAuthHeaders(token, hostToken, { Accept: "text/event-stream" }),
        signal,
      });
      if (!response.ok || !response.body) throw new LegalworkServerError(response.status, "request_failed", response.statusText);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const feed = serverSentEvents((data) => {
        const poke = syncPokeOf(data);
        if (poke) onPoke(poke);
      });
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        feed(decoder.decode(chunk.value, { stream: true }));
      }
    },
    /** Change what this window watches while its sync stream is open (see kernel/live-subscriptions.ts). */
    changeLiveSubscriptions: (body: LiveSubscriptionRequest) =>
      requestJson<{ watching: Record<string, boolean> }>(baseUrl, "/sync/subscriptions", { token, hostToken, method: "POST", body }),
    runProjectSync: () =>
      requestJson<ProjectSyncOverview>(baseUrl, "/project-sync", { token, hostToken, method: "POST", timeoutMs: timeouts.binary }),
    calculationPresentation: (workspaceId: string, id: string) => requestJson<{ presentation: CalculationPresentation }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/presentations/${encodeURIComponent(id)}`, { token, hostToken }),
    decideCalculation: (workspaceId: string, id: string, action: "save" | "reject" | "acknowledge") => requestJson<{ presentation: CalculationPresentation }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/presentations/${encodeURIComponent(id)}/decision`, { token, hostToken, method: "POST", body: { action } }),
    calendarOccurrences: (workspaceId: string | null, from: string, to: string) =>
      requestJson<{ occurrences: CalendarOccurrence[] }>(baseUrl, `${workspaceId ? `/workspace/${encodeURIComponent(workspaceId)}` : ""}/calendar/occurrences?from=${from}&to=${to}`, { token, hostToken }),
    sessionInbox: (signal?: AbortSignal) => requestJson<{ sessions: import("@legalwork/types/scheduled-tasks").SessionInboxEntry[] }>(baseUrl, "/session-inbox", { token, hostToken, signal }),
    assistantSettings: () => requestJson<{ settings: AssistantSettings }>(baseUrl, "/assistant/settings", { token, hostToken }),
    updateAssistantSettings: (settings: AssistantSettings) => requestJson<{ settings: AssistantSettings }>(baseUrl, "/assistant/settings", { token, hostToken, method: "PATCH", body: settings }),
    assistantSettingsCatalog: () => requestJson<AssistantSettingsCatalog>(baseUrl, "/assistant/settings/catalog", { token, hostToken }),
    mainAssistantProfile: () => requestJson<{ profile: AssistantProfile; workspace: LegalworkWorkspaceInfo | null; day?: { date: string; sessionId: string } | null; onboarding?: AssistantOnboardingState }>(baseUrl, "/assistant", { token, hostToken }),
    assistantAttention: (cursor?: string) => requestJson<AssistantAttentionPage>(baseUrl, `/assistant/attention?presented=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token, hostToken }),
    setAssistantAttentionVisibility: (item: Pick<AssistantAttentionItem, "id" | "revision" | "workspaceId" | "sessionId">, visible: boolean) => requestJson<{ ok: boolean }>(baseUrl, "/assistant/attention/visibility", { token, hostToken, method: "POST", body: { id: item.id, revision: item.revision, workspaceId: item.workspaceId, sessionId: item.sessionId, visible } }),
    replyAssistantAttention: (reply: AssistantAttentionReply) => requestJson<{ ok: boolean }>(baseUrl, "/assistant/attention/reply", { token, hostToken, method: "POST", body: reply }),
    mainAssistantOnboarding: () => requestJson<AssistantOnboardingState>(baseUrl, "/assistant/onboarding", { token, hostToken }),
    viewAssistantGreeting: () => requestJson<AssistantOnboardingState>(baseUrl, "/assistant/onboarding/view", { token, hostToken, method: "POST" }),
    answerAssistantOnboarding: (answer: { name: string } | { icon: AssistantAvatarIcon }) => requestJson<AssistantOnboardingState>(baseUrl, "/assistant/onboarding", { token, hostToken, method: "POST", body: answer }),
    updateAssistantProfile: (profile: AssistantProfile) => requestJson<{ profile: AssistantProfile }>(baseUrl, "/assistant/profile", { token, hostToken, method: "PATCH", body: profile }),
    // Explicit initialization can check, recover and create a chat. Its engine
    // calls each have a 10s deadline; don't race that deadline in the renderer.
    /** The Assistant's project, without a chat: setup runs in it before the member's first project. */
    mainAssistantWorkspace: () => requestJson<{ workspace: LegalworkWorkspaceInfo }>(baseUrl, "/assistant/workspace", { token, hostToken, method: "POST", timeoutMs: 30_000 }),
    mainAssistantCurrent: (projectFields?: ProjectField[]) => requestJson<{ workspace: LegalworkWorkspaceInfo; day: { date: string; sessionId: string }; profile: AssistantProfile }>(baseUrl, "/assistant/current", { token, hostToken, method: "POST", body: { projectFields }, timeoutMs: 30_000 }),
    mainAssistantHistory: (before?: string, limit = 14, after?: string) => requestJson<{ days: { date: string; sessionId: string }[]; nextBefore: string | null }>(baseUrl, `/assistant/history?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ""}${after ? `&after=${encodeURIComponent(after)}` : ""}`, { token, hostToken }),
    // Global Assistant: explicit conversations, identified submissions, unified search, catalog, work and staged context.
    assistantConversations: (input: { query?: string; cursor?: string; limit?: number; archived?: boolean } = {}) => requestJson<AssistantConversationPage>(baseUrl, `/assistant/conversations?${new URLSearchParams({ ...(input.query ? { query: input.query } : {}), ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.archived ? { archived: "true" } : {}) })}`, { token, hostToken }),
    ensureAssistantWorkspace: (projectFields?: ProjectField[]) => requestJson<{ workspace: LegalworkWorkspaceInfo; profile: AssistantProfile }>(baseUrl, "/assistant/workspace", { token, hostToken, method: "POST", body: { projectFields } }),
    launcherAssistantAvailability: () => requestJson<{ included: boolean }>(baseUrl, "/launcher/assistant-availability", { token, hostToken }),
    assistantConversationCurrent: () => requestJson<{ workspace: LegalworkWorkspaceInfo | null; conversation: AssistantConversation | null; day: { date: string; sessionId: string } | null; profile: AssistantProfile }>(baseUrl, "/assistant/conversations/current", { token, hostToken }),
    createLauncherDocument: (input: { workspaceId: string; operationId: string; folder: string; name: string; format: "md" | "txt" | "docx"; text: string; templatePath?: string }) => requestJson<{ path: string }>(baseUrl, "/launcher/documents", { token, hostToken, method: "POST", body: input }),
    launcherProjectChat: (input: { workspaceId: string; operationId: string; sessionId?: string; title?: string }) => requestJson<{ conversation: AssistantConversation }>(baseUrl, "/launcher/project-chat", { token, hostToken, method: "POST", body: input }),
    createAssistantConversation: (input: { title?: string; origin?: string } = {}) => requestJson<{ conversation: AssistantConversation }>(baseUrl, "/assistant/conversations", { token, hostToken, method: "POST", body: input }),
    assistantConversation: (id: string) => requestJson<{ conversation: AssistantConversation }>(baseUrl, `/assistant/conversations/${encodeURIComponent(id)}`, { token, hostToken }),
    patchAssistantConversation: (id: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => requestJson<{ conversation: AssistantConversation }>(baseUrl, `/assistant/conversations/${encodeURIComponent(id)}`, { token, hostToken, method: "PATCH", body: patch }),
    updateAssistantConversation: (id: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => requestJson<{ conversation: AssistantConversation }>(baseUrl, `/assistant/conversations/${encodeURIComponent(id)}`, { token, hostToken, method: "PATCH", body: patch }),
    submitAssistantMessage: (conversationId: string, input: AssistantSubmitInput) => requestJson<{ submission: AssistantSubmission; conversation: AssistantConversation }>(baseUrl, `/assistant/conversations/${encodeURIComponent(conversationId)}/messages`, {
      token, hostToken, method: "POST", body: { ...input, draftAccount: options.draftAccount }, timeoutMs: 45_000,
    }),
    assertDraftAccount: async () => {
      if (options.draftAccount && await resolveLauncherDraftAccount(options) !== options.draftAccount) {
        throw new Error("The signed-in account changed. Reopen this conversation before sending.");
      }
    },
    assistantConversationForSession: (sessionId: string) => requestJson<{ conversation: AssistantConversation | null }>(baseUrl, `/assistant/conversation-for-session/${encodeURIComponent(sessionId)}`, { token, hostToken }),
    assistantSubmission: (requestId: string) => requestJson<{ submission: AssistantSubmission }>(baseUrl, `/assistant/submissions/${encodeURIComponent(requestId)}`, { token, hostToken }),
    assistantSubmissionOutput: (requestId: string) => requestJson<AssistantOutput>(baseUrl, `/assistant/submissions/${encodeURIComponent(requestId)}/output`, { token, hostToken }),
    assistantConversationAttention: (id: string) => requestJson<{ items: AssistantAttentionItem[] }>(baseUrl, `/assistant/conversations/${encodeURIComponent(id)}/attention`, { token, hostToken }),
    replyAssistantConversationAttention: (id: string, reply: AssistantAttentionReply) => requestJson<{ ok: boolean }>(baseUrl, `/assistant/conversations/${encodeURIComponent(id)}/attention/reply`, { token, hostToken, method: "POST", body: reply }),
    assistantAttentionAll: async (cursor?: string) => {
      const items: AssistantAttentionItem[] = [], unavailable: string[] = [];
      let next = cursor;
      do {
        const page = await requestJson<AssistantAttentionPage>(baseUrl, `/assistant/attention${next ? `?cursor=${encodeURIComponent(next)}` : ""}`, { token, hostToken });
        items.push(...page.items); unavailable.push(...page.unavailable); next = page.nextCursor ?? undefined;
      } while (next);
      return { items, unavailable, nextCursor: null };
    },
    recordingTranscript: (recordingId: string, options?: { offset?: number; limit?: number }) => requestJson<{ recording: { id: string; title: string }; content: string; totalCharacters: number; nextOffset: number | null }>(baseUrl, `/recorder/recordings/${encodeURIComponent(recordingId)}?${new URLSearchParams({ ...(options?.offset ? { offset: String(options.offset) } : {}), ...(options?.limit ? { limit: String(options.limit) } : {}) })}`, { token, hostToken }),
    assistantConversationConstraint: (id: string) => requestJson<{ target: AssistantExecutionTarget | null }>(baseUrl, `/assistant/conversations/${encodeURIComponent(id)}/constraint`, { token, hostToken }),
    launcherSearch: (input: { query: string; kinds?: LauncherSearchKind[]; projectId?: string | null; content?: boolean; limit?: number; fileTypes?: string[] | null; modifiedAfter?: number | null; sourceKind?: LauncherFileSourceKind | null; sort?: LauncherSort }, signal?: AbortSignal) => requestJson<LauncherSearchResponse>(baseUrl, `/launcher/search?${new URLSearchParams({ q: input.query, ...(input.kinds?.length ? { kinds: input.kinds.join(",") } : {}), ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.content ? { content: "1" } : {}), ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.fileTypes?.length ? { types: input.fileTypes.join(",") } : {}), ...(input.modifiedAfter ? { since: String(input.modifiedAfter) } : {}), ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}), ...(input.sort ? { sort: input.sort } : {}) })}`, { token, hostToken, signal, timeoutMs: 20_000 }),
    transferLauncherFile: (input: LauncherFileTransferInput) => requestJson<{ ok: boolean; path: string }>(baseUrl, "/launcher/files/transfer", { token, hostToken, method: "POST", body: input }),
    launcherCatalog: (projectId?: string | null) => requestJson<{ entries: LauncherCatalogEntry[]; unavailable: string[] }>(baseUrl, `/launcher/catalog${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`, { token, hostToken }),
    quickActions: () => requestJson<{ actions: QuickAction[] }>(baseUrl, "/launcher/actions", { token, hostToken }),
    createQuickAction: (input: QuickActionInput) => requestJson<{ action: QuickAction }>(baseUrl, "/launcher/actions", { token, hostToken, method: "POST", body: input }),
    updateQuickAction: (id: string, patch: Partial<QuickActionInput>) => requestJson<{ action: QuickAction }>(baseUrl, `/launcher/actions/${encodeURIComponent(id)}`, { token, hostToken, method: "PATCH", body: patch }),
    deleteQuickAction: (id: string) => requestJson<{ ok: boolean }>(baseUrl, `/launcher/actions/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE" }),
    recordQuickActionUse: (id: string) => requestJson<{ action: QuickAction | null }>(baseUrl, `/launcher/actions/${encodeURIComponent(id)}/used`, { token, hostToken, method: "POST", body: {} }),
    renderQuickAction: (id: string, inputs: { selection?: string; clipboard?: string; files?: string[]; arguments?: string }) => requestJson<{ prompt: string; action: QuickAction }>(baseUrl, `/launcher/actions/${encodeURIComponent(id)}/render`, { token, hostToken, method: "POST", body: inputs }),
    launcherFolders: () => requestJson<{ folders: LauncherSearchFolder[] }>(baseUrl, "/launcher/folders", { token, hostToken }),
    visibleLauncherChats: (workspaceId: string, sessionIds: string[], signal?: AbortSignal) =>
      requestJson<{ sessionIds: string[] }>(baseUrl, "/launcher/chats/visible", { token, hostToken, method: "POST", body: { workspaceId, sessionIds }, signal }),
    visibleLauncherFiles: (items: LauncherSearchResult[], signal?: AbortSignal) => requestJson<{ items: LauncherSearchResult[] }>(baseUrl, "/launcher/files/visible", { token, hostToken, method: "POST", body: { items }, signal }),
    launcherBrowse: (input: { workspaceId?: string; folderId?: string; path?: string }, signal?: AbortSignal) => requestJson<{ items: LauncherSearchResult[]; truncated: boolean }>(baseUrl, `/launcher/browse?${new URLSearchParams({ ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.folderId ? { folderId: input.folderId } : {}), path: input.path ?? "" })}`, { token, hostToken, signal }),
    addLauncherFolder: (input: { path: string; name?: string }) => requestJson<{ folder: LauncherSearchFolder }>(baseUrl, "/launcher/folders", { token, hostToken, method: "POST", body: input }),
    removeLauncherFolder: (id: string) => requestJson<{ ok: boolean }>(baseUrl, `/launcher/folders/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE" }),
    launcherFolderFile: (id: string, path: string) => requestJson<{ path: string }>(baseUrl, `/launcher/folders/${encodeURIComponent(id)}/file?${new URLSearchParams({ path })}`, { token, hostToken }),
    attachLauncherFolderFile: (id: string, path: string, workspaceId?: string) => requestJson<{ item: AssistantContextItem }>(baseUrl, `/launcher/folders/${encodeURIComponent(id)}/attach`, { token, hostToken, method: "POST", body: { path, workspaceId }, timeoutMs: 60_000 }),
    launcherPreview: (input: { kind: LauncherSearchKind; id: string; workspaceId?: string | null; folderId?: string }, signal?: AbortSignal) => requestJson<LauncherPreview>(baseUrl, `/launcher/preview?${new URLSearchParams({ kind: input.kind, id: input.id, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.folderId ? { folderId: input.folderId } : {}) })}`, { token, hostToken, signal, timeoutMs: 20_000 }),
    stageLauncherContext: (items: AssistantContextItem[], source: LauncherInvocation["source"], ttlMs?: number) => requestJson<{ id: string; expiresAt: number; items: number }>(baseUrl, "/launcher/context", { token, hostToken, method: "POST", body: { items, source, ...(ttlMs ? { ttlMs } : {}) } }),
    consumeLauncherContext: (id: string) => requestJson<LauncherStagedContext>(baseUrl, `/launcher/context/${encodeURIComponent(id)}/consume`, { token, hostToken, method: "POST", body: {} }),
    registerLauncherInvocation: (invocation: LauncherInvocation) => requestJson<{ invocation: LauncherInvocation; duplicate: boolean; context: { id: string; items: number; expiresAt: number } | null }>(baseUrl, "/launcher/invocations", { token, hostToken, method: "POST", body: invocation }),
    assistantWork: async (filter: { status?: AssistantWorkStatus; projectId?: string } = {}) => {
      const items: AssistantWorkItem[] = [];
      let snapshot: string | undefined; let offset: number | null = 0;
      do {
        const query = new URLSearchParams({ offset: String(offset), limit: "100", ...(snapshot ? { snapshot } : {}), ...(filter.status ? { status: filter.status } : {}), ...(filter.projectId ? { projectId: filter.projectId } : {}) });
        const page: { items: AssistantWorkItem[]; nextOffset: number | null; snapshot?: string } = await requestJson(baseUrl, `/assistant/work?${query}`, { token, hostToken, timeoutMs: 30_000 });
        snapshot = page.snapshot;
        items.push(...page.items);
        const next = page.nextOffset ?? null;
        if (next !== null && next <= offset) throw new Error("The work list returned an invalid page.");
        offset = next;
      } while (offset !== null);
      return { items };
    },
    assistantWorkAction: (item: Pick<AssistantWorkItem, "workspaceId" | "sessionId">, action: "stop" | "redirect" | "reply", input: { prompt?: string; requestId?: string } = {}) => requestJson<{ ok: boolean; status?: string }>(baseUrl, `/assistant/work/${encodeURIComponent(item.workspaceId)}/${encodeURIComponent(item.sessionId)}/${action}`, { token, hostToken, method: "POST", body: input }),
    scheduledTasks: () => requestJson<{ tasks: ScheduledTask[] }>(baseUrl, "/scheduled-tasks", { token, hostToken }),
    scheduledTask: (workspaceId: string, id: string) => requestJson<{ task: ScheduledTask; runs: ScheduledRun[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/scheduled-tasks/${encodeURIComponent(id)}`, { token, hostToken }),
    scheduledTaskChats: (workspaceId: string, search = "") => requestJson<{ sessions: { id: string; title: string }[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/scheduled-tasks/chats?search=${encodeURIComponent(search)}`, { token, hostToken }),
    previewTaskSchedule: (workspaceId: string, schedule: TaskSchedule) => requestJson<{ occurrences: string[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/scheduled-tasks/preview`, { token, hostToken, method: "POST", body: { schedule }, readOnly: true }),
    createScheduledTask: (workspaceId: string, input: ScheduledTaskInput) => requestJson<{ task: ScheduledTask }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/scheduled-tasks`, { token, hostToken, method: "POST", body: input }),
    updateScheduledTask: (workspaceId: string, id: string, revision: number, input: Partial<ScheduledTaskInput> & { status?: "active" | "paused" }) => requestJson<{ task: ScheduledTask }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/scheduled-tasks/${encodeURIComponent(id)}`, { token, hostToken, method: "PATCH", body: { ...input, revision } }),
    deleteScheduledTask: (workspaceId: string, id: string, revision: number) => requestJson<{ ok: boolean }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/scheduled-tasks/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE", body: { revision } }),
    calendarLinks: (workspaceId: string, search = "") => requestJson<{ projectName: string; sessions: { id: string; title: string }[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/links?search=${encodeURIComponent(search)}`, { token, hostToken }),
    calendarItems: (workspaceId: string, includeDeleted = false) => requestJson<{ items: CalendarItem[]; conflicts: CalendarItem[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar${includeDeleted ? "?deleted=include" : ""}`, { token, hostToken }),
    calendarSubscription: (workspaceId: string | null, method = "GET") => requestJson<{ available: boolean; url: string | null; lastSyncedAt: string | null }>(baseUrl, `${workspaceId ? `/workspace/${encodeURIComponent(workspaceId)}` : ""}/calendar/subscription`, { token, hostToken, method }),
    calendarItem: (workspaceId: string, itemId: string) => requestJson<{ item: CalendarItem }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/${encodeURIComponent(itemId)}`, { token, hostToken }),
    calendarEventDraftStatus: (workspaceId: string, draftId: string) => requestJson<{ item: CalendarItem | null; savedRevision: string | null }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/drafts/${encodeURIComponent(draftId)}`, { token, hostToken }),
    addCalendarEventDraft: (workspaceId: string, draftId: string, input: { draftRevision: string; calendarRevision?: number; sessionId?: string }) => requestJson<{ item: CalendarItem; savedRevision: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/drafts/${encodeURIComponent(draftId)}`, { token, hostToken, method: "POST", body: input }),
    calendarWrite: (workspaceId: string, path: string, body: unknown, method = "POST") => requestJson<{ item?: CalendarItem; items?: CalendarItem[]; calculation?: DeadlineCalculation }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar${path}`, { token, hostToken, method, body }),
    calendarExport: async (workspaceId: string) => {
      const file = await requestBinary(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar/export`, { token, hostToken });
      return new TextDecoder().decode(file.data);
    },
    claimCalendarReminders: () => requestJson<{ reminders: { id: string; itemId: string; projectId: string; title: string; deadline: string }[] }>(baseUrl, "/calendar/reminders/claim", { token, hostToken, method: "POST" }),
    projectSyncStatus: (workspaceId: string) =>
      requestJson<ProjectSyncStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/sync`, {
        token,
        hostToken,
        timeoutMs: timeouts.config,
      }),
    /** Turn sync on, or change who sees the project and what it syncs (its owner). */
    saveProjectSync: (workspaceId: string, settings: ProjectSyncSettings) =>
      requestJson<ProjectSyncStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/sync`, {
        token,
        hostToken,
        method: "PUT",
        body: settings,
        timeoutMs: timeouts.config,
      }),
    /** The owner stops syncing: the project stays here, and leaves the firm. */
    stopProjectSync: (workspaceId: string) =>
      requestJson<ProjectSyncStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/sync`, {
        token,
        hostToken,
        method: "DELETE",
        timeoutMs: timeouts.config,
      }),
    resolveProjectSync: (
      workspaceId: string,
      input:
        | { action: "keep_local" | "delete_files" | "restore_files" | "use_folder" | "keep_apart" }
        | { action: "remove"; force?: boolean }
        | { action: "dismiss_conflict" | "use_theirs" | "keep_mine"; copyPath: string },
    ) =>
      requestJson<ProjectSyncStatus>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/project/sync/resolve`, {
        token,
        hostToken,
        method: "POST",
        body: input,
        timeoutMs: timeouts.config,
      }),
    listTaskTags: (workspaceId: string) =>
      requestJson<{ tags: string[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/task-tags`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    listTaskEndpoints: (workspaceId: string) =>
      requestJson<{ endpoints: LegalworkTaskEndpoint[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/task-endpoints`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    taskSyncStatus: (workspaceId: string) =>
      requestJson<LegalworkTaskSyncStatus>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/task-sync`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),
    /** Push pending writes and pull the platform's changes now. */
    runTaskSync: (workspaceId: string) =>
      requestJson<LegalworkTaskSyncStatus>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/task-sync`,
        { token, hostToken, method: "POST", timeoutMs: timeouts.binary },
      ),
    /**
     * Take the task notifications noted since the last call. Each is handed
     * out once: whoever claims it is the one to show it.
     */
    // The firm's policy as it applies on this computer; taking a setting back
    // needs the owner (host) token.
    orgPolicy: () => requestJson<OrgPolicyView>(baseUrl, "/org-policy", { token, hostToken, timeoutMs: timeouts.status }),
    // The firm's Knowledge Hub as this computer follows it (server firm-hub.ts).
    firmHub: () => requestJson<FirmHubView>(baseUrl, "/firm-hub", { token, hostToken, timeoutMs: timeouts.status }),
    firmHubSkills: () => requestJson<{ items: LegalworkSkillItem[] }>(baseUrl, "/firm-hub/skills", { token, hostToken, timeoutMs: timeouts.status }),
    firmHubSkill: (name: string, path = "SKILL.md") =>
      requestJson<FirmHubSkillFile>(baseUrl, `/firm-hub/skills/${encodeURIComponent(name)}?path=${encodeURIComponent(path)}`, { token, hostToken, timeoutMs: timeouts.status }),
    setFirmHubAdded: (itemId: string, added: boolean) =>
      requestJson<FirmHubView>(baseUrl, `/firm-hub/${encodeURIComponent(itemId)}/added`, {
        token,
        hostToken,
        method: "POST",
        body: { added },
        timeoutMs: timeouts.config,
      }),
    setFirmHubKey: (itemId: string, key: string | null) =>
      requestJson<FirmHubView>(baseUrl, `/firm-hub/${encodeURIComponent(itemId)}/key`, {
        token,
        hostToken,
        method: "PUT",
        body: { key },
        timeoutMs: timeouts.config,
      }),
    releaseOrgPolicy: (key: OrgPolicyKey) =>
      requestJson<OrgPolicyView>(baseUrl, "/org-policy/release", {
        token,
        hostToken,
        method: "POST",
        body: { key },
        timeoutMs: timeouts.status,
      }),
    claimTaskNotifications: () =>
      requestJson<{ notifications: LegalworkTaskNotification[] }>(baseUrl, "/task-notifications/claim", {
        token,
        hostToken,
        method: "POST",
        timeoutMs: timeouts.status,
      }),
    listReloadEvents: (workspaceId: string, options?: { since?: number; signal?: AbortSignal }) => {
      const query = typeof options?.since === "number" ? `?since=${options.since}` : "";
      return requestJson<{ items: LegalworkReloadEvent[]; cursor?: number }>(
        baseUrl,
        `/workspace/${workspaceId}/events${query}`,
        { token, hostToken, signal: options?.signal },
      );
    },
    reloadEngine: (workspaceId: string) =>
      requestJson<{ ok: boolean; reloadedAt?: number }>(baseUrl, `/workspace/${workspaceId}/engine/reload`, {
        token,
        hostToken,
        method: "POST",
        // The server waits for instance initialization and MCP restoration.
        // Its readiness phase alone can outlast the normal 10-second request.
        timeoutMs: 90_000,
      }),
    listPlugins: (workspaceId: string, options?: { includeGlobal?: boolean }) => {
      const query = options?.includeGlobal ? "?includeGlobal=true" : "";
      return requestJson<{ items: LegalworkPluginItem[]; loadOrder: string[] }>(
        baseUrl,
        `/workspace/${workspaceId}/plugins${query}`,
        { token, hostToken },
      );
    },
    addPlugin: (workspaceId: string, spec: string) =>
      requestJson<{ items: LegalworkPluginItem[]; loadOrder: string[] }>(
        baseUrl,
        `/workspace/${workspaceId}/plugins`,
        { token, hostToken, method: "POST", body: { spec } },
      ),
    removePlugin: (workspaceId: string, name: string) =>
      requestJson<{ items: LegalworkPluginItem[]; loadOrder: string[] }>(
        baseUrl,
        `/workspace/${workspaceId}/plugins/${encodeURIComponent(name)}`,
        { token, hostToken, method: "DELETE" },
      ),
    listSkills: (workspaceId: string, options?: { includeGlobal?: boolean }) => {
      const query = options?.includeGlobal ? "?includeGlobal=true" : "";
      return requestJson<{ items: LegalworkSkillItem[]; skipped: Array<{ path: string; reason: string }> }>(
        baseUrl,
        `/workspace/${workspaceId}/skills${query}`,
        { token, hostToken },
      );
    },
    listHubSkills: (options?: { repo?: LegalworkHubRepo }) => {
      const params = new URLSearchParams();
      const owner = options?.repo?.owner?.trim();
      const repo = options?.repo?.repo?.trim();
      const ref = options?.repo?.ref?.trim();
      if (owner) params.set("owner", owner);
      if (repo) params.set("repo", repo);
      if (ref) params.set("ref", ref);
      const query = params.size ? `?${params.toString()}` : "";
      return requestJson<{ items: LegalworkHubSkillItem[] }>(baseUrl, `/hub/skills${query}`, {
        token,
        hostToken,
      });
    },
    installHubSkill: (
      workspaceId: string,
      name: string,
      options?: { overwrite?: boolean; repo?: { owner?: string; repo?: string; ref?: string } },
    ) =>
      requestJson<{ ok: boolean; name: string; path: string; action: "added" | "updated"; written: number; skipped: number }>(
        baseUrl,
        `/workspace/${workspaceId}/skills/hub/${encodeURIComponent(name)}`,
        {
          token,
          hostToken,
          method: "POST",
          body: {
            ...(options?.overwrite ? { overwrite: true } : {}),
            ...(options?.repo ? { repo: options.repo } : {}),
          },
        },
      ),
    scanGithubSkills: (workspaceId: string, payload: { url: string; ref?: string }) =>
      requestJson<{ ref: string; skills: Array<{ dir: string; name: string; description: string }> }>(
        baseUrl,
        `/workspace/${workspaceId}/github-skills/scan`,
        { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.githubSkills },
      ),
    installGithubSkills: (
      workspaceId: string,
      payload: { url: string; ref?: string; paths: string[]; asWorkflow?: boolean },
    ) =>
      requestJson<{
        skills: Array<{ name: string; files: Array<{ path: string; contentBase64: string; executable: boolean }> }>;
        failed: Array<{ path: string; error: string }>;
      }>(baseUrl, `/workspace/${workspaceId}/github-skills/install`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.githubSkills,
      }),
    promoteSkillToWorkflow: (workspaceId: string, name: string) =>
      requestJson<{ ok: boolean; name: string; path: string; alreadyWorkflow: boolean }>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(name)}/promote-workflow`,
        { token, hostToken, method: "POST" },
      ),
    getSkill: (workspaceId: string, name: string, options?: { includeGlobal?: boolean }) => {
      const query = options?.includeGlobal ? "?includeGlobal=true" : "";
      return requestJson<LegalworkSkillContent>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(name)}${query}`,
        { token, hostToken },
      );
    },
    upsertSkill: (workspaceId: string, payload: { name: string; content: string; description?: string; scope?: "project" | "global" }) =>
      requestJson<LegalworkSkillItem>(baseUrl, `/workspace/${workspaceId}/skills`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
      }),
    deleteSkill: (workspaceId: string, name: string) =>
      requestJson<{ path: string }>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(name)}`,
        {
          token,
          hostToken,
          method: "DELETE",
        },
      ),
    listSkillResources: (workspaceId: string, skill: string) =>
      requestJson<{ items: LegalworkSkillResourceItem[] }>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(skill)}/resources`,
        { token, hostToken },
      ),
    getSkillResource: (workspaceId: string, skill: string, name: string, encoding: "utf8" | "base64" = "utf8") =>
      requestJson<LegalworkSkillResourceContent>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(skill)}/resources/${encodeURIComponent(name)}?encoding=${encoding}`,
        { token, hostToken },
      ),
    upsertSkillResource: (
      workspaceId: string,
      skill: string,
      payload: { name: string; content?: string; contentBase64?: string },
    ) =>
      requestJson<{ ok: boolean; name: string; path: string; action: "added" | "updated" }>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(skill)}/resources`,
        { token, hostToken, method: "POST", body: payload },
      ),
    deleteSkillResource: (workspaceId: string, skill: string, name: string) =>
      requestJson<{ ok: boolean; name: string; path: string }>(
        baseUrl,
        `/workspace/${workspaceId}/skills/${encodeURIComponent(skill)}/resources/${encodeURIComponent(name)}`,
        { token, hostToken, method: "DELETE" },
      ),
    listMcp: (workspaceId: string) =>
      requestJson<{ items: LegalworkMcpItem[]; engineSync?: LegalworkMcpEngineSync | null }>(
        baseUrl,
        `/workspace/${workspaceId}/mcp`,
        { token, hostToken },
      ),
    probeMcp: (workspaceId: string, payload: { url: string; headers?: Record<string, string> }) =>
      requestJson<LegalworkMcpProbeResult>(baseUrl, `/workspace/${workspaceId}/mcp/probe`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.mcpSetup,
      }),
    registerMcpClient: (workspaceId: string, payload: { url: string; headers?: Record<string, string> }) =>
      requestJson<LegalworkMcpRegisterClientResult>(baseUrl, `/workspace/${workspaceId}/mcp/register-client`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.mcpSetup,
      }),
    /** The callback a connector's own OAuth client must allow; it differs per person on a shared computer. */
    mcpOAuthRedirectUri: (workspaceId: string) =>
      requestJson<{ redirectUri: string }>(baseUrl, `/workspace/${workspaceId}/mcp/oauth-redirect-uri`, { token, hostToken }).then(result => result.redirectUri),
    // Connectors are shared by every workspace the server hosts unless a
    // caller asks for one workspace's own entry.
    startMcpOAuth: (workspaceId: string, server: string) =>
      requestJson<import("@opencode/client").IntegrationAttempt & { integrationID: string } & ({ callback: { redirectUri: string } } | { userCode: string })>(baseUrl, `/workspace/${workspaceId}/mcp/oauth/start`, {
        method: "POST", token, hostToken, body: { server }, timeoutMs: timeouts.mcpSetup,
      }),
    mcpOAuthStatus: (workspaceId: string, attempt: { integrationID: string; attemptID: string }) =>
      requestJson<import("@opencode/client").IntegrationAttemptStatus>(baseUrl, `/workspace/${workspaceId}/mcp/oauth/status`, { method: "POST", token, hostToken, body: attempt }),
    relayMcpOAuth: (workspaceId: string, response: { integrationID: string; attemptID: string; state: string; code?: string; error?: string; error_description?: string; iss?: string }) =>
      requestJson<import("@opencode/client").IntegrationAttemptStatus>(baseUrl, `/workspace/${workspaceId}/mcp/oauth/relay`, { method: "POST", token, hostToken, body: response, timeoutMs: timeouts.mcpSetup }),
    cancelMcpOAuth: (workspaceId: string, attempt: { integrationID: string; attemptID: string }) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${workspaceId}/mcp/oauth/cancel`, { method: "POST", token, hostToken, body: attempt }),
    addMcp: (
      workspaceId: string,
      payload: { name: string; config: Record<string, unknown>; scope?: "global" | "workspace"; preserveScope?: boolean } & ConnectorConfigEdit,
    ) =>
      requestJson<{ items: LegalworkMcpItem[] }>(baseUrl, `/workspace/${workspaceId}/mcp`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.mcpSetup,
      }),
    removeMcp: (workspaceId: string, name: string) =>
      requestJson<{ items: LegalworkMcpItem[] }>(baseUrl, `/workspace/${workspaceId}/mcp/${encodeURIComponent(name)}`, {
        token,
        hostToken,
        method: "DELETE",
      }),
    setMcpEnabled: (workspaceId: string, name: string, enabled: boolean) =>
      requestJson<{ items: LegalworkMcpItem[] }>(
        baseUrl,
        `/workspace/${workspaceId}/mcp/${encodeURIComponent(name)}/enabled`,
        {
          token,
          hostToken,
          method: "POST",
          body: { enabled },
        },
      ),

    logoutMcpAuth: (workspaceId: string, name: string) =>
      requestJson<{ ok: true }>(baseUrl, `/workspace/${workspaceId}/mcp/${encodeURIComponent(name)}/auth`, {
        token,
        hostToken,
        method: "DELETE",
      }),

    listCommands: (workspaceId: string, scope: "workspace" | "global" = "workspace") =>
      requestJson<{ items: LegalworkCommandItem[] }>(
        baseUrl,
        `/workspace/${workspaceId}/commands?scope=${scope}`,
        { token, hostToken },
      ),
    listAudit: (workspaceId: string, limit = 50) =>
      requestJson<{ items: LegalworkAuditEntry[] }>(
        baseUrl,
        `/workspace/${workspaceId}/audit?limit=${limit}`,
        { token, hostToken },
      ),
    upsertCommand: (
      workspaceId: string,
      payload: { name: string; description?: string; template: string; agent?: string; model?: string | null; subtask?: boolean },
    ) =>
      requestJson<{ items: LegalworkCommandItem[] }>(baseUrl, `/workspace/${workspaceId}/commands`, {
        token,
        hostToken,
        method: "POST",
        body: payload,
      }),
    deleteCommand: (workspaceId: string, name: string) =>
      requestJson<{ ok: boolean }>(baseUrl, `/workspace/${workspaceId}/commands/${encodeURIComponent(name)}`, {
        token,
        hostToken,
        method: "DELETE",
      }),
    uploadInbox: async (workspaceId: string, file: File, options?: { path?: string }) => {
      const id = workspaceId.trim();
      if (!id) throw new Error("workspaceId is required");
      if (!file) throw new Error("file is required");
      const form = new FormData();
      form.append("file", file);
      if (options?.path?.trim()) {
        form.append("path", options.path.trim());
      }

      const result = await requestMultipartRaw(baseUrl, `/workspace/${encodeURIComponent(id)}/inbox`, {
        token,
        hostToken,
        method: "POST",
        body: form,
        timeoutMs: timeouts.binary,
      });

      if (!result.ok) {
        let message = result.text.trim();
        try {
          const json = message ? JSON.parse(message) : null;
          if (json && typeof json.message === "string") {
            message = json.message;
          }
        } catch {
          // ignore
        }
        throw new LegalworkServerError(
          result.status,
          "request_failed",
          message || t("workspace.shared_upload_failed"),
        );
      }

      const body = result.text.trim();
      if (body) {
        try {
          const parsed = JSON.parse(body) as Partial<LegalworkInboxUploadResult>;
          if (typeof parsed.path === "string" && parsed.path.trim()) {
            return {
              ok: parsed.ok ?? true,
              path: parsed.path.trim(),
              bytes: typeof parsed.bytes === "number" ? parsed.bytes : file.size,
            } satisfies LegalworkInboxUploadResult;
          }
        } catch {
          // ignore invalid JSON and fall back
        }
      }

      return {
        ok: true,
        path: options?.path?.trim() || file.name,
        bytes: file.size,
      } satisfies LegalworkInboxUploadResult;
    },

    listInbox: (workspaceId: string) =>
      requestJson<LegalworkInboxList>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/inbox`, {
        token,
        hostToken,
      }),

    downloadInboxItem: (workspaceId: string, inboxId: string) =>
      requestBinary(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/inbox/${encodeURIComponent(inboxId)}`,
        { token, hostToken, timeoutMs: timeouts.binary },
      ),

    calendarEventDraft: (workspaceId: string, id: string) => requestJson<{ draft: CalendarEventDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar-drafts/${encodeURIComponent(id)}`, { token, hostToken }),
    saveCalendarEventDraft: (workspaceId: string, draft: CalendarEventDraft) => requestJson<{ draft: CalendarEventDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/calendar-drafts/${encodeURIComponent(draft.id)}`, { token, hostToken, method: "PUT", body: draft }),
    emailDraft: (workspaceId: string, id: string) => requestJson<{ draft: EmailDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/email-drafts/${encodeURIComponent(id)}`, { token, hostToken }),
    reloadEmailDraft: (workspaceId: string, draft: EmailDraft) => requestJson<{ draft: EmailDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/connector-drafts/email/${encodeURIComponent(draft.id)}/reload`, { token, hostToken, method: "POST", body: { revision: draft.revision }, timeoutMs: 120_000 }),
    deliverEmailDraft: (workspaceId: string, draft: EmailDraft, operation: "save" | "send") => requestJson<{ draft: EmailDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/connector-drafts/email/${encodeURIComponent(draft.id)}/deliver`, { token, hostToken, method: "POST", body: { revision: draft.revision, operation }, timeoutMs: 120_000 }),
    deliverCalendarEventDraft: (workspaceId: string, draft: CalendarEventDraft) => requestJson<{ draft: CalendarEventDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/connector-drafts/calendar/${encodeURIComponent(draft.id)}/deliver`, { token, hostToken, method: "POST", body: { revision: draft.revision, operation: "save" }, timeoutMs: 120_000 }),
    refreshCalendarEventDraft: (workspaceId: string, draft: CalendarEventDraft) => requestJson<{ draft: CalendarEventDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/connector-drafts/calendar/${encodeURIComponent(draft.id)}/refresh`, { token, hostToken, method: "POST", body: { revision: draft.revision } }),
    saveEmailDraft: (workspaceId: string, draft: EmailDraft) => requestJson<{ draft: EmailDraft }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/email-drafts/${encodeURIComponent(draft.id)}`, { token, hostToken, method: "PUT", body: draft }),

    readWorkspaceFile: (workspaceId: string, path: string) =>
      requestJson<LegalworkWorkspaceFileContent>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/content?path=${encodeURIComponent(path)}`,
        { token, hostToken },
      ),

    searchWorkspaceFilenames: async (workspaceId: string, query: string) => {
      if (!query.trim()) return [];
      const paths: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await requestJson<StorageFilenameSearchPage>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/files/filename-search`, {
          token, hostToken, method: "POST", body: { query: query.trim(), path: "", match: "path", cursor },
        });
        paths.push(...page.entries.map(entry => entry.path)); cursor = page.nextCursor;
      } while (cursor && paths.length < 50);
      return paths.slice(0, 50);
    },

    listWorkspaceDirectory: (workspaceId: string, path: string) =>
      requestJson<LegalworkWorkspaceDirectoryList>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/list?path=${encodeURIComponent(path)}`,
        { token, hostToken },
      ),

    statWorkspaceFile: (workspaceId: string, path: string) =>
      requestJson<LegalworkWorkspaceFileStat>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/stat?path=${encodeURIComponent(path)}`,
        { token, hostToken },
      ),

    writeWorkspaceFile: (
      workspaceId: string,
      /** `baseContent`: the text as loaded, so a file changed since is merged with it rather than refused. */
      payload: { path: string; content: string; baseUpdatedAt?: number | null; baseContent?: string; force?: boolean; createOnly?: boolean },
    ) =>
      requestJson<LegalworkWorkspaceFileWriteResult>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/content`,
        {
          token,
          hostToken,
          method: "POST",
          body: payload,
        },
      ),

    projectFileLinks: (workspaceId: string) => requestJson<{ links: ProjectFileLink[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/files/links`, { token, hostToken }),
    updateProjectFileLink: (workspaceId: string, link: Omit<ProjectFileLink, "id" | "createdAt"> & { id?: string } | { id: string; remove: true }) => requestJson<{ links: ProjectFileLink[] }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/files/links`, { token, hostToken, method: "POST", body: link }),
    importProjectFile: (workspaceId: string, path: string, source: ProjectFileSource, data: ArrayBuffer) => requestJson<LegalworkWorkspaceFileWriteResult>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/files/import`, { token, hostToken, method: "POST", body: { path, source, dataBase64: arrayBufferToBase64(data) }, timeoutMs: timeouts.binary }),

    copyWorkspaceFile: (workspaceId: string, path: string, targetPath: string) =>
      requestJson<{ ok: true; path: string }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/files/copy`, { token, hostToken, method: "POST", body: { path, targetPath }, timeoutMs: 900_000 }),

    applyWorkspaceFileOperations,

    deleteWorkspaceFiles: async (
      workspaceId: string,
      files: Array<{ path: string; recursive?: boolean }>,
    ): Promise<LegalworkWorkspaceFileDeleteResult[]> => {
      const items = await applyWorkspaceFileOperations(workspaceId, files.map((file) => ({
        type: "delete", path: file.path, recursive: file.recursive === true,
      })));
      return items.map((item, index) => ({
        ok: item.ok === true,
        path: typeof item.path === "string" ? item.path : files[index]?.path ?? "",
        ...(typeof item.code === "string" ? { code: item.code } : {}),
      }));
    },

    writeWorkspaceBinaryFile: (
      workspaceId: string,
      payload: { path: string; data: ArrayBuffer | Blob; baseUpdatedAt?: number | null; force?: boolean; createOnly?: boolean; requireExistingParent?: boolean },
    ) =>
      "stream" in payload.data ? requestJson<LegalworkWorkspaceFileWriteResult>(baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/raw?${new URLSearchParams({ path: payload.path,
          ...(payload.baseUpdatedAt != null ? { baseUpdatedAt: String(payload.baseUpdatedAt) } : {}),
          ...(payload.force ? { force: "true" } : {}), ...(payload.createOnly ? { createOnly: "true" } : {}),
          ...(payload.requireExistingParent ? { requireExistingParent: "true" } : {}) })}`,
        { token, hostToken, method: "POST", binaryBody: payload.data, timeoutMs: 900_000 }) :
      requestJson<LegalworkWorkspaceFileWriteResult>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/raw`,
        {
          token,
          hostToken,
          method: "POST",
          body: {
            path: payload.path,
            dataBase64: arrayBufferToBase64(payload.data),
            baseUpdatedAt: payload.baseUpdatedAt,
            force: payload.force,
            createOnly: payload.createOnly,
            requireExistingParent: payload.requireExistingParent,
          },
        },
      ),

    downloadWorkspaceFile: (workspaceId: string, path: string) =>
      requestBinary(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/files/raw?path=${encodeURIComponent(path)}`,
        { token, hostToken, timeoutMs: timeouts.binary },
      ),

    listArtifacts: (workspaceId: string) =>
      requestJson<LegalworkArtifactList>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/artifacts`, {
        token,
        hostToken,
      }),

    resolveArtifacts: (
      workspaceId: string,
      targets: Array<{
        kind: "file" | "url";
        value: string;
        name?: string;
        preview?: string;
        confidence?: number;
        reason?: string;
      }>,
    ) =>
      requestJson<{ items: LegalworkResolvedArtifactTarget[] }>(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/artifacts/resolve`,
        { token, hostToken, method: "POST", body: { targets } },
      ),

    downloadArtifact: (workspaceId: string, artifactId: string) =>
      requestBinary(
        baseUrl,
        `/workspace/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}`,
        { token, hostToken, timeoutMs: timeouts.binary },
      ),

    configureResearchDatabase: (workspaceId: string, payload: ResearchDatabaseSetup) =>
      requestJson<{ item: LegalworkBrowserPassword }>(baseUrl, `/workspace/${encodeURIComponent(workspaceId)}/research-databases`, { token, hostToken, method: "POST", body: payload, timeoutMs: timeouts.config }),
    listBrowserPasswords: (origin?: string) => requestJson<{ items: LegalworkBrowserPassword[] }>(baseUrl, `/browser-passwords${origin ? `?${new URLSearchParams({ origin })}` : ""}`, { token, hostToken, timeoutMs: timeouts.config }),
    saveBrowserPassword: (value: { id?: string; label: string; origin: string; username: string; password?: string; websiteUrl?: string }) =>
      requestJson<{ item: LegalworkBrowserPassword }>(baseUrl, "/browser-passwords", { token, hostToken, method: "PUT", body: value, timeoutMs: timeouts.config }),
    addBrowserPasswordWebsite: (id: string, value: { url: string; name?: string; loginUrl?: string } | { loginUrl: string }) =>
      requestJson<{ item: LegalworkBrowserPassword }>(baseUrl, `/browser-passwords/${encodeURIComponent(id)}/websites`, { token, hostToken, method: "POST", body: value, timeoutMs: timeouts.config }),
    removeBrowserPasswordWebsite: (id: string, value: { url?: string; loginUrl?: string }) => {
      const query = new URLSearchParams();
      if (value.url !== undefined) query.set("url", value.url);
      if (value.loginUrl !== undefined) query.set("loginUrl", value.loginUrl);
      return requestJson<{ item: LegalworkBrowserPassword }>(baseUrl, `/browser-passwords/${encodeURIComponent(id)}/websites?${query}`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.config });
    },
    deleteBrowserPassword: (id: string) => requestJson<{ ok: true }>(baseUrl, `/browser-passwords/${encodeURIComponent(id)}`, { token, hostToken, method: "DELETE", timeoutMs: timeouts.config }),

    // User-level env vars (host-auth only — desktop shell is the sole caller).
    // See apps/server/src/env-file.ts and apps/app/pr/environment-variables.md.
    listUserEnvKeys: () =>
      requestJson<{ keys: string[] }>(
        baseUrl,
        "/env/keys",
        { token, hostToken, timeoutMs: timeouts.config },
      ),

    getUserEnvStatus: (runtimeKey?: string | null) => {
      const params = new URLSearchParams();
      if (runtimeKey?.trim()) params.set("runtimeKey", runtimeKey.trim());
      const query = params.size ? `?${params.toString()}` : "";
      return requestJson<{ runtimeKey: string; pendingChanges: boolean }>(
        baseUrl,
        `/env/status${query}`,
        { token, hostToken, timeoutMs: timeouts.config },
      );
    },

    setUserEnvPendingChanges: (pendingChanges: boolean, runtimeKey?: string | null) =>
      requestJson<{ runtimeKey: string; pendingChanges: boolean }>(baseUrl, "/env/status", {
        token,
        hostToken,
        method: "PUT",
        body: { pendingChanges, runtimeKey: runtimeKey?.trim() || undefined },
        timeoutMs: timeouts.config,
      }),

    listUserEnv: () =>
      requestJson<{ items: LegalworkUserEnvItem[] }>(
        baseUrl,
        "/env?includeValues=false",
        { token, hostToken, timeoutMs: timeouts.config },
      ),

    getUserEnv: (key: string) =>
      requestJson<{ item: LegalworkUserEnvItem & { value: string } }>(
        baseUrl,
        `/env/${encodeURIComponent(key)}`,
        { token, hostToken, timeoutMs: timeouts.config },
      ),

    upsertUserEnv: (entries: Array<{ key: string; value: string }>) =>
      requestJson<{ ok: true; count: number }>(baseUrl, "/env", {
        token,
        hostToken,
        method: "PUT",
        body: { entries },
        timeoutMs: timeouts.config,
      }),

    deleteUserEnv: (key: string) =>
      requestJson<{ ok: true }>(baseUrl, `/env/${encodeURIComponent(key)}`, {
        token,
        hostToken,
        method: "DELETE",
        timeoutMs: timeouts.config,
      }),

    getVoiceRealtimeCapability: () =>
      requestJson<{
        supported: boolean;
        providerId: "openai" | null;
        model: "gpt-realtime-2.1" | null;
        reason: string | null;
      }>(baseUrl, "/voice/realtime/capability", {
        token,
        hostToken,
        timeoutMs: timeouts.config,
      }),

    createVoiceRealtimeCall: (payload: { sdp: string; sessionContext?: string }) =>
      requestJson<{
        ok: true;
        sdp: string;
        model: "gpt-realtime-2.1";
        providerId: "openai";
        tools: string[];
      }>(baseUrl, "/voice/realtime/call", {
        token,
        hostToken,
        method: "POST",
        body: payload,
        timeoutMs: timeouts.config,
      }),
  };
}

export type LegalworkServerClient = ReturnType<typeof createLegalworkServerClient>;

function eigenweltEntitlementsQuery(opts?: { refresh?: boolean; reconnect?: "user" | "network" }): string {
  const params = [opts?.refresh ? "refresh=1" : "", opts?.reconnect ? `reconnect=${opts.reconnect === "network" ? "network" : "1"}` : ""].filter(Boolean);
  return params.length ? `?${params.join("&")}` : "";
}

function requestPath(server: string, id: string) {
  return "/client-requests/" + encodeURIComponent(server) + "/" + encodeURIComponent(id);
}
