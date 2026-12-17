"use client"

import { ArrowRight, Cpu, FilePenLine, FileSearch, FileText, ListChecks, Mail, PenLine, Plug, Table2, Ticket, Wrench } from "lucide-react"
import { useContext } from "react"
import type { FirstProjectStarter, FirstProjectSuggestion } from "@legalwork/types/workspace"
import { ChatWorkspaceContext, FirstProjectContext } from "./chat-workspace-context"
import { motion, type Variants } from "motion/react"
import { useMessageList } from "@/components/chat/message-list-provider"
import type { TaskIllustrationKind } from "@/components/chat/task-illustration"
import { Button } from "@/components/ui/button"
import { IconTile } from "@/react-app/design-system/surface"
import { cn } from "@/lib/utils"
import { t } from "@/i18n";

const starterIcons = {
  reply: Mail, tasks: ListChecks, recap: FileText,
  continue: FilePenLine, outline: PenLine, review: FileSearch, extract: ListChecks,
  plan: ListChecks, email: Mail, documents: FileText,
} satisfies Record<FirstProjectStarter["action"] | "plan" | "email" | "documents", typeof Mail>

function firstProjectStarters(project: FirstProjectSuggestion) {
  function card(action: keyof typeof starterIcons, topic: string, context: string) {
    const title = t(`onboarding.chat_${action}`, { topic })
    const prompt = context + " " + t(`onboarding.chat_${action}_prompt`, { topic })
    return { icon: starterIcons[action], title, description: prompt, prompt }
  }
  if (project.starters?.length === 3) {
    return project.starters.map(({ action, topic, reference }) => {
      const mail = action === "reply" || action === "tasks" || action === "recap"
      const context = t(mail ? "onboarding.chat_thread" : "onboarding.chat_file",
        { project: project.name, reference: JSON.stringify(reference) })
      return card(action, topic, context)
    })
  }
  const details = [...new Set([project.name, project.client, project.matter].filter(Boolean))].join(" · ")
  const context = t("onboarding.chat_project", { project: details })
  return [card("plan", project.name, context), card("email", project.name, context), card("documents", project.name, context)]
}

const suggestions = (workspace: "project" | "wiki" | "timekeeping" | "support"): { title: string; description: string; kind: TaskIllustrationKind; prompt: string }[] => workspace === "support" ? [
  { title: t("support.starter_troubleshoot"), description: t("support.starter_troubleshoot_description"), prompt: t("support.starter_troubleshoot_prompt"), kind: "grid" },
  { title: t("support.starter_model"), description: t("support.starter_model_description"), prompt: t("support.starter_model_prompt"), kind: "redline" },
  { title: t("support.starter_ticket"), description: t("support.starter_ticket_description"), prompt: t("support.starter_ticket_prompt"), kind: "summary" },
] : workspace === "timekeeping" ? [
  { title: t("timeChat.review"), description: t("timeChat.reviewDetail"), prompt: t("timeChat.reviewPrompt"), kind: "grid" },
  { title: t("timeChat.draft"), description: t("timeChat.draftDetail"), prompt: t("timeChat.draftPrompt"), kind: "redline" },
  { title: t("timeChat.remember"), description: t("timeChat.rememberDetail"), prompt: t("timeChat.rememberPrompt"), kind: "summary" },
] : workspace === "wiki" ? [
  { title: t("task_suggestions.wiki_explore_title"), description: t("task_suggestions.wiki_explore_desc"), kind: "summary", prompt: t("task_suggestions.wiki_explore_prompt") },
  { title: t("task_suggestions.wiki_update_title"), description: t("task_suggestions.wiki_update_desc"), kind: "redline", prompt: t("task_suggestions.wiki_update_prompt") },
  { title: t("task_suggestions.wiki_dashboard_title"), description: t("task_suggestions.wiki_dashboard_desc"), kind: "grid", prompt: t("task_suggestions.wiki_dashboard_prompt") },
] : [
  {
    title: t("task_suggestions.grid_title"),
    description: t("task_suggestions.grid_desc"),
    kind: "grid",
    prompt: t("task_suggestions.grid_prompt"),
  },
  {
    title: t("task_suggestions.redline_title"),
    description: t("task_suggestions.redline_desc"),
    kind: "redline",
    prompt: t("task_suggestions.redline_prompt"),
  },
  {
    title: t("task_suggestions.summary_title"),
    description: t("task_suggestions.summary_desc"),
    kind: "summary",
    prompt: t("task_suggestions.summary_prompt"),
  },
]

const entrance = {
  hidden: { opacity: 0, y: 12 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.42, ease: "easeOut" } },
} satisfies Variants

const supportIcons = { grid: Wrench, redline: Cpu, summary: Ticket };
const taskIcons = { grid: Table2, redline: PenLine, summary: FileText };

export function TaskSuggestionCards({ className, providerConnectedCount, onConnect, onSelect, variant, workspaceId, sessionId }: {
  workspaceId?: string
  sessionId?: string
  className?: string
  variant?: "support"
  providerConnectedCount: number
  onConnect: () => void
  onSelect: (prompt: string) => void
}) {
  const workspace = useContext(ChatWorkspaceContext)
  const first = useContext(FirstProjectContext)
  const items = workspace === "project" && !variant && first && first.workspaceId === workspaceId && first.sessionId === (sessionId ?? null)
    ? firstProjectStarters(first.project)
    : suggestions(variant ?? workspace)
  return (
    <div className={cn("lw-task-suggestions @container", className)}>
      {providerConnectedCount === 0 ? (
        <motion.div variants={entrance}>
          <Button
            variant="ghost"
            className="lw-provider-connect"
            onClick={onConnect}
          >
            <IconTile size="sm" variant="glass"><Plug size={16} aria-hidden="true" /></IconTile>
            <span className="min-w-0 flex-1 text-left">
              <span className="block text-[13px] font-medium text-dls-text">{t("task_suggestions.connect_provider")}</span>
              <span className="block text-xs font-normal text-dls-secondary">{t("task_suggestions.connect_provider_desc")}</span>
            </span>
            <ArrowRight size={16} aria-hidden="true" />
          </Button>
        </motion.div>
      ) : null}
      {/* Plain rows: an icon in the task's colour and one line of copy, like a
          launcher, rather than illustrated cards. */}
      <ul className="lw-task-list" aria-label={t(variant === "support" ? "support.starter_label" : "task_suggestions.label")}>
        {items.map((suggestion) => {
          const kind = "kind" in suggestion ? suggestion.kind : undefined;
          const Icon = "icon" in suggestion ? suggestion.icon : (variant === "support" ? supportIcons : taskIcons)[suggestion.kind];
          return (
            <motion.li key={kind ?? suggestion.title} variants={entrance} className="min-w-0 max-w-full">
              <Button variant="ghost" className={cn("lw-task-row", !kind && "h-auto min-h-10 py-2")} data-task-kind={kind} title={suggestion.description} onClick={() => onSelect(suggestion.prompt)}>
                <Icon className="lw-task-row-icon" strokeWidth={1.8} aria-hidden="true" />
                <span className={kind ? "min-w-0 truncate" : "min-w-0 whitespace-normal break-words text-left leading-snug"}>{suggestion.title}</span>
              </Button>
            </motion.li>
          );
        })}
      </ul>
    </div>
  )
}

export function TaskSuggestions({ className, variant }: { className?: string; variant?: "support" }) {
  const { workspaceId, sessionId, displaySuggestions, providerConnectedCount, dispatchAction, setPrompt } = useMessageList()
  if (!displaySuggestions) return null

  return (
    <TaskSuggestionCards
      className={className}
      variant={variant}
      workspaceId={workspaceId}
      sessionId={sessionId}
      providerConnectedCount={providerConnectedCount}
      onConnect={() => dispatchAction({ target: "settings", action: "open", section: "providers" })}
      onSelect={setPrompt}
    />
  )
}
