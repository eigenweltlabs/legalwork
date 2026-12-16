import * as React from "react"
import { Info, LoaderCircle, RotateCcw } from "lucide-react"
import type { SessionStatus } from "@opencode/client"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/sonner"
import { useMessageList } from "@/components/chat/message-list-provider"
import { openDesktopUrl } from "@/app/lib/desktop"
import { t } from "@/i18n"
import { useSessionActivityStore } from "@/react-app/domains/session/status/session-activity-store"
import {
  RETRY_TURN_PROMPT,
  chatErrorActions,
  retryingChatErrorKind,
  type ChatErrorAction,
  type ChatErrorCardState,
  type ChatErrorInfo,
  type ChatErrorKind,
} from "@/react-app/domains/session/sync/chat-error"

type RetryStatus = Extract<SessionStatus, { type: "retry" }>

/** Static keys keep every string visible to the translation audit. */
function errorCopy(kind: ChatErrorKind): { title: string; body: string } {
  switch (kind) {
    case "connection": return { title: t("chat.error_kind_connection_title"), body: t("chat.error_kind_connection_body") }
    case "busy": return { title: t("chat.error_kind_busy_title"), body: t("chat.error_kind_busy_body") }
    case "provider": return { title: t("chat.error_kind_provider_title"), body: t("chat.error_kind_provider_body") }
    case "timeout": return { title: t("chat.error_kind_timeout_title"), body: t("chat.error_kind_timeout_body") }
    case "blocked": return { title: t("chat.error_kind_blocked_title"), body: t("chat.error_kind_blocked_body") }
    case "auth": return { title: t("chat.error_kind_auth_title"), body: t("chat.error_kind_auth_body") }
    case "signin": return { title: t("chat.error_kind_signin_title"), body: t("chat.error_kind_signin_body") }
    case "quota": return { title: t("chat.error_kind_quota_title"), body: t("chat.error_kind_quota_body") }
    case "model": return { title: t("chat.error_kind_model_title"), body: t("chat.error_kind_model_body") }
    case "request": return { title: t("chat.error_kind_request_title"), body: t("chat.error_kind_request_body") }
    case "output": return { title: t("chat.error_kind_output_title"), body: t("chat.error_kind_output_body") }
  }
}

const title = (kind: ChatErrorKind) => errorCopy(kind).title

function DetailsText({ text }: { text: string }) {
  // Selecting the text to copy it must not fold the card again.
  return <p className="mt-1 cursor-text whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground" onClick={event => event.stopPropagation()}>{text}</p>
}

/**
 * The card's title and body; clicking anywhere on the card shows the
 * provider's original message below them. The title doubles as the
 * keyboard toggle. Only the action buttons show a pointer.
 */
function CardShell({ title, children, details, aside }: { title?: string; children?: React.ReactNode; details?: string; aside?: React.ReactNode }) {
  const [open, setOpen] = React.useState(false)
  const toggle = details ? () => setOpen(value => !value) : undefined
  return (
    <div data-slot="chat-error-card" onClick={toggle}
      className="not-prose flex w-full min-w-0 items-start gap-3 rounded-xl border border-dls-border bg-dls-surface px-4 py-3">
      <Info size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-1">
        {title ? (
          toggle ? (
            <button type="button" aria-expanded={open} className="block cursor-default! text-left text-sm font-medium text-foreground focus-visible:underline focus-visible:outline-none"
              onClick={event => { event.stopPropagation(); toggle() }}>
              {title}
            </button>
          ) : <p className="text-sm font-medium text-foreground">{title}</p>
        ) : null}
        {children}
        {open && details ? <DetailsText text={details} /> : null}
      </div>
      {aside ? <div className="flex shrink-0 flex-wrap justify-end gap-2" onClick={event => event.stopPropagation()}>{aside}</div> : null}
    </div>
  )
}

/** Sends OpenCode's own continuation note as a hidden message, so the turn
 * resumes without repeating the user's request in the transcript. */
function RetryButton() {
  const { legalworkClient, workspaceId, sessionId } = useMessageList()
  const [sending, setSending] = React.useState(false)
  if (!legalworkClient) return null
  const retry = async () => {
    setSending(true)
    try {
      await legalworkClient.dispatchSession(workspaceId, sessionId, {
        kind: "synthetic",
        text: RETRY_TURN_PROMPT,
        metadata: { legalworkRetry: true },
      })
      useSessionActivityStore.getState().clearError(workspaceId, sessionId)
      // Stay disabled until the resumed turn replaces this card, so a second
      // click cannot send the note twice; re-enable if the turn never starts.
      window.setTimeout(() => setSending(false), 15_000)
    } catch {
      toast.error(t("chat.error_retry_failed"))
      setSending(false)
    }
  }
  return (
    <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={sending} onClick={() => void retry()}>
      {sending ? <LoaderCircle size={12} className="animate-spin" /> : <RotateCcw size={12} />}
      {t("chat.error_action_retry")}
    </Button>
  )
}

function ErrorAction({ action }: { action: ChatErrorAction }) {
  const { dispatchAction, onChooseModel } = useMessageList()
  if (action === "retry") return <RetryButton />
  const open = action === "model" ? onChooseModel
    : () => dispatchAction({ target: "settings", action: "open", section: action === "account" ? "account" : "providers" })
  if (!open) return null
  return (
    <Button variant="outline" size="sm" className="h-7 text-xs" onClick={open}>
      {action === "model" ? t("chat.error_action_model") : action === "account" ? t("chat.error_action_account") : t("chat.error_action_settings")}
    </Button>
  )
}

/**
 * A failure. Recovered failures (OpenCode, or the Retry button, carried the
 * turn on) shrink to a quiet note. The latest failed turn offers Retry, next
 * to the button that fixes its cause. Without `state` the failure is not a
 * turn (a send that failed keeps its draft in the composer), so no Retry.
 */
export function ChatErrorCard({ text, info, state, idle }: { text: string; info?: ChatErrorInfo; state?: ChatErrorCardState; idle: boolean }) {
  const { readOnly } = useMessageList()
  const retry = state === "latest" && idle && !readOnly
  if (!info) {
    return (
      <CardShell aside={retry ? <RetryButton /> : undefined}>
        <p className="whitespace-pre-wrap text-sm text-foreground">{text}</p>
      </CardShell>
    )
  }
  if (state === "recovered") return <RecoveredNote text={text} kind={info.kind} />
  // The turn is still running (OpenCode may retry or continue it); the retry
  // card or the activity indicator shows its progress.
  if (state === "latest" && !idle) return null
  const actions = retry ? chatErrorActions(info) : []
  return (
    <CardShell title={title(info.kind)} details={text} aside={actions.length ? actions.map(action => <ErrorAction key={action} action={action} />) : undefined}>
      <p className="text-sm text-muted-foreground">{errorCopy(info.kind).body}</p>
    </CardShell>
  )
}

/** A failure the turn already moved past; click it for the original message. */
function RecoveredNote({ text, kind }: { text: string; kind: ChatErrorKind }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div data-slot="chat-error-recovered" className="not-prose text-xs text-muted-foreground">
      <button type="button" aria-expanded={open} className="flex cursor-default! items-center gap-1.5 text-left" onClick={() => setOpen(value => !value)}>
        <RotateCcw size={12} className="shrink-0" />
        {t("chat.error_recovered", { title: title(kind) })}
      </button>
      {open ? <DetailsText text={text} /> : null}
    </div>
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
    <CardShell title={title(retryingChatErrorKind(status.message))} details={status.message} aside={<CountdownPill next={status.next} />}>
      <p className="text-sm text-muted-foreground">{t("chat.retrying_attempt", { attempt: status.attempt })}</p>
      {action ? (
        <div className="space-y-1 pt-1" onClick={event => event.stopPropagation()}>
          <p className="text-xs font-medium text-foreground">{action.title}</p>
          <p className="text-xs text-muted-foreground">{action.message}</p>
          {action.link ? <LinkButton link={action.link} label={action.label} /> : null}
        </div>
      ) : null}
    </CardShell>
  )
}
