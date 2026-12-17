"use client"

import { motion, useReducedMotion } from "motion/react"
import { useContext, type ReactNode } from "react"
import { ChatWorkspaceContext } from "./chat-workspace-context"
import { useMessageList } from "@/components/chat/message-list-provider"
import { TaskSuggestions } from "@/components/chat/task-suggestions"
import { t } from "@/i18n";
import { useBrandLogo } from "@/react-app/shell/shell-config"
import "./session-surfaces.css"

const LETTER_MS = 36

export function WelcomeHeading({ variant }: { variant?: "support" } = {}) {
  const logo = useBrandLogo()
  const wiki = useContext(ChatWorkspaceContext) === "wiki"
  const support = variant === "support"
  const headline = t(support ? "support.welcome_headline" : wiki ? "session_welcome.wiki_headline" : "session_welcome.headline")
  const greeting = t(support ? "support.welcome_greeting" : "session_welcome.greeting")
  // One typing pass: the greeting, a short beat, then the headline.
  const letters = (text: string, start: number) => Array.from(text, (letter, index) => (
    <span key={index} className="lw-welcome-letter" style={{ animationDelay: `${start + index * LETTER_MS}ms` }}>{letter}</span>
  ))
  const headlineStart = 300 + Array.from(greeting).length * LETTER_MS + 300
  return (
    <motion.div
      className="lw-session-welcome-heading"
      variants={{
        hidden: { opacity: 0, y: 12 },
        visible: { opacity: 1, y: 0, transition: { duration: 0.42, ease: "easeOut" } },
      }}
    >
      <img src={logo} alt="" aria-hidden="true" className="lw-session-welcome-logo" />
      <h2 className="lw-session-welcome-title">
        <span className="sr-only">{greeting} {headline}</span>
        <span aria-hidden="true" className="lw-welcome-greeting">{letters(greeting, 300)}</span>{" "}
        <span aria-hidden="true">{letters(headline, headlineStart)}</span>
      </h2>
    </motion.div>
  )
}

/** A quiet, one-time entrance for each empty conversation. */
export function WelcomeSurface({ children, replayKey, variant }: { children: ReactNode; replayKey: string; variant?: "support" }) {
  const reduceMotion = useReducedMotion()

  return (
    <motion.section
      key={replayKey}
      aria-label={t("session_welcome.start_conversation")}
      className="lw-session-welcome"
      initial={reduceMotion ? false : "hidden"}
      animate="visible"
      variants={{
        hidden: {},
        visible: { transition: { staggerChildren: reduceMotion ? 0 : 0.075 } },
      }}
    >
      <WelcomeHeading variant={variant} />
      {children}
    </motion.section>
  )
}

export function SessionWelcome({ variant }: { variant?: "support" }) {
  const { sessionId } = useMessageList()
  return <WelcomeSurface replayKey={sessionId} variant={variant}><TaskSuggestions variant={variant} /></WelcomeSurface>
}
