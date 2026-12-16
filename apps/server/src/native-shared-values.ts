// Build this shared runtime boundary to plain JavaScript for the unpacked server.
// Consumers must never depend on workspace TypeScript being installed at runtime.
export { inferNativeDefaultVariant, RETIRED_FREE_PROVIDER_IDS } from "@legalwork/types/native-model-display";
export { isInternalSession, LEGALMEMORY_INTERNAL_SESSION, WORKDAY_INTERNAL_SESSION, isTimekeepingProject, TIMEKEEPING_PROJECT_PRESET_PREFIX } from "@legalwork/types/session-visibility";
export { isRetiredRemoteWorkspace } from "@legalwork/types/workspace";
export { LegalMemoryPermissionsSchema, LegalMemoryPermissionSchema, LegalMemoryPermissionReplySchema } from "@legalwork/types/legalmemory";
export { ScheduledTaskMessageSchema } from "@legalwork/types/scheduled-tasks";
export { isReviewWorkerSession } from "@legalwork/types/reviews";
export { browserPasswordRequestSchema, websiteConnectionUrl, connectedWebsiteSchema } from "@legalwork/types/browser-password-request";

export { projectMessage, projectSession } from "@legalwork/types/opencode-view";
export { chatToolResult, codeModeWidgetResults, toolDisplayText } from "@legalwork/types/chat-tool-results";
export { AssistantAttentionItemSchema, AssistantAttentionPresentSchema, AssistantAttentionRefSchema, AssistantAttentionReplySchema, AssistantReactionResultSchema, AssistantReactionEmojiSchema, AssistantShareFileSchema, AssistantAvatarIconSchema, AssistantProfileSchema, DEFAULT_ASSISTANT_PROFILE, MORNING_BRIEFING_PROMPT } from "@legalwork/types/main-assistant";

export { automaticAssistantBrowserModel, hasAssistantSubscription, AssistantResourceSchema, AssistantSettingsSchema, AssistantProjectAccessSchema, DEFAULT_ASSISTANT_SETTINGS } from "@legalwork/types/main-assistant";

export { legalResearchProviders, legalResearchCountries, researchDatabaseSetupSchema } from "@legalwork/types/legal-research";
export { researchLawAreas, researchJurisdictionLabel } from "@legalwork/types/legal-research-wiki";

export {
  AssistantContextItemSchema,
  AssistantConversationPatchSchema,
  AssistantExecutionTargetSchema,
  AssistantSubmissionPartSchema,
  AssistantSubmissionStateSchema,
  AssistantSubmitInputSchema,
  AssistantWorkStatusSchema,
  LAUNCHER_SEARCH_KINDS,
  LauncherFileSourceKindSchema,
  LauncherFileTransferInputSchema,
  LauncherInvocationSchema,
  LauncherInvocationSourceSchema,
  LauncherSearchFolderSchema,
  LauncherSearchKindSchema,
  LauncherSearchResultSchema,
  LauncherSortSchema,
  QuickActionInputSchema,
  compareLauncherResults,
  isLauncherInternalPath,
  launcherResultActions,
} from "@legalwork/types/launcher";

export { EIGENWELT_BOOTSTRAP_PLATFORM_URL, EIGENWELT_DEPLOYMENTS, EIGENWELT_LEGACY_GATEWAY_URL } from "@legalwork/types/eigenwelt-deployment";
export type { EigenweltDeploymentRegion } from "@legalwork/types/eigenwelt-deployment";
export { legacyClientRequestsPage, clientRequestsPage, requestAssignmentsPage, clientRequestDetail, requestAttachment, requestStatus, requestReply } from "@legalwork/types/client-requests";
