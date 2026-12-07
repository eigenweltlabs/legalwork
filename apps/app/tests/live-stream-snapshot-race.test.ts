import { afterEach, describe, expect, test } from "bun:test";
import { QueryObserver, skipToken } from "@tanstack/react-query";
import type { UIMessage } from "ai";
import type { OpenCodeEvent, SessionMessageInfo } from "@opencode/client";
import { projectMessages, projectSession } from "../src/app/lib/opencode-view";
import { createClient } from "../src/app/lib/opencode";
import type { LegalworkSessionSnapshot } from "../src/app/lib/legalwork-server";
import { deriveRenderedSessionMessages } from "../src/react-app/domains/session/surface/session-render-state";
import { useComposerStateStore } from "../src/react-app/domains/session/surface/composer-state-store";
import {
  __applySessionSyncEventForTest, __createWorkspaceSessionSyncForTest, acceptPromptSuggestion, seedSessionState, seedSubmittedMessage,
  promptSuggestionKey, snapshotKey, statusKey, trackWorkspaceSessionSync, transcriptKey,
} from "../src/react-app/domains/session/sync/session-sync";
import { useSessionActivityStore } from "../src/react-app/domains/session/status/session-activity-store";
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

test("prompt suggestion survives switching and typing, but a new message or turn invalidates it", async () => {
  const cache = getReactQueryClient();
  const input = { workspaceId: "prompt-suggestion", baseUrl: "http://127.0.0.1:9", legalworkToken: "test" };
  const key = promptSuggestionKey(input.workspaceId, sessionId);
  const client = createClient(input.baseUrl);
  const requests: Array<(result: { text: string }) => void> = [];
  client.session.generate = () => new Promise(resolve => requests.push(resolve));
  const cleanup = __createWorkspaceSessionSyncForTest(input, client);
  const observer = new QueryObserver(cache, { queryKey: key, queryFn: skipToken });
  const observe = () => observer.subscribe(() => {});
  const stop = observe();
  const apply = (type: string, id: string) => __applySessionSyncEventForTest(input, { ...event(type, {}), id });
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const composer = useComposerStateStore.getState();
  try {
    cache.setQueryData<UIMessage[]>(transcriptKey(input.workspaceId, sessionId), [user, {
      id: replyId, role: "assistant", parts: [{ type: "text", text: "The first step is done." }],
    }]);
    apply("session.execution.succeeded", "turn-1");
    apply("session.execution.succeeded", "turn-1");
    expect(requests).toHaveLength(1);
    stop();
    requests[0]!({ text: "Run the tests" });
    await settle();
    const resume = observe();
    expect(observer.getCurrentResult().data).toEqual({ turn: "turn-1", text: "Run the tests" });
    apply("session.execution.started", "start-2");
    apply("session.execution.succeeded", "turn-2");
    composer.setDraft(sessionId, "My own follow-up");
    requests[1]!({ text: "Check the results" });
    await settle();
    expect(acceptPromptSuggestion(input.workspaceId, sessionId, "Check the results")).toBe(false);
    expect(useComposerStateStore.getState().sessions[sessionId]?.draft).toBe("My own follow-up");
    composer.clearSession(sessionId);
    expect(observer.getCurrentResult().data).toEqual({ turn: "turn-2", text: "Check the results" });
    expect(acceptPromptSuggestion(input.workspaceId, sessionId, "Check the results")).toBe(true);
    composer.clearSession(sessionId);

    apply("session.execution.started", "start-3");
    apply("session.execution.succeeded", "turn-3");
    seedSubmittedMessage(input.workspaceId, sessionId, { ...user, id: "msg_next" });
    requests[2]!({ text: "Run the old tests" });
    await settle();
    expect(observer.getCurrentResult().data).toEqual({ turn: "turn-3", text: null });
    expect(acceptPromptSuggestion(input.workspaceId, sessionId, "Run the old tests")).toBe(false);

    cache.setQueryData<UIMessage[]>(transcriptKey(input.workspaceId, sessionId), [user, {
      id: "msg_next_reply", role: "assistant", parts: [{ type: "text", text: "The next step is done." }],
    }]);
    apply("session.execution.started", "start-4");
    apply("session.execution.succeeded", "turn-4");
    apply("session.execution.started", "start-5");
    apply("session.execution.succeeded", "turn-4");
    expect(requests).toHaveLength(4);
    requests[3]!({ text: "Run the older tests" });
    await settle();
    expect(observer.getCurrentResult().data).toEqual({ turn: "turn-4", text: null });
    resume();
  } finally {
    composer.clearSession(sessionId);
    stop();
    observer.destroy();
    cleanup();
    cache.clear();
  }
});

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

// A long tool turn as the engine sends and stores it: every step is its own
// assistant message (reasoning, optional text, one tool call); one step has an
// empty text part between reasoning and the tool; the last step answers. The
// engine stores reasoning/text when they start (empty) and end, a tool when its
// input starts, is called and succeeds, and marks a message completed at its
// step end. The turn ends with `session.execution.succeeded` and `session.idle`.
type ToolStored = { reasoning?: string; text?: string; tool?: "streaming" | "running" | "completed"; completed?: boolean };
type ToolStep = { event: OpenCodeEvent; stored: ToolStored[]; terminal?: boolean };
const toolSteps = 4;
const toolReply = (step: number) => `msg_step_${step}`;
const toolStepText = (step: number) => step === 1 ? "" : step === toolSteps - 1 ? answer : `Step ${step}: reading the next file. `;

function toolTurn(): ToolStep[] {
  const steps: ToolStep[] = [];
  const stored: ToolStored[] = [];
  const at = (step: number, data: Record<string, unknown> = {}) => ({ sessionID: sessionId, assistantMessageID: toolReply(step), ...data });
  const push = (type: string, data: Record<string, unknown>, step: number, update: ToolStored = {}, terminal = false) => {
    if (step >= 0) stored[step] = { ...stored[step], ...update };
    steps.push({ event: { ...common, type, data } as unknown as OpenCodeEvent, stored: stored.map(item => ({ ...item })), terminal });
  };
  for (let step = 0; step < toolSteps; step += 1) {
    push("session.step.started", at(step, { agent: "build", model: { providerID: "test", id: "test" }, started: created + 1 + step }), step, {});
    push("session.reasoning.started", at(step, { ordinal: 0 }), step, { reasoning: "" });
    push("session.reasoning.delta", at(step, { ordinal: 0, delta: `Plan ${step}.` }), step);
    push("session.reasoning.ended", at(step, { ordinal: 0, text: `Plan ${step}.` }), step, { reasoning: `Plan ${step}.` });
    const text = toolStepText(step);
    if (step === 1 || text) {
      push("session.text.started", at(step, { ordinal: 0 }), step, { text: "" });
      const chunks = step === toolSteps - 1 ? textChunks : text ? [text] : [];
      for (const delta of chunks) push("session.text.delta", at(step, { ordinal: 0, delta }), step);
      push("session.text.ended", at(step, { ordinal: 0, text }), step, { text });
    }
    if (step < toolSteps - 1) {
      push("session.tool.input.started", at(step, { id: `call_${step}`, name: "read" }), step, { tool: "streaming" });
      push("session.tool.input.ended", at(step, { id: `call_${step}`, text: "{}" }), step);
      push("session.tool.called", at(step, { id: `call_${step}`, input: { path: `file-${step}.md` }, executed: true }), step, { tool: "running" });
      push("session.tool.success", at(step, { id: `call_${step}`, content: [{ type: "text", text: `content ${step}` }], executed: true }), step, { tool: "completed" });
    }
    push("session.step.ended", at(step, { finish: "stop", cost: 0, tokens }), step, { completed: true });
  }
  push("session.execution.succeeded", { sessionID: sessionId }, -1, {}, true);
  push("session.idle", { sessionID: sessionId }, -1, {}, true);
  return steps;
}

function toolNative(step: number, stored: ToolStored): SessionMessageInfo {
  const content: unknown[] = [];
  if (stored.reasoning !== undefined) content.push({ type: "reasoning", text: stored.reasoning, time: { created: created + 1 + step } });
  if (stored.text !== undefined) content.push({ type: "text", text: stored.text });
  if (stored.tool) content.push({
    type: "tool", id: `call_${step}`, name: "read", time: { created: created + 1 + step, ...(stored.tool === "completed" ? { ran: created + 1 + step, completed: created + 1 + step } : {}) },
    state: stored.tool === "streaming" ? { status: "streaming", input: "" } : stored.tool === "running" ? { status: "running", input: { path: `file-${step}.md` }, metadata: {} }
      : { status: "completed", input: { path: `file-${step}.md` }, content: [{ type: "text", text: `content ${step}` }] },
  });
  return {
    id: toolReply(step), type: "assistant", agent: "build", model: { providerID: "test", id: "test" },
    time: { created: created + 1 + step, ...(stored.completed ? { completed: created + 1 + step } : {}) }, tokens, cost: 0, content,
  } as unknown as SessionMessageInfo;
}

function toolSnapshotOf(stored: ToolStored[], idle: boolean): LegalworkSessionSnapshot {
  const natives: SessionMessageInfo[] = [{ id: userId, type: "user", text: "Write eight paragraphs.", time: { created } } as SessionMessageInfo];
  stored.forEach((item, step) => natives.push(toolNative(step, item)));
  return {
    session: projectSession({ id: sessionId, projectID: "project", location: { directory: "/project" }, title: "Lease law", cost: 0, tokens, time: { created, updated: created } } as never),
    status: { type: idle ? "idle" : "busy" }, todos: [], messages: projectMessages(sessionId, natives),
  } as LegalworkSessionSnapshot;
}

/** What the open chat shows as running: the session surface's `chatStreaming` without a send in flight. */
function indicatorBusy(workspaceId: string, snapshot: LegalworkSessionSnapshot | null) {
  const activity = useSessionActivityStore.getState().statusesByWorkspaceId[workspaceId]?.[sessionId] ?? "idle";
  const live = getReactQueryClient().getQueryData<{ type: string }>(statusKey(workspaceId, sessionId)) ?? snapshot?.status;
  return (activity !== "idle" && activity !== "error") || live?.type === "busy" || live?.type === "retry";
}

const streamingParts = (messages: UIMessage[]) => messages.flatMap(message => message.parts
  .filter(part => "state" in part && part.state === "streaming").map(part => `${message.id}:${part.type}`));

async function replayToolTurn(readAt: number, deliverAt: number, delayLastMessageRead = false) {
  const input = { workspaceId: `tool-${readAt}-${deliverAt}-${delayLastMessageRead}`, baseUrl: "http://127.0.0.1:9", legalworkToken: "test" };
  const steps = toolTurn();
  const lastStepEnded = steps.findIndex(step => step.event.type === "session.step.ended" && (step.event.data as { assistantMessageID?: string }).assistantMessageID === toolReply(toolSteps - 1));
  let releaseLastRead = () => {};
  const lastRead = new Promise<void>(resolve => { releaseLastRead = resolve; });
  // The window re-reads a message at its step end; the last read may answer after the idle event.
  const server = Bun.serve({ port: 0, async fetch(request) {
    const messageId = new URL(request.url).pathname.split("/").at(-1)!;
    const step = Number(messageId.replace("msg_step_", ""));
    if (delayLastMessageRead && step === toolSteps - 1) await lastRead;
    return Response.json({ data: toolNative(step, steps[lastStepEnded]!.stored[step]!) });
  } });
  const cleanup = __createWorkspaceSessionSyncForTest(input, createClient(server.url.origin));
  const release = trackWorkspaceSessionSync(input, sessionId);
  const cache = getReactQueryClient();
  let snapshot: LegalworkSessionSnapshot | null = null;
  const failures: string[] = [];
  const rendered = () => deriveRenderedSessionMessages({ snapshot, transcriptState: cache.getQueryData<UIMessage[]>(transcriptKey(input.workspaceId, sessionId)) });
  const deliver = (next: LegalworkSessionSnapshot) => {
    snapshot = next;
    cache.setQueryData(snapshotKey(input.workspaceId, sessionId), next);
    seedSessionState(input.workspaceId, next);
  };
  try {
    seedSubmittedMessage(input.workspaceId, sessionId, user);
    for (let index = 0; index <= steps.length; index += 1) {
      if (index === deliverAt) deliver(toolSnapshotOf(readAt === 0 ? [] : steps[readAt - 1]!.stored, readAt > 0 && Boolean(steps[readAt - 1]!.terminal)));
      if (index === steps.length) break;
      __applySessionSyncEventForTest(input, steps[index]!.event);
      await Promise.resolve();
    }
    releaseLastRead();
    // Let the message reads of the step ends answer; the open chat re-seeds from the snapshot they update.
    for (let wait = 0; wait < 10; wait += 1) await new Promise(resolve => setTimeout(resolve, 1));
    const updated = cache.getQueryData<LegalworkSessionSnapshot>(snapshotKey(input.workspaceId, sessionId));
    if (updated && updated !== snapshot) deliver(updated);
    // The idle event refetches the snapshot: the window gets the stored, finished turn.
    deliver(toolSnapshotOf(steps.at(-1)!.stored, true));
    if (indicatorBusy(input.workspaceId, snapshot)) failures.push(`after idle: chat still shows the run as busy (activity ${useSessionActivityStore.getState().statusesByWorkspaceId[input.workspaceId]?.[sessionId]}, status ${cache.getQueryData<{ type: string }>(statusKey(input.workspaceId, sessionId))?.type})`);
    const streaming = streamingParts(rendered());
    if (streaming.length) failures.push(`after idle: parts still streaming ${streaming.join(", ")}`);
    const live = streamingParts(cache.getQueryData<UIMessage[]>(transcriptKey(input.workspaceId, sessionId)) ?? []);
    if (live.length) failures.push(`after idle: live parts still streaming ${live.join(", ")}`);
    const texts = assistantTexts(rendered()).filter(text => text.length > 0);
    const expected = Array.from({ length: toolSteps }, (_, step) => toolStepText(step)).filter(Boolean);
    if (JSON.stringify(texts) !== JSON.stringify(expected)) failures.push(`after idle: texts ${texts.map(text => text.length).join(" + ")}, expected ${expected.map(text => text.length).join(" + ")}`);
    return failures.map(failure => `[read ${readAt}, applied ${deliverAt}${delayLastMessageRead ? ", last message read after idle" : ""}] ${failure}`);
  } finally {
    release();
    cleanup();
    server.stop(true);
    cache.clear();
  }
}

describe("a long tool turn ends idle with nothing streaming", () => {
  const events = toolTurn().length;
  const expectClean = (failures: string[]) => expect(failures.slice(0, 12)).toEqual([]);
  test("snapshot applied at every point of the turn, also ahead of and behind the events", { timeout: 120_000 }, async () => {
    const failures: string[] = [];
    for (let readAt = 0; readAt <= events; readAt += 1)
      for (const lag of [0, -3, 3]) if (readAt + lag >= 0 && readAt + lag <= events) failures.push(...await replayToolTurn(readAt, readAt + lag));
    expectClean(failures);
  });
  test("the last step's message read answers after the idle event", { timeout: 60_000 }, async () => {
    const failures: string[] = [];
    for (const readAt of [0, 10, events - 4]) failures.push(...await replayToolTurn(readAt, readAt, true));
    expectClean(failures);
  });
});
