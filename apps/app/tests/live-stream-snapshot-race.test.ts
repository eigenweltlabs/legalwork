import { afterEach, describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import type { OpenCodeEvent, SessionMessageInfo } from "@opencode/client";
import { projectMessages, projectSession } from "../src/app/lib/opencode-view";
import type { LegalworkSessionSnapshot } from "../src/app/lib/legalwork-server";
import { deriveRenderedSessionMessages } from "../src/react-app/domains/session/surface/session-render-state";
import {
  __applySessionSyncEventForTest, __createWorkspaceSessionSyncForTest, seedSessionState, seedSubmittedMessage,
  trackWorkspaceSessionSync, transcriptKey,
} from "../src/react-app/domains/session/sync/session-sync";
import { getReactQueryClient } from "../src/react-app/infra/query-client";

// Replays a fast answer (DeepSeek-like: short reasoning, then many text deltas
// within a few hundred milliseconds) exactly as the engine publishes and stores
// it, and lets a session snapshot land at every point of the turn. The engine
// numbers reasoning and text separately (both start at ordinal 0) and stores the
// parts inline, so the client derives stored ids from the content index
// (`<msg>:content:0` = reasoning, `<msg>:content:1` = text) while live events
// carry `ordinal: 0` for both. A snapshot can be read before the window has
// applied the events it already contains (it is served over HTTP while the
// events still queue in the window), so the stored state and the point where
// the window applies it are varied independently.

const sessionId = "ses_fast";
const userId = "msg_user";
const replyId = "msg_reply";
const created = 1_000;
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const reasoningChunks = ["The user wants ", "eight paragraphs ", "on lease law."];
const reasoningText = reasoningChunks.join("");
const textChunks = Array.from({ length: 30 }, (_, index) => `${index + 1}. Paragraph ${index + 1} about the history of lease law. `);
const answer = textChunks.join("");

type Stored = { reasoning?: string; text?: string; completed?: boolean };
type Step = { event: OpenCodeEvent; stored: Stored; liveText: string };

const common = { id: "event", created: created + 1, location: { directory: "/project" }, durable: { aggregateID: sessionId, seq: 1, version: 1 } };
const event = (type: string, data: Record<string, unknown>) =>
  ({ ...common, type, data: { sessionID: sessionId, assistantMessageID: replyId, ...data } }) as unknown as OpenCodeEvent;

/** The engine's event order for one fast answer, with what it has stored after each event. */
function turn(): Step[] {
  const steps: Step[] = [];
  let stored: Stored = {};
  let liveText = "";
  const push = (next: OpenCodeEvent, update: Stored = {}) => {
    stored = { ...stored, ...update };
    steps.push({ event: next, stored, liveText });
  };
  push(event("session.step.started", { agent: "build", model: { providerID: "test", id: "test" }, started: created + 1 }));
  push(event("session.reasoning.started", { ordinal: 0 }), { reasoning: "" });
  for (const delta of reasoningChunks) push(event("session.reasoning.delta", { ordinal: 0, delta }));
  push(event("session.reasoning.ended", { ordinal: 0, text: reasoningText }), { reasoning: reasoningText });
  push(event("session.text.started", { ordinal: 0 }), { text: "" });
  for (const delta of textChunks) {
    liveText += delta;
    push(event("session.text.delta", { ordinal: 0, delta }));
  }
  push(event("session.text.ended", { ordinal: 0, text: answer }), { text: answer });
  return steps;
}

function snapshotOf(stored: Stored): LegalworkSessionSnapshot {
  const natives: SessionMessageInfo[] = [{ id: userId, type: "user", text: "Write eight paragraphs.", time: { created } } as SessionMessageInfo];
  if (stored.reasoning !== undefined) {
    const content = [
      { type: "reasoning", text: stored.reasoning, time: { created: created + 1 } },
      ...(stored.text === undefined ? [] : [{ type: "text", text: stored.text }]),
    ];
    natives.push({
      id: replyId, type: "assistant", agent: "build", model: { providerID: "test", id: "test" },
      time: { created: created + 1, ...(stored.completed ? { completed: created + 2 } : {}) }, tokens, cost: 0, content,
    } as unknown as SessionMessageInfo);
  }
  return {
    session: projectSession({ id: sessionId, projectID: "project", location: { directory: "/project" }, title: "Lease law", cost: 0, tokens, time: { created, updated: created } } as never),
    status: { type: stored.completed ? "idle" : "busy" }, todos: [], messages: projectMessages(sessionId, natives),
  } as LegalworkSessionSnapshot;
}

const assistantTexts = (messages: UIMessage[]) => messages.filter(message => message.role === "assistant")
  .flatMap(message => message.parts).filter((part): part is Extract<UIMessage["parts"][number], { type: "text" }> => part.type === "text")
  .map(part => part.text);

const user: UIMessage = { id: userId, role: "user", metadata: { opencode: { created } }, parts: [{ type: "text", text: "Write eight paragraphs.", providerMetadata: { opencode: { partId: `${userId}:text` } } }] };

/**
 * Applies the turn's events; the snapshot read when the engine had applied `readAt`
 * events reaches the window after it applied `deliverAt` events. After every step the
 * rendered answer must be one bubble whose text is a prefix of the answer, never
 * shorter than what the live stream already delivered and never shorter than before.
 */
async function replay(readAt: number, deliverAt: number) {
  const input = { workspaceId: `race-${readAt}-${deliverAt}`, baseUrl: "http://127.0.0.1:9", legalworkToken: "test" };
  const cleanup = __createWorkspaceSessionSyncForTest(input);
  const release = trackWorkspaceSessionSync(input, sessionId);
  const cache = getReactQueryClient();
  const steps = turn();
  let snapshot: LegalworkSessionSnapshot | null = null;
  let shown = 0;
  const failures: string[] = [];
  const rendered = () => deriveRenderedSessionMessages({ snapshot, transcriptState: cache.getQueryData<UIMessage[]>(transcriptKey(input.workspaceId, sessionId)) });
  const check = (label: string, live: string) => {
    const texts = assistantTexts(rendered()).filter(text => text.length > 0);
    const text = texts.join("");
    if (texts.length > 1) failures.push(`${label}: ${texts.length} answer bubbles (${texts.map(item => item.length).join(" + ")} chars)`);
    else if (!answer.startsWith(text)) failures.push(`${label}: text is not a prefix of the answer`);
    else if (text.length < live.length) failures.push(`${label}: shows ${text.length} chars behind live ${live.length}`);
    else if (text.length < shown) failures.push(`${label}: went back from ${shown} to ${text.length}`);
    shown = Math.max(shown, text.length);
  };
  const deliver = (stored: Stored) => {
    snapshot = snapshotOf(stored);
    seedSessionState(input.workspaceId, snapshot);
  };
  try {
    seedSubmittedMessage(input.workspaceId, sessionId, user);
    for (let index = 0; index <= steps.length; index += 1) {
      if (index === deliverAt) {
        deliver(readAt === 0 ? {} : steps[readAt - 1]!.stored);
        check(`snapshot read after ${readAt} events, applied after ${deliverAt}`, index === 0 ? "" : steps[index - 1]!.liveText);
      }
      if (index === steps.length) break;
      __applySessionSyncEventForTest(input, steps[index]!.event);
      await Promise.resolve();
      check(`after event ${index} (${steps[index]!.event.type})`, steps[index]!.liveText);
    }
    // Turn end: the window reads the completed message once more.
    deliver({ reasoning: reasoningText, text: answer, completed: true });
    const final = rendered();
    const ids = final.map(message => message.id).join(",");
    if (ids !== `${userId},${replyId}`) failures.push(`end: messages ${ids}`);
    const texts = assistantTexts(final);
    if (texts.length !== 1 || texts[0] !== answer) failures.push(`end: answer bubbles ${texts.map(text => text.length).join(" + ")} chars, expected one of ${answer.length}`);
    const reasoning = final.find(message => message.id === replyId)?.parts.find(part => part.type === "reasoning");
    if (!reasoning || !("text" in reasoning) || reasoning.text !== reasoningText) failures.push("end: reasoning missing");
    return failures.map(failure => `[read ${readAt}, applied ${deliverAt}] ${failure}`);
  } finally {
    release();
    cleanup();
    cache.clear();
  }
}

afterEach(() => getReactQueryClient().clear());

describe("a fast answer streams while snapshots land at every point of the turn", () => {
  const events = turn().length;
  // Snapshot read while the engine had applied `readAt` events; window applies it at the same point.
  const expectClean = (failures: string[]) => expect(failures.slice(0, 12)).toEqual([]);
  test("snapshot applied where it was read", async () => {
    const failures: string[] = [];
    for (let readAt = 0; readAt <= events; readAt += 1) failures.push(...await replay(readAt, readAt));
    expectClean(failures);
  });
  // Snapshot served ahead of the window's event queue: it already holds events the window applies later.
  test("snapshot applied before the window caught up with the events it holds", async () => {
    const failures: string[] = [];
    for (let readAt = 0; readAt <= events; readAt += 1)
      for (const lag of [1, 2, 5, 15]) if (readAt - lag >= 0) failures.push(...await replay(readAt, readAt - lag));
    expectClean(failures);
  });
  // Snapshot answered late: the window already applied newer events.
  test("snapshot applied after the window moved on", async () => {
    const failures: string[] = [];
    for (let readAt = 0; readAt <= events; readAt += 1)
      for (const lag of [1, 3, 10]) if (readAt + lag <= events) failures.push(...await replay(readAt, readAt + lag));
    expectClean(failures);
  });

  test("the live reasoning stays visible once the answer text starts", async () => {
    const input = { workspaceId: "race-reasoning", baseUrl: "http://127.0.0.1:9", legalworkToken: "test" };
    const cleanup = __createWorkspaceSessionSyncForTest(input);
    const release = trackWorkspaceSessionSync(input, sessionId);
    try {
      seedSubmittedMessage(input.workspaceId, sessionId, user);
      for (const step of turn().slice(0, 8)) {
        __applySessionSyncEventForTest(input, step.event);
        await Promise.resolve();
      }
      const live = getReactQueryClient().getQueryData<UIMessage[]>(transcriptKey(input.workspaceId, sessionId))!;
      const reply = live.find(message => message.id === replyId)!;
      expect(reply.parts.map(part => part.type)).toEqual(["reasoning", "text"]);
      expect(reply.parts[0]).toMatchObject({ text: reasoningText });
    } finally {
      release();
      cleanup();
    }
  });
});
