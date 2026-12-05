import type { UIMessage } from "ai";

import type { LegalworkSessionSnapshot } from "../../../../app/lib/legalwork-server";
import { mergeSnapshotAndLiveMessages } from "../sync/message-merge";
import { applyRevertCursor } from "../sync/transcript-reconcile";
import { snapshotToUIMessages } from "../sync/usechat-adapter";
import { recentMessages } from "./history-window";

export function resolveRenderedSessionSnapshot(input: {
  sessionId: string;
  currentSnapshot: LegalworkSessionSnapshot | null | undefined;
  cachedRendered: { sessionId: string; snapshot: LegalworkSessionSnapshot } | null | undefined;
}) {
  if (input.currentSnapshot?.session.id === input.sessionId) {
    return input.currentSnapshot;
  }
  if (
    input.cachedRendered?.sessionId === input.sessionId &&
    input.cachedRendered.snapshot.session.id === input.sessionId
  ) {
    return input.cachedRendered.snapshot;
  }
  return null;
}

// Runs on every streamed update while the snapshot stays the same object:
// convert it once instead of rebuilding every message (and every row) each time.
const convertedSnapshots = new WeakMap<LegalworkSessionSnapshot, UIMessage[]>();
function snapshotUIMessages(snapshot: LegalworkSessionSnapshot) {
  let messages = convertedSnapshots.get(snapshot);
  if (!messages) {
    messages = snapshotToUIMessages(snapshot);
    convertedSnapshots.set(snapshot, messages);
  }
  return messages;
}

export function deriveRenderedSessionMessages(input: {
  transcriptState: UIMessage[] | null | undefined;
  snapshot: LegalworkSessionSnapshot | null | undefined;
}) {
  const revertMessageId = (input.snapshot?.session as any)?.revert?.messageID ?? null;
  const liveMessages = input.transcriptState ?? [];

  const snapshotMessages = input.snapshot && input.snapshot.messages.length > 0
    ? snapshotUIMessages(input.snapshot)
    : [];

  // Render the server snapshot as the history floor and layer live stream
  // updates on top. During prompt submission the live cache can briefly contain
  // only the new turn; it must not replace the older persisted transcript.
  const messages = snapshotMessages.length > 0
    ? mergeSnapshotAndLiveMessages(snapshotMessages, liveMessages, { appendLiveOnlyMessages: true })
    : liveMessages;

  // Synthetic context (such as live-recording instructions) has no visible
  // parts. Keep it in the underlying history without rendering an empty row.
  return recentMessages(applyRevertCursor(messages, revertMessageId)
    .filter((message) => message.role !== "user" || message.parts.length > 0));
}
