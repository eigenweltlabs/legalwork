import { describe, expect, it } from "bun:test";
import type { UIMessage } from "ai";

import { mergeSnapshotAndLiveMessages } from "../src/react-app/domains/session/sync/message-merge";

type Part = UIMessage["parts"][number];
const text = (value: string, state: "streaming" | "done" = "done"): Part => ({ type: "text", text: value, state });
const reasoning = (value: string, state: "streaming" | "done" = "done"): Part => ({ type: "reasoning", text: value, state });
const user: UIMessage = { id: "msg_user", role: "user", parts: [text("Write eight paragraphs.")] };
const assistant = (...parts: Part[]): UIMessage => ({ id: "msg_assistant", role: "assistant", parts });
const visibleText = (messages: UIMessage[]) => messages.flatMap((message) => message.parts)
  .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text").map((part) => part.text).join("|");

describe("snapshot and live transcript merge while an answer streams", () => {
  it("keeps streaming text when a snapshot taken mid-turn holds only the empty reasoning part", () => {
    // Failing order seen in the app: the snapshot read lands after the engine created the assistant message
    // (one empty reasoning part), while the live stream already writes the answer text.
    const snapshot = [user, assistant(reasoning(""))];
    let live = [user, assistant(text("1. Early lease law", "streaming"))];
    expect(visibleText(mergeSnapshotAndLiveMessages(snapshot, live, { appendLiveOnlyMessages: true }))).toContain("1. Early lease law");

    // Later deltas must keep showing up while the snapshot stays the same.
    live = [user, assistant(text("1. Early lease law ... 2. The statute of frauds", "streaming"))];
    expect(visibleText(mergeSnapshotAndLiveMessages(snapshot, live, { appendLiveOnlyMessages: true })))
      .toContain("2. The statute of frauds");
  });

  it("matches text by kind and order, so the final snapshot does not duplicate the live text", () => {
    const snapshot = [user, assistant(reasoning("thinking"), text("Final answer"))];
    const live = [user, assistant(text("Final answer"))];
    const merged = mergeSnapshotAndLiveMessages(snapshot, live, { appendLiveOnlyMessages: true });
    expect(merged[1]!.parts.map((part) => part.type)).toEqual(["reasoning", "text"]);
    expect(visibleText(merged)).toBe("Write eight paragraphs.|Final answer");
  });

  it("keeps the normal order: snapshot without the assistant message, live message streams", () => {
    const merged = mergeSnapshotAndLiveMessages([user], [user, assistant(reasoning("r", "streaming"), text("Partial", "streaming"))], { appendLiveOnlyMessages: true });
    expect(merged.map((message) => message.id)).toEqual(["msg_user", "msg_assistant"]);
    expect(visibleText(merged)).toBe("Write eight paragraphs.|Partial");
  });

  it("takes the longer text for matching parts and keeps snapshot-only tool parts in place", () => {
    const tool = { type: "dynamic-tool", toolName: "read", toolCallId: "call_1", state: "output-available", input: {}, output: "ok" } as unknown as Part;
    const snapshot = [user, assistant(text("Short"), tool)];
    const live = [user, assistant(text("Short and longer"))];
    const merged = mergeSnapshotAndLiveMessages(snapshot, live, { appendLiveOnlyMessages: true });
    expect(merged[1]!.parts.map((part) => part.type)).toEqual(["text", "dynamic-tool"]);
    expect(visibleText(merged)).toBe("Write eight paragraphs.|Short and longer");
  });
});
