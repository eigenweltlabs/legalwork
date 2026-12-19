import { CalendarEventDraftToolCard } from "./calendar-event-draft-card";
import { integrationMessageMetadata, splitIntegrationMessage } from "@/react-app/domains/session/surface/composer/integration-message";
import { isLocalOutgoingMessage, preparingAttachmentNames } from "@/react-app/domains/session/surface/assistant-outgoing-messages";
import { assistantIsWriting } from "@/react-app/domains/session/surface/assistant-bubbles";
import { EmailDraftToolCard } from "./email-draft-card";
import { WikiSuggestionCard, useWikiSuggestions } from "@/react-app/domains/wiki/wiki-suggestion-card";
import { useProjectFiles } from "@/react-app/domains/workspace/project-file-context";
import { copyMessageWithAttachments } from "@/react-app/domains/session/surface/composer/attachment-clipboard";
import { ViewToolCard } from "@/react-app/domains/views/view-tool-card";
import { AppBuildCard } from "@/react-app/domains/apps/app-build-card";
import { APP_BUILD_TOOLS } from "@/react-app/domains/apps/app-build-part";
import { useViewGenerations } from "@/react-app/domains/views/use-view-generations";
import { useRequestOpenTask } from "@/react-app/domains/session/panel/panel-tab-destination";
import { AssistantFileCard, AssistantLinkedFileCards, AssistantSharedFileCard, AssistantTypingBubble } from "./assistant-chat-cards";
import { assistantHandoffPresentation } from "./assistant-handoff-presentation";
import { assistantChatMessages, assistantReactions } from "./assistant-chat-presentation";
import { DelegationCard } from "./delegation-card";
import { AssistantNameCard } from "./assistant-name-card";
import { ScheduledRunCard, scheduledRunOf } from "./scheduled-run-card";
import { webSearchUsageLimitError } from "./web-search-usage-limit";
import { parseProviderUsageLimit } from "@legalwork/types/provider-usage-limit";
import { ScheduledTaskToolCard, ScheduledTaskRunCard } from "./scheduled-task-card";
import { parseScheduledRunMessage } from "@/react-app/domains/scheduled-tasks/scheduled-message";
import { HistoricalAttachmentSchema } from "@legalwork/types/session-history";
import { CalculationToolCard } from "./calculation/calculation-card";
import { PendingStatus } from "./pending-status";
import { JevSearchCard } from "./review/jev-search-card";
import { ReviewToolCard, ReviewToolGroup } from "./review/review-card";
import { SubagentToolRows } from "./subagent-tool-row";
import { VirtualTranscript } from "./virtual-transcript";
"use memo";


import * as React from "react"
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileIcon,
  Inbox,
  LoaderCircle,
  Pencil,
  Split,
  Undo2,
} from "lucide-react"
import {
  DynamicToolUIPart,
  isFileUIPart,
  isToolUIPart,
  ToolUIPart,
  type FileUIPart,
  type UIMessage,
} from "ai"
import type { SessionStatus } from "@opencode/client"
import { openDesktopUrl } from "@/app/lib/desktop"
import {
  eigenweltBudgetLimitDisplay,
  isEigenweltBudgetExceededErrorText,
  type EigenweltBudgetPlan,
} from "@/app/lib/eigenwelt-budget"
import { eigenweltBillingUrl } from "@/react-app/domains/connections/eigenwelt-entitlements"
import { eigenweltPremiumPlatformUrl } from "@/react-app/domains/recorder/model-tiers"
import { SYNTHETIC_SESSION_ERROR_MESSAGE_PREFIX } from "@/app/types"
import { ChatErrorCard, RetryStatusCard } from "./chat-error-card"
import { sessionErrorInfo, sessionErrorStates, type ChatErrorCardState, type ChatErrorInfo } from "@/react-app/domains/session/sync/chat-error"
import { ApplyPatchTool } from "@/components/tools/apply-patch"
import { BashTool } from "@/components/tools/bash"
import { EditTool } from "@/components/tools/edit"
import { EnvVarRequestTool } from "@/components/tools/env-var-request"
import { ReadFileTool, WriteFileTool } from "@/components/tools/file"
import { GlobTool } from "@/components/tools/glob"
import { GrepTool } from "@/components/tools/grep"
import { LegalMemoryActivityTool } from "@/components/tools/legalmemory-activity"
import { LegalMemoryDownloadTool } from "@/components/tools/legalmemory-download"
import { LegalMemoryGraphTool } from "@/components/tools/legalmemory-graph"
import { LspTool } from "@/components/tools/lsp"
import { QuestionTool } from "@/components/tools/question"
import { SkillTool } from "@/components/tools/skill"
import { TodoWriteTool } from "@/components/tools/todowrite"
import { WebfetchTool } from "@/components/tools/webfetch"
import { WebsearchTool } from "@/components/tools/websearch"
import { useMessageList, useSessionErrorMessage } from "@/components/chat/message-list-provider"
import { ToolRun } from "./tool-run"
import { getToolRunActivityLabel } from "@/components/tools/tool-presentation"
import { useActivityLabel } from "./use-activity-label"
import { ArtifactList } from "@/components/chat/artifact"
import { filedTasksOf } from "@/components/chat/filed-tasks"
import { collectLegalMemoryDocuments, legalMemoryOutputsOf } from "@/lib/legalmemory-documents"
import { LegalMemoryMatterGraph } from "@/components/chat/legalmemory-matter-graph"
import { LegalMemorySourcesCard } from "@/components/chat/legalmemory-sources-card"
import { SessionWelcome } from "@/components/chat/session-welcome"
import {
  DescriptiveButtonContent,
  DescriptiveButtonDescription,
  DescriptiveButtonIcon,
  DescriptiveButtonTitle,
} from "@/components/descriptive-button"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Image } from "@/components/ui/image"
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
} from "@/components/ui/message"
import { Tool } from "@/components/ui/tool"
import {
  isApplyPatchToolPart,
  isBashToolPart,
  isEditToolPart,
  isEnvVarRequestToolPart,
  isGlobToolPart,
  isGrepToolPart,
  isLegalMemoryDownloadToolPart,
  isLegalMemoryGraphToolPart,
  isLegalMemoryToolPart,
  isLspToolPart,
  isQuestionToolPart,
  isReadToolPart,
  isSkillToolPart,
  isTodoWriteToolPart,
  isWebFetchToolPart,
  isWebSearchToolPart,
  isWriteToolPart,
} from "@/lib/build-in-tools"
import type { ThreadStatus } from "@/lib/messages"
import { isToolPartInFlight, isToolPermissionDenied, toolFailureCount } from "@/lib/tool-activity"
import { cn } from "@/lib/utils"
import { useOpenTargets } from "@/lib/target-provider"
import { resolveFilePartOpenTarget, resolvePathOpenTarget } from "@/react-app/domains/session/artifacts/open-target"
import { WORKSPACE_ATTACHMENT_LINK_SOURCE, parseWorkspaceAttachmentLink } from "@/react-app/domains/session/surface/composer/workspace-attachment"
import { TASK_REFERENCE_SOURCE, parseTaskReference } from "@/react-app/domains/tasks/task-reference"
import { useTaskRunStore } from "@/react-app/domains/tasks/task-run-store"
import { LEGALMEMORY_OPEN_EVENT, parseLegalMemoryRef } from "@/components/markdown/legalmemory-ref"
import { STORAGE_LINK_SOURCE, STORAGE_OPEN_EVENT, parseStorageRefLink, type StorageRef } from "@/components/markdown/storage-ref"
import { groupMessages, isMessageGroup, getAssistantRenderGroups, groupAssistantToolRuns, splitCompletedGroups, inlineGraphRoot, hasToolRunTail, getFileTitle, getMediaBadge, getMessageCreated, getMessageTime, turnWorkLabel, formatMessageTimestamp, type AssistantRenderGroup, type UIMessageWithIndex, getMessagesText } from "./utils"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { selectSessionIsStickyBottom, useSessionScrollStore } from "@/react-app/domains/session/surface/scroll-store"
import { t } from "@/i18n";
import { AssistantAvatar } from "@/react-app/domains/session/sidebar/assistant-appearance";
import { assistantMessageSender } from "@/react-app/domains/session/sync/assistant-message-sender";

import { PromptCostRow } from "./cost-indicator";
import { useSessionCosts } from "@/react-app/domains/session/surface/session-costs";

// Memoised on the time value: every row re-rendered and re-formatted its
// timestamp on each streamed update.
const MessageTimestamp = React.memo(function MessageTimestamp({ created, className }: { created: number | null; className?: string }) {
  if (created === null) return null

  return (
    <span
      className={cn(
        "select-none whitespace-nowrap text-[11px] tabular-nums text-muted-foreground/70",
        className
      )}
      title={new Date(created).toLocaleString()}
    >
      {formatMessageTimestamp(created)}
    </span>
  )
})

interface ToolMessageProps {
  part: ToolUIPart | DynamicToolUIPart
}

/**
 * Error boundary around tool-part rendering. Tool inputs from streamed or
 * interrupted runs can violate their type contracts (partial/undefined
 * input); without this boundary a single bad part unmounts the entire app
 * (white screen). Seen in production on v0.15.3 via a todowrite part with
 * missing input.todos.
 */
class ToolMessage extends React.Component<ToolMessageProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown) {
    console.error("[tool-part] render failed", error)
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="text-xs text-muted-foreground">{t("message_list.tool_step_unavailable")}</div>
      )
    }
    return <ToolMessageInner part={this.props.part} />
  }
}

const ToolMessageInner = ({ part }: ToolMessageProps) => {
  if (part.type === "dynamic-tool" && ["view_create", "view_update", "view_read"].includes(part.toolName)) return <ViewToolCard part={part} />;
  if (part.type === "dynamic-tool" && APP_BUILD_TOOLS.includes(part.toolName)) return <AppBuildCard part={part} />;
  if (isBashToolPart(part)) {
    return <BashTool part={part} />
  }

  if (isEditToolPart(part)) {
    return <EditTool part={part} />
  }

  if (isWriteToolPart(part)) {
    return <WriteFileTool part={part} />
  }

  if (isReadToolPart(part)) {
    return <ReadFileTool part={part} />
  }

  if (isGrepToolPart(part)) {
    return <GrepTool part={part} />
  }

  if (isGlobToolPart(part)) {
    return <GlobTool part={part} />
  }

  if (isLspToolPart(part)) {
    return <LspTool part={part} />
  }

  if (isApplyPatchToolPart(part)) {
    return <ApplyPatchTool part={part} />
  }

  if (isSkillToolPart(part)) {
    return <SkillTool part={part} />
  }

  if (isTodoWriteToolPart(part)) {
    return <TodoWriteTool part={part} />
  }

  if (isWebFetchToolPart(part)) {
    return <WebfetchTool part={part} />
  }

  if (isWebSearchToolPart(part)) {
    return <WebsearchTool part={part} />
  }

  if (isQuestionToolPart(part)) {
    return <QuestionTool part={part} />
  }

  if (isEnvVarRequestToolPart(part)) {
    return <EnvVarRequestTool part={part} />
  }

  // Every LegalMemory call is a one-line step, running or finished. Only a
  // failure falls through to the generic card, where the error is readable.
  // Order matters: the results worth a card are claimed first, then every other
  // LegalMemory call collapses to a one-line step. Putting the catch-all first
  // swallowed the graph.
  if (isLegalMemoryGraphToolPart(part) && part.state === "output-available") {
    return <LegalMemoryGraphTool part={part} />
  }

  if (isLegalMemoryDownloadToolPart(part) && part.state === "output-available") {
    return <LegalMemoryDownloadTool part={part} />
  }

  if (isLegalMemoryToolPart(part) && part.state !== "output-error") {
    return <LegalMemoryActivityTool part={part} />
  }

  return <Tool toolPart={part} />
}


const isEmptyMessage = (message: UIMessage): boolean => message.parts.length === 0

type RetryStatus = Extract<SessionStatus, { type: "retry" }>
type UsageLimitRenderer = (error: string, messageId?: string, scope?: "web-search") => React.ReactNode
const UsageLimitRendererContext = React.createContext<UsageLimitRenderer | null>(null)
const EigenweltBudgetPlanContext = React.createContext<EigenweltBudgetPlan>(null)

function isSessionErrorMessage(message: UIMessage) {
  return message.id.startsWith(SYNTHETIC_SESSION_ERROR_MESSAGE_PREFIX)
}

const SessionErrorStatesContext = React.createContext<{ states: Map<string, ChatErrorCardState>; idle: boolean }>({ states: new Map(), idle: true })

interface FileMessageProps {
  part: FileUIPart
  tone: "user" | "assistant"
}

// TODO: Add tone to the file message
function FileMessage({ part }: FileMessageProps) {
  const { openTargets, onOpenTarget } = useOpenTargets()
  const title = getFileTitle(part)
  const badge = getMediaBadge(part)
  const metadata=part.providerMetadata?.opencode;
  const history=HistoricalAttachmentSchema.safeParse(metadata && typeof metadata==="object" && !Array.isArray(metadata) && "historicalAttachment" in metadata ? metadata.historicalAttachment:undefined).data;
  const isImage = history?.bytes!=="reference-only" && part.mediaType.startsWith("image/") && part.url

  if (isImage) {
    return (
      <Image
        src={part.url}
        alt={title}
        loading="lazy"
        decoding="async"
      />
    )
  }

  // Resolve the badge to the underlying file. Clicking opens it — the handler
  // picks the in-app viewer when the type is supported and the system default
  // app otherwise.
  const openTarget = onOpenTarget ? resolveFilePartOpenTarget(part, openTargets) : null

  const inner = (
    <>
      <DescriptiveButtonIcon>
        <FileIcon className="size-6 shrink-0" />
      </DescriptiveButtonIcon>
      <DescriptiveButtonContent className="gap-0">
        <DescriptiveButtonTitle>{title}</DescriptiveButtonTitle>
        {badge ? (
          <DescriptiveButtonDescription className="text-xs">
            {history?.bytes==="reference-only" ? t("message_list.historical_attachment"):badge}
          </DescriptiveButtonDescription>
        ) : null}
      </DescriptiveButtonContent>
    </>
  )

  const baseClassName =
    "flex h-auto w-fit min-w-0 max-w-full shrink items-center justify-start gap-2 rounded-xl border border-border ps-2 pe-4 py-1 text-left text-sm font-medium whitespace-normal"

  // Always render the badge as a clickable button. A file mention always gets an
  // interactive badge.
  if (onOpenTarget) {
    return (
      <button
        type="button"
        onClick={() => {
          if (openTarget) onOpenTarget(openTarget)
        }}
        title={history ? `${t("message_list.open_current_file",{label:title})}${history.bytes==="reference-only" ? ` · ${t("message_list.current_file_notice")}`:""}`:t("message_list.open_item", { label: title })}
        className={cn(baseClassName, "cursor-pointer transition-colors hover:bg-muted/60")}
      >
        {inner}
      </button>
    )
  }

  return <div className={baseClassName}>{inner}</div>
}

interface CopyMessageButtonProps {
  messages: UIMessage[]
}

function useCopyMessage() {
  const { workspaceId, legalworkClient } = useMessageList();
  const files = useProjectFiles();
  return React.useCallback((text: string) => copyMessageWithAttachments(text, file => {
    const source = legalworkClient && files?.identify(legalworkClient, workspaceId, file);
    return source && files ? { source, projectName: files.sourceProject(source).name } : null;
  }), [workspaceId, legalworkClient, files]);
}

function CopyMessageButton({ messages }: CopyMessageButtonProps) {
  const copyMessage = useCopyMessage();
  const [copied, setCopied] = React.useState(false)
  const text = React.useMemo(() => getMessagesText(messages), [messages])

  const onCopy = React.useCallback(async () => {
    if (!text) {
      return
    }

    try {
      await copyMessage(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // ignore clipboard failures
    }
  }, [text, copyMessage])

  if (!text) {
    return null
  }

  return (
    <MessageAction tooltip={copied ? t("message_list.copied") : t("common.copy")}>
      <Button
        variant="ghost"
        size="icon"
        aria-label={t("message_list.copy_message")}
        onClick={() => void onCopy()}
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </MessageAction>
  )
}

type AssistantMessageProps = {
  message: UIMessage
  isStreaming: boolean
  groups?: AssistantRenderGroup[]
}

function ChatMessageRow({ id, role, children }: { id: string; role: UIMessage["role"]; children: React.ReactNode }) {
  return <Message
    className={cn("flex w-full min-w-0 flex-col gap-2", role === "assistant" ? "items-start" : "items-end")}
    data-message-id={id}
    data-message-role={role}
  >{children}</Message>;
}

function UserMessageBubble({ children }: { children: React.ReactNode }) {
  return <MessageContent
    data-user-message-bubble=""
    className="relative bg-foreground/[0.06] text-foreground max-w-[85%] rounded-3xl px-5 py-2.5 whitespace-pre-wrap sm:max-w-[75%]"
  >{children}</MessageContent>;
}

function AssistantMessageBubble({ text, markdown = false }: { text: string; markdown?: boolean }) {
  return <MessageContent
    data-assistant-message-bubble=""
    className={cn("text-foreground prose w-full min-w-0 flex-1 rounded-lg bg-transparent p-0 [&>:last-child]:mb-0", !markdown && "whitespace-pre-wrap")}
    markdown={markdown}
  >{text}</MessageContent>;
}

const AssistantMessage = React.memo(
  ({ message, isStreaming, groups }: AssistantMessageProps) => {
    const { showThinking } = useMessageList()
    const assistantRenderGroups = React.useMemo(
      () => groups ?? getAssistantRenderGroups(message.parts, showThinking),
      [groups, message.parts, showThinking]
    )

    return (
      <ChatMessageRow id={message.id} role="assistant">
        <div className="group flex w-full flex-col gap-0 space-y-2">
          {assistantRenderGroups.map((group, index) => {
            if (group.kind === "text") {
              return (
                <AssistantMessageBubble key={`text-${index}`} text={group.text} markdown />
              )
            }

            if (group.kind === "reasoning") {
              return (
                <MessageContent
                  key={`reasoning-${index}`}
                  // chat-reasoning is an unstyled hook so embedders can
                  // target reasoning output (the Office pane hides it).
                  className="chat-reasoning text-muted-foreground prose w-full min-w-0 flex-1 rounded-lg bg-transparent p-0 [&>:last-child]:mb-0"
                  markdown
                >
                  {group.text}
                </MessageContent>
              )
            }

            if (group.kind === "legalmemory-card") return <ToolMessage key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "jev-search") return <JevSearchCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "review") return <ReviewToolCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "reviews") return <ReviewToolGroup key={group.parts[0].toolCallId} parts={group.parts} />;
            if (group.kind === "subagents") return <SubagentToolRows key={group.parts[0].toolCallId} parts={group.parts} />;

            if (group.kind === "calendar-event-draft") return <CalendarEventDraftToolCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "email-draft") return <EmailDraftToolCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "delegation") return <DelegationCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "assistant-file") return <AssistantFileCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "assistant-name") return <AssistantNameCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "scheduled-task") return <ScheduledTaskToolCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "calculation") return <CalculationToolCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "wiki-suggestion") return <WikiSuggestionCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "view") return <ViewToolCard key={group.part.toolCallId} part={group.part} />;
            if (group.kind === "app-build") return <AppBuildCard key={group.part.toolCallId} part={group.part} />;

            if (group.kind === "file") {
              return (
                <div key={`file-${index}`} className="w-full">
                  <FileMessage part={group.part} tone="assistant" />
                </div>
              )
            }

            return (
              <ToolRun key={group.parts.find(isToolUIPart)?.toolCallId ?? `tools-${index}`} parts={group.parts} active={isStreaming && index === assistantRenderGroups.length - 1} showDetails={showThinking} renderTool={(part) => <ToolMessage part={part} />} />
            )
          })}
        </div>
      </ChatMessageRow>
    )
  }
)

AssistantMessage.displayName = "AssistantMessage"

type UserMessageProps = {
  reaction?: string
  message: UIMessage
  isStreaming: boolean
}

const LEGACY_USER_MEMORY_INSTRUCTION_RE = /Read the downloaded LegalMemory copy at workspace path "[^"]+" before answering\. It is "([^"]+)" \((legalmemory:\/\/document\/[\w.:-]+), document_id [^)]+\)\. Use a document-capable tool appropriate for its format \(for example, extract or convert DOCX rather than reading it as plain text\)\. This is a local path reference, not a binary chat attachment\.\s*/g
const USER_RICH_TOKEN_RE = new RegExp(String.raw`(Load \[skill [^\]]+\] and follow its instructions\.|\[skill [^\]]+\]|\[[^\]\n]+\]\(legalmemory:\/\/document\/[\w.:-]+\)|${STORAGE_LINK_SOURCE}|${WORKSPACE_ATTACHMENT_LINK_SOURCE}|${TASK_REFERENCE_SOURCE})`)

function cleanUserMessageText(text: string) {
  return text.replace(
    LEGACY_USER_MEMORY_INSTRUCTION_RE,
    (_match, label: string, uri: string) => `[${label}](${uri}) `,
  )
}

function UserSkillChip(props: { name: string }) {
  return (
    <span className="mx-0.5 inline-flex items-center rounded-full border border-violet-6/35 bg-violet-3/20 px-2.5 py-1 text-xs font-medium text-violet-11 align-middle" title={t("message_list.skill_badge", { name: props.name })}>
      {props.name}
    </span>
  )
}

/** A task the message refers to by id. The title comes from this machine's
 *  run record, not from the message: the message carries only the id. A click
 *  opens the task in the side panel. */
function UserTaskChip(props: { taskId: string }) {
  const requestOpenTask = useRequestOpenTask();
  const title = useTaskRunStore((state) => state.runsByTaskId[props.taskId]?.taskTitle)
  return (
    <button
      type="button"
      className="mx-0.5 inline-flex max-w-72 items-center gap-1.5 rounded-full border border-blue-6/35 bg-blue-3/20 px-2.5 py-1 text-xs font-medium text-blue-11 align-middle transition-colors hover:bg-blue-3/40"
      title={t("message_list.open_task")}
      aria-label={t("message_list.task_badge", { id: props.taskId })}
      onClick={() => requestOpenTask(props.taskId, title ?? t("message_list.task_badge_fallback"))}
    >
      <Inbox className="size-3.5 shrink-0" />
      <span className="truncate">{title ?? t("message_list.task_badge_fallback")}</span>
      <ArrowUpRight className="size-3.5 shrink-0 opacity-70" />
    </button>
  )
}

function UserLegalMemoryChip(props: { label: string; documentId: string }) {
  return (
    <button
      type="button"
      className="mx-0.5 inline-flex max-w-72 items-center gap-1.5 rounded-full border border-indigo-6/60 bg-indigo-2/55 px-2.5 py-1 text-xs font-medium text-indigo-11 align-middle transition-colors hover:bg-indigo-3/70"
      title={t("message_list.open_item", { label: props.label })}
      onClick={() => {
        window.dispatchEvent(new CustomEvent(LEGALMEMORY_OPEN_EVENT, {
          detail: { documentId: props.documentId, label: props.label },
        }))
      }}
    >
      <FileIcon className="size-3.5 shrink-0" />
      <span className="truncate">{props.label}</span>
      <ArrowUpRight className="size-3.5 shrink-0 opacity-70" />
    </button>
  )
}

function UserStorageChip(props: { refItem: StorageRef }) {
  const { openTargets, onOpenTarget } = useOpenTargets()
  const { refItem } = props
  return (
    <button
      type="button"
      className="mx-0.5 inline-flex max-w-72 items-center gap-1.5 rounded-full border border-indigo-6/60 bg-indigo-2/55 px-2.5 py-1 text-xs font-medium text-indigo-11 align-middle transition-colors hover:bg-indigo-3/70"
      title={t("message_list.open_item", { label: refItem.label })}
      onClick={() => {
        // Prefer the copy already checked out into the workspace; fall back to
        // asking the surface to open it from the connection.
        const target = refItem.localPath ? resolvePathOpenTarget(refItem.localPath, openTargets, "attachment") : null
        if (target) {
          onOpenTarget?.(target)
          return
        }
        window.dispatchEvent(new CustomEvent(STORAGE_OPEN_EVENT, {
          detail: { connectionId: refItem.connectionId, path: refItem.path, label: refItem.label },
        }))
      }}
    >
      <FileIcon className="size-3.5 shrink-0" />
      <span className="truncate">{refItem.label}</span>
      <ArrowUpRight className="size-3.5 shrink-0 opacity-70" />
    </button>
  )
}

function UserWorkspaceAttachmentChip(props: { name: string; path: string }) {
  const { openTargets, onOpenTarget } = useOpenTargets()
  return (
    <button
      type="button"
      className="mx-0.5 inline-flex max-w-72 items-center gap-1.5 rounded-full border border-gray-6 bg-gray-3 px-2.5 py-1 text-xs font-medium text-gray-11 align-middle transition-colors hover:bg-gray-4"
      title={t("message_list.open_item", { label: props.name })}
      onClick={() => {
        const target = resolvePathOpenTarget(props.path, openTargets, "attachment")
        if (target) onOpenTarget?.(target)
      }}
    >
      <FileIcon className="size-3.5 shrink-0" />
      <span className="truncate">{props.name}</span>
      <ArrowUpRight className="size-3.5 shrink-0 opacity-70" />
    </button>
  )
}

function renderUserTextWithReferenceChips(rawText: string) {
  const text = cleanUserMessageText(rawText)
  if (!USER_RICH_TOKEN_RE.test(text)) return text
  let offset = 0
  return text.split(USER_RICH_TOKEN_RE).map((segment) => {
    const key = `${offset}:${segment}`
    offset += segment.length
    const attachment = parseWorkspaceAttachmentLink(segment)
    if (attachment) return <UserWorkspaceAttachmentChip key={key} {...attachment} />
    const taskReference = parseTaskReference(segment)
    if (taskReference) return <UserTaskChip key={key} taskId={taskReference.taskId} />
    const skillMatch = segment.match(/^(?:Load )?\[skill ([^\]]+)\](?: and follow its instructions\.)?$/)
    if (skillMatch?.[1]) return <UserSkillChip key={key} name={skillMatch[1]} />
    const storageRef = parseStorageRefLink(segment)
    if (storageRef) return <UserStorageChip key={key} refItem={storageRef} />
    const memoryMatch = segment.match(/^\[([^\]\n]+)\]\((legalmemory:\/\/document\/[\w.:-]+)\)$/)
    if (memoryMatch?.[1] && memoryMatch[2]) {
      const ref = parseLegalMemoryRef(memoryMatch[2])
      if (ref?.kind === "document") {
        return <UserLegalMemoryChip key={key} label={memoryMatch[1]} documentId={ref.id} />
      }
    }
    return <React.Fragment key={key}>{segment}</React.Fragment>
  })
}

function renderUserMessageText(message: UIMessage) {
  return message.parts.flatMap((part, index) => {
    if (part.type !== "text") return [];
    const metadata = part.providerMetadata?.opencode;
    const { integrations } = integrationMessageMetadata(metadata);
    return splitIntegrationMessage(part.text, integrations, metadata?.legacyIntegrationSpacing === true).map((segment, segmentIndex) =>
      typeof segment === "string" ? <React.Fragment key={`${index}:${segmentIndex}`}>{renderUserTextWithReferenceChips(segment)}</React.Fragment> :
        <span key={`${index}:${segmentIndex}`} data-integration-chip={segment.kind} title={segment.label} className="inline-flex max-w-full items-center rounded-full border border-gray-6 bg-gray-3 px-2.5 py-1 text-xs font-medium text-gray-11 align-middle"><span className="truncate">@{segment.label}</span></span>,
    );
  });
}

const UserMessage = React.memo(
  ({ message: sourceMessage, isStreaming, reaction }: UserMessageProps) => {
    const copyMessage = useCopyMessage();
    const { message, files } = React.useMemo(() => assistantHandoffPresentation(sourceMessage), [sourceMessage])
    const { onRevertToUserMessage, onForkAtMessage, onEditUserMessage, readOnly, assistantChat } = useMessageList()
    const messageText = React.useMemo(() => cleanUserMessageText(getMessagesText([message])), [message])
    const localOutgoing = isLocalOutgoingMessage(sourceMessage)
    const preparingAttachments = preparingAttachmentNames(sourceMessage)
    const sender = assistantMessageSender(message)
    const assistantScheduledRun = scheduledRunOf(message)
    const scheduledRun = React.useMemo(() => parseScheduledRunMessage(message), [message])

    return (
      <ChatMessageRow id={message.id} role={message.role}>
        <ContextMenu>
          <ContextMenuTrigger
            className="select-text"
            render={
              <div className={cn("group relative flex w-full flex-col items-end gap-1", assistantChat && "pb-5")}>
                {sender && <div className="mb-1 flex max-w-[85%] items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground sm:max-w-[75%]">
                  <AssistantAvatar icon={sender.icon} className="size-4 text-[16px] text-blue-10" />
                  <span className="min-w-0 break-words">{t("assistant.sent_by", { name: sender.name ?? t("assistant.title") })}</span>
                </div>}
                {message.parts.filter(isFileUIPart).map((part, index) => (
                  <FileMessage key={`${part.url}-${index}`} part={part} tone="user" />
                ))}
                {assistantChat && assistantScheduledRun && !scheduledRun?.taskId ? <ScheduledRunCard run={assistantScheduledRun} created={getMessageCreated(message)} /> : scheduledRun ? <div className="w-full max-w-[85%] sm:max-w-[75%]"><ScheduledTaskRunCard run={scheduledRun} /></div> : preparingAttachments.length > 0 || message.parts.some((part) => part.type === "text" && part.text) ? (
                  <UserMessageBubble>
                    {preparingAttachments.map((name, index) => <span key={`${index}:${name}`} data-preparing-attachment="" title={name} className="mr-1 inline-flex max-w-full items-center gap-1.5 rounded-full border border-gray-6 px-2.5 py-1 text-xs font-medium align-middle"><FileIcon className="size-3.5 shrink-0" /><span className="truncate">{name}</span></span>)}
                    {renderUserMessageText(message)}
                    {preparingAttachments.length > 0 && <div role="status" className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"><LoaderCircle className="size-3 animate-spin" />{t("composer.preparing_attachments")}</div>}
                    {reaction && <span role="img" aria-label={t("assistant.reaction", { emoji: reaction })} data-assistant-reaction="" className="absolute -top-3 -left-3 flex h-7 min-w-8 items-center justify-center rounded-full border-2 border-background bg-muted px-1.5 text-base shadow-sm">{reaction}</span>}
                  </UserMessageBubble>
                ) : null}
                {files.map(file => <AssistantSharedFileCard key={file.path} file={{ path: file.path, title: file.name, filename: file.name, description: t("assistant.shared_with_project") }} />)}
                <MessageActions
                  className={cn(
                    "flex items-center gap-0 opacity-0 transition-opacity duration-[var(--lw-duration-fast)] group-hover:opacity-100 focus-within:opacity-100",
                    assistantChat && "pointer-events-none absolute right-0 -bottom-4 z-10 group-hover:pointer-events-auto focus-within:pointer-events-auto"
                  )}
                >
                  <MessageTimestamp created={getMessageCreated(message)} className="mr-1.5" />
                  <CopyMessageButton messages={[message]} />
                  {messageText && !localOutgoing && (assistantChat || !isStreaming) ? (
                    <MessageAction tooltip={t("message_list.edit_message")}>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t("message_list.edit_message")}
                        disabled={readOnly}
                        onClick={() => onEditUserMessage(message.id, messageText)}
                      >
                        <Pencil />
                      </Button>
                    </MessageAction>
                  ) : null}
                  {!assistantChat && !isStreaming && <><MessageAction tooltip={t("message_list.branch_in_new_chat")}>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t("message_list.branch_in_new_chat")}
                      disabled={readOnly}
                      onClick={() => onForkAtMessage(message.id)}
                    >
                      <Split className="rotate-90" />
                    </Button>
                  </MessageAction>
                  <MessageAction tooltip={t("message_list.revert")}>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t("message_list.revert")}
                      disabled={readOnly}
                      onClick={() => onRevertToUserMessage(message.id)}
                    >
                      <Undo2 />
                    </Button>
                  </MessageAction></>}
                </MessageActions>
              </div>
            }
          />
          <ContextMenuContent className="w-56">
            {messageText && !localOutgoing ? (
              <ContextMenuItem disabled={readOnly} onClick={() => onEditUserMessage(message.id, messageText)}>
                <Pencil className="size-4" />
                {t("message_list.edit_message")}
              </ContextMenuItem>
            ) : null}
            {messageText ? (
              <ContextMenuItem onClick={() => void copyMessage(messageText)}>
                <Copy className="size-4" />
                {t("common.copy")}
              </ContextMenuItem>
            ) : null}
            {!assistantChat && <><ContextMenuItem disabled={readOnly} onClick={() => onForkAtMessage(message.id)}>
              <Split className="size-4 rotate-90" />
              {t("message_list.branch_in_new_chat")}
            </ContextMenuItem>
            <ContextMenuItem disabled={readOnly} onClick={() => onRevertToUserMessage(message.id)}>
              <Undo2 className="size-4" />
              {t("message_list.revert")}
            </ContextMenuItem></>}
          </ContextMenuContent>
        </ContextMenu>
      </ChatMessageRow>
    )
  }
)

UserMessage.displayName = "UserMessage"

type MessageComponentProps = AssistantMessageProps & {
  reaction?: string
}

const MessageComponent = React.memo(
  ({ message, isStreaming, reaction, groups }: MessageComponentProps) => {
    if (isSessionErrorMessage(message)) {
      const metadata = message.metadata;
      if (metadata && typeof metadata === "object" && "opencode" in metadata &&
          metadata.opencode && typeof metadata.opencode === "object" &&
          "stopped" in metadata.opencode && metadata.opencode.stopped === true) {
        return <Message className="text-sm text-muted-foreground">{getMessagesText([message]) || t("chat.stopped")}</Message>;
      }
      return <ErrorMessage error={getMessagesText([message]) || t("session.failed")} messageId={message.id} info={sessionErrorInfo(message)} />
    }

    if (isEmptyMessage(message) && !isStreaming) return null

    if (message.role === "assistant") {
      return <AssistantMessage message={message} isStreaming={isStreaming} groups={groups} />
    }

    return (
      <UserMessage
        reaction={reaction}
        message={message}
        isStreaming={isStreaming}
      />
    )
  }
)

MessageComponent.displayName = "MessageComponent"

const LoadingMessage = React.memo(({ activeTool }: { activeTool?: ToolUIPart | DynamicToolUIPart }) => {
  const label = useActivityLabel(activeTool ? getToolRunActivityLabel(activeTool) : t("session.thinking"), !activeTool);
  return (
    <Message className="flex w-full min-w-0 flex-col items-start gap-2">
      <div className="group flex w-full flex-col gap-0">
        <PendingStatus label={label} />
      </div>
    </Message>
  )
})

LoadingMessage.displayName = "LoadingMessage"

interface ErrorMessageProps {
  error: string
  messageId?: string
  info?: ChatErrorInfo
  scope?: "web-search"
}

function ErrorMessage({ error, messageId, info, scope }: ErrorMessageProps) {
  const eigenweltPlan = React.useContext(EigenweltBudgetPlanContext)
  const renderUsageLimit = React.useContext(UsageLimitRendererContext)
  const { states, idle } = React.useContext(SessionErrorStatesContext)
  const recovery = renderUsageLimit?.(error, messageId, scope)
  if (recovery) return <Message className="not-prose w-full">{recovery}</Message>
  if (isEigenweltBudgetExceededErrorText(error)) {
    return <BudgetExceededMessage plan={eigenweltPlan} />
  }
  return (
    <Message className="not-prose flex w-full min-w-0 flex-col items-start gap-2">
      <ChatErrorCard text={error} info={info} state={messageId ? states.get(messageId) ?? "latest" : undefined} idle={idle} />
    </Message>
  )
}

/**
 * Terminal card for an Eigenwelt budget stop (the app aborts the run after
 * the allowed retries — see app/lib/eigenwelt-budget). Plus can upgrade to
 * Pro; Pro sees the reached limit without another upsell.
 */
function BudgetExceededMessage({ plan }: { plan: EigenweltBudgetPlan }) {
  const display = eigenweltBudgetLimitDisplay(plan)
  return (
    <Message className="not-prose flex w-full min-w-0 flex-col items-start gap-2">
      <div className="flex w-full min-w-0 flex-col gap-2 rounded-lg border border-dls-border bg-dls-surface px-4 py-3">
        <div className="flex items-start gap-2">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-700" />
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-medium text-foreground">
              {display.title}
            </p>
            <p className="text-sm text-muted-foreground">{display.body}</p>
          </div>
        </div>
        {display.upgradeLabel ? (
          <div className="ml-6">
            <Button
              size="sm"
              className="h-7 text-xs"
              onClick={() => void openDesktopUrl(eigenweltBillingUrl(eigenweltPremiumPlatformUrl()))}
            >
              {display.upgradeLabel}
            </Button>
          </div>
        ) : null}
      </div>
    </Message>
  )
}


const isMessageEmptyGroup = (messages: UIMessageWithIndex[]) =>
  messages.every(message => isEmptyMessage(message.message));

const getRenderableMessages = (messages: UIMessageWithIndex[]) =>
  messages.flatMap((item) => {
    const renderableMessage = getRenderableMessage(item.message);

    return renderableMessage ? [{ ...item, message: renderableMessage }] : []
  })

function getRenderableMessage(message: UIMessage) {
  const parts = message.parts.filter((part) => part.type === "text" || part.type === "file");

  return parts.length > 0 ? { ...message, parts } : null;
}

function MessageArtifacts(props: { message: UIMessage }) {
  const { assistantChat } = useMessageList();
  if (assistantChat) return null;
  return <ArtifactList messages={[props.message]} includeTargetFallbacks={false} />;
}

/** A stable empty list, so a tasks-only strip does not re-derive artifacts on every render. */
const EMPTY_MESSAGES: UIMessage[] = []

type TranscriptScrollRef = React.RefObject<HTMLDivElement | null>
type TurnRow = UIMessageWithIndex & { groups?: AssistantRenderGroup[] }

// Split after grouping so prose and tools in one engine message behave the
// same as a turn spread over several messages. Never bury an unfinished step.
function completedTurn(items: UIMessageWithIndex[], displayItems: UIMessageWithIndex[], showThinking: boolean) {
  const answer = displayItems.at(-1)
  if (!answer || displayItems.length < 2) return
  if (!answer.message.parts.some(part => part.type === "text" && part.text.trim())) return
  if (!displayItems.some(({ message }) => message.parts.some(part => isToolUIPart(part) || part.type === "reasoning"))) return
  for (const { message } of items) {
    if (isSessionErrorMessage(message)) return
    if (message.parts.some(part => isToolUIPart(part)
      ? isToolPartInFlight(part) || part.state === "approval-requested" || part.state === "approval-responded"
      : part.type === "text" && part.state === "streaming")) return
  }
  // A single execute call can produce both activity and several interactive
  // results. Keep each result in its original keyed row so edits survive settling.
  const work: TurnRow[] = []
  const visible: TurnRow[] = []
  let failures = 0
  let denied = false
  for (const item of displayItems.slice(0, -1)) {
    const { details, results } = splitCompletedGroups(item.message.parts, showThinking)
    for (const group of details) {
      if (group.kind !== "tools") continue
      for (const part of group.parts) {
        if (!isToolUIPart(part)) continue
        denied ||= isToolPermissionDenied(part)
        failures += toolFailureCount(part)
      }
    }
    if (details.length) {
      const message = results.length ? { ...item.message, id: `${item.message.id}:work` } : item.message
      work.push({ ...item, message, groups: details })
    }
    if (results.length) visible.push({ ...item, groups: results })
  }
  if (!work.length) return
  visible.push(answer)
  return { answer, work, visible, failures, denied }
}

function CompletedWork({ first, last, failures, denied, scrollRef, children }: {
  first: UIMessage
  last: UIMessage
  failures: number
  denied: boolean
  scrollRef?: TranscriptScrollRef
  children: React.ReactNode
}) {
  const { sessionId } = useMessageList()
  const completed = getMessageTime(last, "completedAt")
  const label = [
    turnWorkLabel(getMessageCreated(first), completed),
    failures > 0 && t(failures === 1 ? "tool_run.failed_action_one" : "tool_run.failed_action", { count: failures }),
    denied && t("tool_run.permission_denied"),
  ].filter(Boolean).join(" · ")
  const pinnedAt = React.useRef<number | null>(null)
  // Mount on first use, then preserve each nested disclosure's own state.
  const [hasOpened, setHasOpened] = React.useState(false)

  // Expanding a long turn should keep the disclosure in view, even when the
  // transcript was following the latest answer before the click.
  function onOpenChange(open: boolean) {
    if (open) setHasOpened(true)
    const container = scrollRef?.current
    if (!container) return
    const scroll = useSessionScrollStore.getState()
    if (open) {
      pinnedAt.current = selectSessionIsStickyBottom(scroll.sessions, sessionId) ? container.scrollTop : null
      if (pinnedAt.current !== null) scroll.setManualScroll(sessionId, container.scrollTop, null)
    } else if (pinnedAt.current === container.scrollTop) {
      scroll.setStickyBottom(sessionId, null)
    }
  }

  return (
    <Collapsible onOpenChange={onOpenChange} className="w-full min-w-0 border-b border-border/60">
      <CollapsibleTrigger data-turn-work aria-label={label}
        className="group/work flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-sm py-1.5 text-left text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="tabular-nums">{label}</span>
        <ChevronRight className="size-4 shrink-0 transition-transform group-data-panel-open/work:rotate-90 motion-reduce:transition-none" aria-hidden />
        <MessageTimestamp created={completed ?? getMessageCreated(last)} className="ml-auto" />
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted={hasOpened}>
        <div className="flex min-w-0 flex-col gap-2 pb-3 pt-1">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

interface AssistantMessageGroupProps {
  items: UIMessageWithIndex[]
  /** Index of the transcript's last message; -1 for groups that cannot hold it. */
  lastMessageIndex: number
  /** The user message this turn answers. */
  promptId?: string
  settled: boolean
  scrollRef?: TranscriptScrollRef
  isStreaming: boolean
  showTyping?: boolean
}

function sameGroupItems(a: UIMessageWithIndex[], b: UIMessageWithIndex[]) {
  return a.length === b.length && a.every((item, index) => item.message === b[index]?.message && item.index === b[index]?.index)
}

// Groups are rebuilt on every transcript update; only a group whose messages
// changed re-renders, so a streamed token touches the live turn alone.
const MessageGroup = React.memo(function MessageGroup({
  items,
  lastMessageIndex,
  promptId,
  settled,
  scrollRef,
  isStreaming,
  showTyping = false,
}: AssistantMessageGroupProps) {
  const { onRevertToUserMessage, onForkAtMessage, legalworkClient, workspaceId, showThinking, readOnly, assistantChat } = useMessageList()
  const showCosts = useSessionCosts() !== null;
  const displayItems = React.useMemo(() => groupAssistantToolRuns(items, showThinking), [items, showThinking])
  const completed = React.useMemo(() => settled && !assistantChat ? completedTurn(items, displayItems, showThinking) : undefined,
    [settled, assistantChat, items, displayItems, showThinking])
  const searchLimit = webSearchUsageLimitError(items.flatMap(item => item.message.parts));
  const lastItem = items[items.length - 1]
  const isLiveGroup = isStreaming && lastItem?.index === lastMessageIndex
  // Every document this turn's LegalMemory calls returned, read from the tool
  // results rather than from anything the model wrote.
  const legalMemoryDocuments = React.useMemo(
    () => assistantChat ? [] :
      collectLegalMemoryDocuments(
        legalMemoryOutputsOf(items.flatMap(item => item.message.parts)),
      ),
    [items, assistantChat],
  )
  // The tasks this turn filed, likewise read off the tool results and shown
  // once, under the finished answer — the tool call and the prose that
  // follows it are separate messages, so a per-message strip would put the
  // task under the step that ran the tool rather than at the end.
  const filedTasks = React.useMemo(
    () => assistantChat ? [] : filedTasksOf(items.flatMap((item) => item.message.parts)),
    [items, assistantChat],
  )
  // Branch/revert must target a real server-side message id. Synthetic
  // client-side messages (e.g. session errors) don't exist on the server and
  // silently corrupt fork/revert boundaries.
  const lastRealItem = items.findLast((item) => !isSessionErrorMessage(item.message))
  if (!lastItem || isMessageEmptyGroup(items)) return null

  const answer = completed?.answer
  const visibleItems = completed?.visible ?? displayItems
  const renderableItems = getRenderableMessages(answer ? [answer] : items)
  const hasText = renderableItems.some((item) => item.message.parts.some((part) => part.type === "text" && part.text.trim()))

  const renderItem = (item: TurnRow) => {
    return (
      <div key={item.message.id} data-source-message-id={items.find(entry => entry.index === item.index)?.message.id}>
        <MessageComponent
          message={item.message}
          groups={item.groups}
          isStreaming={isLiveGroup && item === displayItems.at(-1)}
        />
      </div>
    )
  }

  return (
      <div className={cn("relative flex flex-col gap-2 group/message-group", assistantChat && !showCosts && "pb-5")}>
      {completed && (
        <CompletedWork first={items[0].message} last={completed.answer.message} failures={completed.failures} denied={completed.denied} scrollRef={scrollRef}>
          {completed.work.map(renderItem)}
        </CompletedWork>
      )}
      {visibleItems.map(renderItem)}
      {searchLimit && !items.some(item => isSessionErrorMessage(item.message) && parseProviderUsageLimit(getMessagesText([item.message]))?.providerId === "eigenwelt") && <ErrorMessage error={searchLimit} scope="web-search" />}
      {assistantChat && <AssistantLinkedFileCards messages={items.map(item => item.message)} />}
      {filedTasks.length > 0 ? <ArtifactList messages={EMPTY_MESSAGES} tasks={filedTasks} /> : null}
      {/* Only fetch a graph if the turn didn't already return one for this document. */}
      {legalMemoryDocuments.length > 0 ? <div className="w-full min-w-0">
        {!items.some(({ message }) => message.parts.some(part => inlineGraphRoot(part) === legalMemoryDocuments[0].documentId)) && (
          <LegalMemoryMatterGraph
            rootDocumentId={legalMemoryDocuments[0].documentId}
            streaming={isStreaming}
            client={legalworkClient}
            workspaceId={workspaceId}
          />
        )}
        <LegalMemorySourcesCard
          documents={legalMemoryDocuments}
          streaming={isStreaming}
        />
      </div> : null}
      {(hasText || showCosts) && !showTyping && (assistantChat || !isLiveGroup) && (
        <PromptCostRow messageIds={items.map(item => item.message.id)}
          promptId={promptId} busy={isLiveGroup}
          className={cn(
          "flex min-w-0 flex-wrap items-center gap-2 transition-opacity duration-[var(--lw-duration-fast)]",
          !showCosts && "opacity-0 group-hover/message-group:opacity-100 focus-within:opacity-100",
          assistantChat && !showCosts
            ? "pointer-events-none absolute left-0 -bottom-4 z-10 group-hover/message-group:pointer-events-auto focus-within:pointer-events-auto"
            : "w-full"
        )}>
          {hasText && <MessageActions className="flex shrink-0 gap-0">
            <CopyMessageButton messages={renderableItems.map((item) => item.message)} />
            {lastRealItem && !assistantChat && !isStreaming ? (
              <>
                <MessageAction tooltip={t("message_list.branch_in_new_chat")}>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t("message_list.branch_in_new_chat")}
                    disabled={readOnly}
                    onClick={() => onForkAtMessage(lastRealItem.message.id)}
                  >
                    <Split className="rotate-90" />
                  </Button>
                </MessageAction>
                <MessageAction tooltip={t("message_list.revert")}>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t("message_list.revert")}
                    disabled={readOnly}
                    onClick={() => onRevertToUserMessage(lastRealItem.message.id)}
                  >
                    <Undo2 />
                  </Button>
                </MessageAction>
              </>
            ) : null}
          </MessageActions>}
          {!answer && <MessageTimestamp created={getMessageCreated(lastItem.message)} />}
          {/* <MessageSources messages={items.map((item) => item.message)} /> */}
        </PromptCostRow>
      )}
      </div>
  )
}, (previous, next) => previous.lastMessageIndex === next.lastMessageIndex && previous.promptId === next.promptId &&
  previous.settled === next.settled && previous.scrollRef === next.scrollRef &&
  previous.isStreaming === next.isStreaming && previous.showTyping === next.showTyping && sameGroupItems(previous.items, next.items))

interface SessionMessageListProps {
  showWelcome?: boolean
  welcomeVariant?: "support"
  renderUsageLimit?: UsageLimitRenderer

  eigenweltPlan?: EigenweltBudgetPlan
  messages: UIMessage[]
  status: ThreadStatus
  /** Active text generation, computed before complete-bubble buffering. */
  assistantTyping?: boolean
  retryStatus?: RetryStatus | null
  /** The transcript's scroll container. When given, only rows near the viewport are rendered. */
  scrollRef?: TranscriptScrollRef
}

type PlainTextMessageListProps = {
  plainText: true
  messages: ReadonlyArray<{ id: string; role: "user" | "assistant"; text: string }>
}

const messageListClass = "flex flex-col gap-2 @container/message-list";

export function MessageList(props: SessionMessageListProps | PlainTextMessageListProps) {
  if ("plainText" in props) {
    // A device-local transcript has no project tools, attachments or chat session.
    return <div className={messageListClass}>{props.messages.map(message => (
      <ChatMessageRow key={message.id} id={message.id} role={message.role}>
        {message.role === "user"
          ? <UserMessageBubble>{message.text}</UserMessageBubble>
          : <AssistantMessageBubble text={message.text} />}
      </ChatMessageRow>
    ))}</div>;
  }
  return <SessionMessageList {...props} />;
}

type MessageListItem = ReturnType<typeof groupMessages>[number]
const itemMessages = (item: MessageListItem) => isMessageGroup(item) ? item.messages.map(entry => entry.message) : [item.message]
const itemKey = (item: MessageListItem) => (isMessageGroup(item) ? item.messages[0]?.message.id : item.message.id) ?? "empty-assistant-group"
const itemMessageIds = (item: MessageListItem) => itemMessages(item).map(message => message.id)
const estimateItemSize = (item: MessageListItem) => isMessageGroup(item) ? 320 : 96

function SessionMessageList({ showWelcome = true, welcomeVariant, eigenweltPlan = null, messages: rawMessages, status, assistantTyping, retryStatus, renderUsageLimit, scrollRef }: SessionMessageListProps) {
  const { assistantChat, showThinking, sessionId } = useMessageList();
  const messages = React.useMemo(() => assistantChat ? assistantChatMessages(rawMessages) : rawMessages, [assistantChat, rawMessages]);
  const reactions = React.useMemo(() => assistantChat ? assistantReactions(rawMessages) : new Map<string, string>(), [assistantChat, rawMessages]);
  useViewGenerations(messages, status);
  useWikiSuggestions(messages, status !== "ready");
  const isStreaming = status === "streaming" || status === "retrying"
  const items = React.useMemo(() => groupMessages(messages, status), [messages, status]);
  const promptIds = React.useMemo(() => {
    const ids = new Map<(typeof items)[number], string>()
    let prompt: string | undefined
    for (const item of items) {
      if (!isMessageGroup(item)) { if (item.message.role === "user") prompt = item.message.id; continue }
      if (prompt) ids.set(item, prompt)
    }
    return ids
  }, [items]);
  const error = useSessionErrorMessage();
  const hasSessionErrorMessage = React.useMemo(() => messages.some(isSessionErrorMessage), [messages])
  const errorStates = React.useMemo(() => ({ states: sessionErrorStates(messages), idle: status === "ready" }), [messages, status])
  const showAssistantTyping = assistantChat && (status === "submitted" || status === "streaming") && !error &&
    (assistantTyping ?? assistantIsWriting(rawMessages, null, true))
  const lastItem = items.at(-1)
  const activeTool = lastItem && isMessageGroup(lastItem)
    ? lastItem.messages.flatMap(item => item.message.parts).filter(isToolUIPart).findLast(isToolPartInFlight)
    : undefined;
  const hasActivityTail = React.useMemo(() => {
    return lastItem && isMessageGroup(lastItem) && hasToolRunTail(lastItem.messages, showThinking);
  }, [lastItem, showThinking]);

  const renderItem = (item: MessageListItem) => {
    if (isMessageGroup(item)) {
      return (
        <MessageGroup
          key={itemKey(item)}
          items={item.messages}
          lastMessageIndex={item === lastItem ? messages.length - 1 : -1}
          promptId={promptIds.get(item)}
          settled={item !== lastItem || (status === "ready" && !error)}
          scrollRef={scrollRef}
          isStreaming={isStreaming}
          showTyping={showAssistantTyping && item === lastItem}
        />
      )
    }

    const isLastMessage = item.index === messages.length - 1

    return (
      <div key={item.message.id}>
        <MessageComponent
          message={item.message}
          reaction={reactions.get(item.message.id)}
          isStreaming={isLastMessage && isStreaming}
        />
      </div>
    )
  }

  return (
    <UsageLimitRendererContext.Provider value={renderUsageLimit ?? null}>
    <EigenweltBudgetPlanContext.Provider value={eigenweltPlan}>
    <SessionErrorStatesContext.Provider value={errorStates}>
    <div className={messageListClass}>
      {showWelcome && messages.length === 0 && <SessionWelcome variant={welcomeVariant} />}

      {scrollRef ? (
        <VirtualTranscript items={items} scrollRef={scrollRef} sessionId={sessionId} itemKey={itemKey}
          messageIds={itemMessageIds} estimateSize={estimateItemSize} renderItem={renderItem} />
      ) : items.map(renderItem)}


      {assistantChat ? (showAssistantTyping && <AssistantTypingBubble key="assistant-typing" />) : status === "streaming" && !hasActivityTail && <LoadingMessage activeTool={activeTool} />}
      {retryStatus ? <Message className="not-prose flex w-full min-w-0"><RetryStatusCard status={retryStatus} /></Message> : null}
      {error && !hasSessionErrorMessage ? <ErrorMessage error={error} /> : null}
    </div>
    </SessionErrorStatesContext.Provider>
    </EigenweltBudgetPlanContext.Provider>
    </UsageLimitRendererContext.Provider>
  )
}
