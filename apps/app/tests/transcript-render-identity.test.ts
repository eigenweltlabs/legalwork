import { expect, test } from "bun:test";
import type { UIMessage } from "ai";
import type { LegalworkSessionSnapshot } from "../src/app/lib/legalwork-server";
import { projectMessage, projectSession } from "../src/app/lib/opencode-view";
import { deriveRenderedSessionMessages } from "../src/react-app/domains/session/surface/session-render-state";
import { snapshotToUIMessages } from "../src/react-app/domains/session/sync/usechat-adapter";
import { formatMessageTimestamp } from "../src/components/chat/utils";

const session = projectSession({ id: "ses_render_identity", title: "Synthetic render identity", projectID: "project", location: { directory: "/fixture" }, cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } });
const snapshot: LegalworkSessionSnapshot = { session, status: { type: "busy" }, todos: [],
  messages: Array.from({ length: 40 }, (_, index) => projectMessage(session.id, {
    id: `msg_${String(index).padStart(3, "0")}`, type: "user", text: `Synthetic message ${index}`, time: { created: index + 1 },
  })).flat() };

test("a streamed update keeps every unchanged message object, so only the live row re-renders", () => {
  const live = snapshotToUIMessages(snapshot);
  const first = deriveRenderedSessionMessages({ transcriptState: live, snapshot });
  const streamed: UIMessage = { id: "msg_stream", role: "assistant", parts: [{ type: "text", text: "Synthetic partial answer", state: "streaming" }], metadata: { opencode: { created: 100 } } };
  const next = deriveRenderedSessionMessages({ transcriptState: [...live, streamed], snapshot });
  expect(next.slice(0, -1)).toHaveLength(first.length);
  next.slice(0, -1).forEach((message, index) => expect(message).toBe(first[index]!));
  const grown: UIMessage = { ...streamed, parts: [{ type: "text", text: "Synthetic partial answer, longer", state: "streaming" }] };
  const after = deriveRenderedSessionMessages({ transcriptState: [...live, grown], snapshot });
  after.slice(0, -1).forEach((message, index) => expect(message).toBe(first[index]!));
  expect(after.at(-1)).toBe(grown);
});

test("message timestamps format like the locale-aware originals", () => {
  const now = Date.now();
  expect(formatMessageTimestamp(now)).toBe(new Date(now).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
  const old = new Date(2020, 0, 2, 9, 5).getTime();
  const day = new Date(old).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  expect(formatMessageTimestamp(old)).toBe(`${day}, ${new Date(old).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`);
});
