import { isCalendarEventDraftTool } from "./calendar-event-draft-card";
import { isEmailDraftTool } from "./email-draft-card";
import { suggestionOutcome, suggestionTools } from "@/react-app/domains/wiki/wiki-suggestion-model";
import { isAssistantFileTool } from "./assistant-chat-presentation";
import { isDelegationTool } from "./delegation-card";
import { isAssistantNameTool } from "./assistant-name-card";
import { isScheduledTaskTool } from "./scheduled-task-card";
import { isCalculationTool } from "./calculation/calculation-card";
import { shouldRenderJevSearchCard, jevSearchIdentity, withLatestJevSearchProgress } from "./review/jev-search-card";
import { isReviewCardTool, reviewCardIdentity } from "./review/review-tool";
import { isSubagentTool } from "./subagent-tool";
import { isLegalMemoryDownloadToolPart, isLegalMemoryGraphToolPart } from "@/lib/build-in-tools";
import { parseLegalMemoryDownload } from "@/lib/legalmemory-download";
import { parseLegalMemoryGraph } from "@/lib/legalmemory-graph";
import { APP_BUILD_TOOLS, appBuildPath } from "@/react-app/domains/apps/app-build-part";
import { viewToolOutcome } from "@/react-app/domains/views/view-generation";
import { isReasoningUIPart, isToolUIPart, type DynamicToolUIPart, type FileUIPart, type ReasoningUIPart, type ToolUIPart, type UIMessage } from "ai"
import type { ThreadStatus } from "@/lib/messages"
import { currentLocale, t } from "@/i18n";
import { attachmentFilename } from "@/app/lib/attachment-filename";

interface MessageGroup {
  messages: UIMessageWithIndex[]
}

export type UIMessageWithIndex = { index: number, message: UIMessage }
type MessageListItem = MessageGroup | UIMessageWithIndex

function getMessageText(message: UIMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim()
}

export function getMessagesText(messages: UIMessage[]): string {
  return messages
    .map(getMessageText)
    .filter(Boolean)
    .join("\n\n")
}

export function getLastTextPart(message: UIMessage): UIMessage | null {
  const lastTextPart = message.parts.findLast((part) => part.type === "text")

  return lastTextPart ? { ...message, parts: [lastTextPart] } : null
}

export function getFileTitle(part: FileUIPart) {
  if (part.filename) {
    return attachmentFilename(part.filename.replaceAll("\\", "/"))
  }

  if (part.url.startsWith("data:")) {
    return t("tool.attached_file")
  }

  return attachmentFilename(part.url.replaceAll("\\", "/")) || "File"
}

export function getMediaBadge(part: FileUIPart) {
  if (part.mediaType && part.mediaType !== "application/octet-stream") {
    return part.mediaType.replace(/^application\//, "").replace(/^text\//, "").toUpperCase()
  }

  return part.filename?.split(".").pop()?.toUpperCase() ?? null
}

export function getMessageTime(message: UIMessage, field: "created" | "completedAt"): number | null {
  const metadata: unknown = message.metadata
  if (!metadata || typeof metadata !== "object" || !("opencode" in metadata)) return null

  const opencode: unknown = metadata.opencode
  if (!opencode || typeof opencode !== "object") return null

  const value: unknown = Reflect.get(opencode, field)
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function getMessageCreated(message: UIMessage) {
  return getMessageTime(message, "created")
}

const durationFormats = new Map<string, Intl.NumberFormat>()

function durationUnit(value: number, unit: "hour" | "minute" | "second") {
  if (!value) return ""
  const locale = currentLocale()
  const key = `${locale}:${unit}`
  let format = durationFormats.get(key)
  if (!format) {
    format = new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow", maximumFractionDigits: 1 })
    durationFormats.set(key, format)
  }
  return format.format(value)
}

// Use saved engine times so the duration stays the same when reopening a chat.
export function turnWorkLabel(start: number | null, end: number | null) {
  if (start === null || end === null || end <= start) return t("tool_run.work_details")
  const elapsed = end - start
  const seconds = elapsed < 10_000 ? Math.max(0.1, Math.round(elapsed / 100) / 10) : Math.round(elapsed / 1000)
  const duration = [
    durationUnit(Math.floor(seconds / 3600), "hour"),
    durationUnit(Math.floor(seconds / 60) % 60, "minute"),
    durationUnit(seconds % 60, "second"),
  ].filter(Boolean).join(" ")
  return t("tool_run.worked_for", { duration })
}

// Formatters are costly to create; toLocale*String builds a new one per call.
// The default locale does not change while the window is open.
let timestampFormats: { time: Intl.DateTimeFormat; day: Intl.DateTimeFormat; dayYear: Intl.DateTimeFormat } | null = null

export function formatMessageTimestamp(timestampMs: number): string {
  timestampFormats ??= {
    time: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }),
    day: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }),
    dayYear: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }),
  }
  const date = new Date(timestampMs)
  const now = new Date()
  const time = timestampFormats.time.format(date)

  if (date.toDateString() === now.toDateString()) {
    return time
  }

  const day = (date.getFullYear() === now.getFullYear() ? timestampFormats.day : timestampFormats.dayYear).format(date)

  return `${day}, ${time}`
}

export function isMessageGroup(item: MessageListItem): item is MessageGroup {
  return "messages" in item
}

export function isCompactionMessage(message: UIMessage) {
  const metadata: unknown = message.metadata;
  if (!metadata || typeof metadata !== "object" || !("opencode" in metadata)) return false;
  const opencode: unknown = metadata.opencode;
  return Boolean(opencode && typeof opencode === "object" && "summary" in opencode && opencode.summary === true);
}

export function groupMessages(messages: UIMessage[], status: ThreadStatus): MessageListItem[] {
  const items: MessageListItem[] = []
  let index = 0

  while (index < messages.length) {
    const message = messages[index]

    if (message.role !== "assistant") {
      items.push({ index, message })
      index++
      continue
    }

    const assistantMessages: UIMessageWithIndex[] = []

    while (index < messages.length && messages[index].role === "assistant") {
      // Compaction notes remain in engine history, not the user's answer.
      if (!isCompactionMessage(messages[index])) assistantMessages.push({ message: messages[index], index });
      index++
    }

    if (assistantMessages.length) items.push({ messages: assistantMessages });
  }

  return items
}

export type AssistantRenderGroup =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string; isStreaming: boolean }
  | { kind: "file"; part: FileUIPart }
  | { kind: "legalmemory-card"; part: DynamicToolUIPart }
  | { kind: "jev-search"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "review"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "reviews"; parts: Array<ToolUIPart | DynamicToolUIPart> }
  | { kind: "calendar-event-draft"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "email-draft"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "delegation"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "assistant-file"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "assistant-name"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "scheduled-task"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "calculation"; part: ToolUIPart | DynamicToolUIPart }
  | { kind: "wiki-suggestion"; part: DynamicToolUIPart }
  | { kind: "view"; part: DynamicToolUIPart }
  | { kind: "app-build"; part: DynamicToolUIPart }
  | { kind: "subagents"; parts: Array<ToolUIPart | DynamicToolUIPart> }
  | { kind: "tools"; parts: Array<ToolUIPart | DynamicToolUIPart | ReasoningUIPart> }

/** Combine consecutive activity across engine messages, retaining prose boundaries. */
export function groupAssistantToolRuns(items: UIMessageWithIndex[], showThinking: boolean): UIMessageWithIndex[] {
  // A create → prose → start sequence still represents one live review card.
  const latestReviewActions = new Map<string, string>();
  const searchCards = new Map<string, ToolUIPart | DynamicToolUIPart>();
  for (const item of items) for (const part of item.message.parts) {
    if (!isToolUIPart(part)) continue;
    const searchId = jevSearchIdentity(part);
    const identity = reviewCardIdentity(part) ?? searchId;
    // Keep the original search card mounted, with the latest saved progress.
    if (searchId) {
      const first = searchCards.get(searchId);
      searchCards.set(searchId, first ? withLatestJevSearchProgress(first, part) : part);
    }
    if (identity && (!searchId || !latestReviewActions.has(identity))) latestReviewActions.set(identity, part.toolCallId);
  }
  const result: UIMessageWithIndex[] = []
  const reviewParts = items.flatMap(item => item.message.parts.filter(isToolUIPart))
    .filter(part => { const id = reviewCardIdentity(part); return id && latestReviewActions.get(id) === part.toolCallId; });
  let reviewsPlaced = false;
  let activity: UIMessageWithIndex | undefined
  let activityHasTool = false
  for (const item of items) {
    let prose: UIMessageWithIndex | undefined
    for (const [index, part] of item.message.parts.entries()) {
      if (isToolUIPart(part)) {
        const identity = reviewCardIdentity(part) ?? jevSearchIdentity(part);
        if (identity && latestReviewActions.get(identity) !== part.toolCallId) continue;
        if (reviewCardIdentity(part) && reviewParts.length > 1 && reviewsPlaced) continue;
      }
      if (isReasoningUIPart(part) && !showThinking) continue
      if (part.type === "step-start") continue
      if (part.type === "text" && !part.text.trim()) {
        if (prose) prose.message.parts.push(part)
        continue
      }
      if (isToolUIPart(part) || isReasoningUIPart(part)) {
        prose = undefined
        if (!activity) {
          activity = { ...item, message: { ...item.message, id: `${item.message.id}:activity:${index}`, parts: [] } }
          activityHasTool = false
          result.push(activity)
        }
        // Stable even when streamed reasoning/step markers are inserted before the first tool.
        if (isToolUIPart(part) && !activityHasTool) {
          activity.message.id = `tool-run:${part.toolCallId}`
          activityHasTool = true
        }
        const searchId = isToolUIPart(part) ? jevSearchIdentity(part) : null;
        if (isToolUIPart(part) && reviewCardIdentity(part) && reviewParts.length > 1) {
          if (!reviewsPlaced) { activity.message.parts.push(...reviewParts); reviewsPlaced = true; }
          continue;
        }
        activity.message.parts.push(searchId ? searchCards.get(searchId) ?? part : part)
      } else {
        activity = undefined
        if (!prose) {
          prose = { ...item, message: { ...item.message, id: index ? `${item.message.id}:part:${index}` : item.message.id, parts: [] } }
          result.push(prose)
        }
        prose.message.parts.push(part)
      }
    }
  }
  return result
}

/** Keep the same grouping and deduplication used during streaming. Only
 * progress text, reasoning and ordinary activity belong in the disclosure. */
export function splitCompletedGroups(parts: UIMessage["parts"], showThinking: boolean) {
  const details: AssistantRenderGroup[] = []
  const results: AssistantRenderGroup[] = []
  for (const group of getAssistantRenderGroups(parts, showThinking)) {
    if (group.kind === "tools" || group.kind === "reasoning" || group.kind === "text") details.push(group)
    else results.push(group)
  }
  return { details, results }
}

/** Only a trailing tool row can carry the live status in place. Rich cards cannot. */
export function hasToolRunTail(items: UIMessageWithIndex[], showThinking: boolean): boolean {
  const tail = groupAssistantToolRuns(items, showThinking).at(-1);
  return Boolean(tail && getAssistantRenderGroups(tail.message.parts, showThinking).at(-1)?.kind === "tools");
}

export function inlineGraphRoot(part: UIMessage["parts"][number]) {
  if (!isToolUIPart(part) || !isLegalMemoryGraphToolPart(part) || part.state !== "output-available") return
  const graph = parseLegalMemoryGraph(part.output)
  return graph?.relatedCount ? graph.root.id : undefined
}

/** A failed dashboard attempt that the agent followed with another one was its own correction: only the outcome is shown. */
function dropCorrectedViewAttempts(groups: AssistantRenderGroup[]) {
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index];
    if (group.kind !== "view" || group.part.toolName === "view_read") continue;
    const failed = group.part.state === "output-error" || (group.part.state === "output-available" && "error" in viewToolOutcome(group.part.output));
    if (!failed) continue;
    groups.splice(index, 1);
    const before = groups[index - 1];
    const after = groups[index];
    if (before?.kind === "tools" && after?.kind === "tools") { before.parts.push(...after.parts); groups.splice(index, 1); }
  }
}

export function getAssistantRenderGroups(
  parts: UIMessage["parts"],
  showThinking: boolean
): AssistantRenderGroup[] {
  const filteredParts = parts.filter(
    (part) => showThinking || !isReasoningUIPart(part)
  )
  const groups: AssistantRenderGroup[] = []

  const appendText = (text: string) => {
    if (!text) {
      return
    }

    const previous = groups.at(-1)
    if (previous?.kind === "text") {
      previous.text += text
      return
    }

    groups.push({ kind: "text", text })
  }

  const appendReasoning = (part: UIMessage["parts"][number]) => {
    if (!isReasoningUIPart(part)) {
      return
    }

    const previous = groups.at(-1)
    if (previous?.kind === "tools") {
      previous.parts.push(part)
      return
    }
    if (previous?.kind === "reasoning") {
      previous.text += part.text
      previous.isStreaming = previous.isStreaming || part.state === "streaming"
      return
    }

    if (!part.text.trim()) {
      return
    }

    groups.push({ kind: "reasoning", text: part.text, isStreaming: part.state === "streaming" })
  }

  for (const part of filteredParts) {
    if (part.type === "text") {
      appendText(part.text)
      continue
    }

    if (isReasoningUIPart(part)) {
      if (showThinking) {
        appendReasoning(part)
      }
      continue
    }

    if (part.type === "file") {
      groups.push({ kind: "file", part })
      continue
    }

    if (isToolUIPart(part)) {
      if (part.type === "dynamic-tool" && part.state === "output-available" && (
        (isLegalMemoryDownloadToolPart(part) && parseLegalMemoryDownload(part.output)) ||
        inlineGraphRoot(part)
      )) {
        groups.push({ kind: "legalmemory-card", part });
        continue;
      }
      if (part.type === "dynamic-tool" && suggestionTools.includes(part.toolName) && suggestionOutcome(part.output)) { groups.push({ kind: "wiki-suggestion", part }); continue; }
      if (part.type === "dynamic-tool" && ["view_create", "view_update", "view_read"].includes(part.toolName)) {
        if (part.toolName !== "view_read") dropCorrectedViewAttempts(groups);
        groups.push({ kind: "view", part }); continue;
      }
      // One card per working copy in a run of activity, where the first call put it, showing the latest call.
      if (part.type === "dynamic-tool" && APP_BUILD_TOOLS.includes(part.toolName)) {
        const path = appBuildPath(part);
        const known = path ? groups.find(group => group.kind === "app-build" && appBuildPath(group.part) === path) : undefined;
        if (known?.kind === "app-build") known.part = part;
        else groups.push({ kind: "app-build", part });
        continue;
      }
      if (isSubagentTool(part)) {
        const previous = groups.at(-1);
        if (previous?.kind === "subagents") previous.parts.push(part);
        else groups.push({ kind: "subagents", parts: [part] });
        continue;
      }
      if (shouldRenderJevSearchCard(part)) {
        const id = jevSearchIdentity(part);
        const existing = id ? groups.findIndex(group => group.kind === "jev-search" && jevSearchIdentity(group.part) === id) : -1;
        const previous = groups[existing];
        if (previous?.kind === "jev-search") { previous.part = withLatestJevSearchProgress(previous.part, part); continue; }
        groups.push({ kind: "jev-search", part }); continue;
      }
      if (isReviewCardTool(part)) {
        const id = reviewCardIdentity(part);
        const containing = id ? groups.find(group => group.kind === "reviews" && group.parts.some(part => reviewCardIdentity(part) === id)) : undefined;
        if (containing?.kind === "reviews") { containing.parts = containing.parts.map(previous => reviewCardIdentity(previous) === id ? part : previous); continue; }
        const existing = id ? groups.findIndex(group => group.kind === "review" && reviewCardIdentity(group.part) === id) : -1;
        if (existing >= 0) groups.splice(existing, 1);
        const previous = groups.at(-1);
        // Successful launches in one turn form a compact live review list.
        // Keep pending actions and failures separately readable.
        if (id && previous?.kind === "reviews") { previous.parts.push(part); continue; }
        if (id && previous?.kind === "review" && reviewCardIdentity(previous.part)) {
          groups.pop(); groups.push({ kind: "reviews", parts: [previous.part, part] }); continue;
        }
        groups.push({ kind: "review", part }); continue;
      }
      if (isCalendarEventDraftTool(part)) { groups.push({ kind: "calendar-event-draft", part }); continue; }
      if (isEmailDraftTool(part)) { groups.push({ kind: "email-draft", part }); continue; }
      if (isDelegationTool(part)) { groups.push({ kind: "delegation", part }); continue; }
      if (isAssistantFileTool(part)) { groups.push({ kind: "assistant-file", part }); continue; }
      if (isAssistantNameTool(part)) { groups.push({ kind: "assistant-name", part }); continue; }
      if (isScheduledTaskTool(part)) { groups.push({ kind: "scheduled-task", part }); continue; }
      if (isCalculationTool(part)) { groups.push({ kind: "calculation", part }); continue; }
      const previous = groups.at(-1)
      if (previous?.kind === "tools") previous.parts.push(part)
      else if (previous?.kind === "reasoning") {
        groups.pop()
        groups.push({ kind: "tools", parts: [{ type: "reasoning", text: previous.text, state: previous.isStreaming ? "streaming" : "done" }, part] })
      }
      else groups.push({ kind: "tools", parts: [part] })
    }
  }

  return groups
}
