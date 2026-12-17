"use client"

import { ArrowRight, Cpu, FileText, PenLine, Plug, Table2, Ticket, Wrench } from "lucide-react"
import { useContext } from "react"
import { ChatWorkspaceContext, FirstProjectContext } from "./chat-workspace-context"
import { motion, type Variants } from "motion/react"
import { useMessageList } from "@/components/chat/message-list-provider"
import type { TaskIllustrationKind } from "@/components/chat/task-illustration"
import { Button } from "@/components/ui/button"
import { IconTile } from "@/react-app/design-system/surface"
import { cn } from "@/lib/utils"
import { t } from "@/i18n";

// Built per render, not once at import: `t()` reads the current language.
function firstProjectStarter(kind: TaskIllustrationKind, prompt: string) {
  return { kind, title: prompt, description: prompt, prompt }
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

export function TaskSuggestionCards({ className, providerConnectedCount, onConnect, onSelect, variant, workspaceId }: {
  workspaceId?: string
  className?: string
  variant?: "support"
  providerConnectedCount: number
  onConnect: () => void
  onSelect: (prompt: string) => void
}) {
  const workspace = useContext(ChatWorkspaceContext)
  const firstProjectId = useContext(FirstProjectContext)
  const items = workspace === "project" && !variant && firstProjectId && firstProjectId === workspaceId ? [
    firstProjectStarter("grid", t("onboarding.project_questions")),
    firstProjectStarter("redline", t("onboarding.project_update")),
    firstProjectStarter("summary", t("onboarding.project_summary")),
  ] : suggestions(variant ?? workspace)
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
          const Icon = (variant === "support" ? supportIcons : taskIcons)[suggestion.kind];
          return (
            <motion.li key={suggestion.kind} variants={entrance} className="min-w-0">
              <Button variant="ghost" className="lw-task-row" data-task-kind={suggestion.kind} title={suggestion.description} onClick={() => onSelect(suggestion.prompt)}>
                <Icon className="lw-task-row-icon" strokeWidth={1.8} aria-hidden="true" />
                <span className="min-w-0 truncate">{suggestion.title}</span>
              </Button>
            </motion.li>
          );
        })}
      </ul>
    </div>
  )
}

export function TaskSuggestions({ className, variant }: { className?: string; variant?: "support" }) {
  const { workspaceId, displaySuggestions, providerConnectedCount, dispatchAction, setPrompt } = useMessageList()
  if (!displaySuggestions) return null

  return (
    <TaskSuggestionCards
      className={className}
      variant={variant}
      workspaceId={workspaceId}
      providerConnectedCount={providerConnectedCount}
      onConnect={() => dispatchAction({ target: "settings", action: "open", section: "providers" })}
      onSelect={setPrompt}
    />
  )
}
