import * as React from "react"
import { ChevronRight, Info, LoaderCircle, RotateCcw } from "lucide-react"
import type { SessionStatus } from "@opencode/client"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useMessageList } from "@/components/chat/message-list-provider"
import { openDesktopUrl } from "@/app/lib/desktop"
import { t } from "@/i18n"
import { openModelPickerEvent } from "@/react-app/shell/new-providers-listener"
import { useSessionActivityStore } from "@/react-app/domains/session/status/session-activity-store"
import {
  RETRY_TURN_PROMPT,
  retryingChatErrorKind,
  type ChatErrorAction,
  type ChatErrorCardState,
  type ChatErrorInfo,
  type ChatErrorKind,
} from "@/react-app/domains/session/sync/chat-error"

type RetryStatus = Extract<SessionStatus, { type: "retry" }>

const title = (kind: ChatErrorKind) => t(`chat.error_kind_${kind}_title`)

function Details({ text }: { text: string }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/details flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRight size={12} className="transition-transform group-data-[panel-open]/details:rotate-90" />
        {t("session.details")}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="mt-1 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">{text}</p>
      </CollapsibleContent>
    </Collapsible>
  )
}

function CardShell({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="not-prose flex w-full min-w-0 items-start gap-3 rounded-xl border border-dls-border bg-dls-surface px-4 py-3">
      <Info size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-1">{children}</div>
      {aside ? <div className="shrink-0">{aside}</div> : null}
    </div>
  )
}

/** Sends OpenCode's own continuation note as a hidden message, so the turn
 * resumes without repeating the user's request in the transcript. */
function RetryButton() {
  const { legalworkClient, workspaceId, sessionId } = useMessageList()
  const [state, setState] = React.useState<"idle" | "sending" | "failed">("idle")
  if (!legalworkClient) return null
  const retry = async () => {
    setState("sending")
    try {
      await legalworkClient.dispatchSession(workspaceId, sessionId, {
        kind: "synthetic",
        text: RETRY_TURN_PROMPT,
        metadata: { legalworkRetry: true },
      })
      useSessionActivityStore.getState().clearError(workspaceId, sessionId)
      setState("idle")
    } catch {
      setState("failed")
    }
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={state === "sending"} onClick={() => void retry()}>
        {state === "sending" ? <LoaderCircle size={12} className="animate-spin" /> : <RotateCcw size={12} />}
        {t("chat.error_action_retry")}
      </Button>
      {state === "failed" ? <p className="text-xs text-muted-foreground">{t("chat.error_retry_failed")}</p> : null}
    </div>
  )
}

function ErrorAction({ action }: { action: ChatErrorAction }) {
  const { dispatchAction } = useMessageList()
  if (action === "retry") return <RetryButton />
  const open = action === "model"
    ? () => window.dispatchEvent(new CustomEvent(openModelPickerEvent))
    : () => dispatchAction({ target: "settings", action: "open", section: "providers" })
  return (
    <Button variant="outline" size="sm" className="h-7 text-xs" onClick={open}>
      {t(action === "model" ? "chat.error_action_model" : "chat.error_action_settings")}
    </Button>
  )
}

/**
 * A failed turn. Recovered failures (OpenCode, or the Retry button, carried
 * the turn on) shrink to a quiet note; only the latest failure offers an action.
 */
export function ChatErrorCard({ text, info, state, idle }: { text: string; info?: ChatErrorInfo; state: ChatErrorCardState; idle: boolean }) {
  const { readOnly } = useMessageList()
  if (!info) return <CardShell><p className="whitespace-pre-wrap text-sm text-foreground">{text}</p></CardShell>
  if (state === "recovered") {
    return (
      <div className="not-prose flex items-center gap-1.5 text-xs text-muted-foreground" title={text}>
        <RotateCcw size={12} className="shrink-0" />
        {t("chat.error_recovered", { title: title(info.kind) })}
      </div>
    )
  }
  const action = info.action && state === "latest" && idle && !readOnly ? info.action : undefined
  return (
    <CardShell aside={action ? <ErrorAction action={action} /> : undefined}>
      <p className="text-sm font-medium text-foreground">{title(info.kind)}</p>
      <p className="text-sm text-muted-foreground">{t(`chat.error_kind_${info.kind}_body`)}</p>
      <Details text={text} />
    </CardShell>
  )
}

function CountdownPill({ next }: { next: number }) {
  const total = React.useMemo(() => Math.max(1, next - Date.now()), [next])
  const [remaining, setRemaining] = React.useState(() => Math.max(0, next - Date.now()))
  React.useEffect(() => {
    const update = () => setRemaining(Math.max(0, next - Date.now()))
    update()
    const timer = window.setInterval(update, 250)
    return () => window.clearInterval(timer)
  }, [next])
  const seconds = Math.ceil(remaining / 1000)
  const radius = 6
  const circumference = 2 * Math.PI * radius
  return (
    <div className="flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs tabular-nums text-muted-foreground">
      {seconds > 0 ? (
        <svg width="16" height="16" viewBox="0 0 16 16" className="-rotate-90" aria-hidden>
          <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
          <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
            strokeDasharray={circumference} strokeDashoffset={circumference * (1 - remaining / total)}
            className="transition-[stroke-dashoffset] duration-200 ease-linear" />
        </svg>
      ) : <LoaderCircle size={14} className="animate-spin" />}
      {seconds > 0 ? t("chat.retry_in_seconds", { seconds }) : t("chat.retry_now")}
    </div>
  )
}

function LinkButton({ link, label }: { link: string; label: string }) {
  return (
    <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => void openDesktopUrl(link)}>
      {label}
    </Button>
  )
}

/** OpenCode is waiting before its next automatic attempt. */
export function RetryStatusCard({ status }: { status: RetryStatus }) {
  const action = status.action
  return (
    <CardShell aside={<CountdownPill next={status.next} />}>
      <p className="text-sm font-medium text-foreground">{title(retryingChatErrorKind(status.message))}</p>
      <p className="text-sm text-muted-foreground">{t("chat.retrying_attempt", { attempt: status.attempt })}</p>
      {action ? (
        <div className="space-y-1 pt-1">
          <p className="text-xs font-medium text-foreground">{action.title}</p>
          <p className="text-xs text-muted-foreground">{action.message}</p>
          {action.link ? <LinkButton link={action.link} label={action.label} /> : null}
        </div>
      ) : null}
      <Details text={status.message} />
    </CardShell>
  )
}
