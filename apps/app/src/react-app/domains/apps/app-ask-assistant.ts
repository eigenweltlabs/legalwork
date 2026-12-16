import { useComposerStateStore } from "../session/surface/composer-state-store";
import { usePanelTabStore, workspacePanelKey, type ChatPanelTab, type SessionPanelState } from "../session/panel/panel-tab-store";

/** The chat an app in this workbench talks to: the one on screen, else the one opened last. Never a subagent's. */
export function chatBesideApp(panel: Pick<SessionPanelState, "tabs" | "panes"> | undefined): ChatPanelTab | null {
  const chats = (panel?.tabs ?? []).filter((tab): tab is ChatPanelTab => tab.type === "chat" && !tab.parentID);
  const shown = new Set(panel?.panes.map((pane) => pane.activeTabId));
  return chats.find((tab) => shown.has(tab.id)) ?? chats.at(-1) ?? null;
}

/** What the member already typed stays; the app's text follows it. */
export function draftWithPrompt(draft: string, prompt: string): string {
  return draft.trim() ? `${draft.trimEnd()}\n\n${prompt}` : prompt;
}

/**
 * An app's `ui.askAssistant`: the prompt goes into the message box of the
 * project's chat and that chat comes forward. The member reads it and sends
 * it; an app never sends on the member's behalf. False when the project has
 * no chat open.
 */
export function askAssistantInProject(workspaceId: string, prompt: string): boolean {
  const scope = workspacePanelKey(workspaceId);
  const panels = usePanelTabStore.getState();
  const chat = chatBesideApp(panels.sessions[scope]);
  if (!chat) return false;
  const composer = useComposerStateStore.getState();
  composer.setDraft(chat.sessionId, draftWithPrompt(composer.sessions[chat.sessionId]?.draft ?? "", prompt));
  panels.selectTab(scope, chat.id);
  return true;
}
