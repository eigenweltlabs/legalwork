import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { UIMessage } from "ai";
import { chatPattern, chatTurns, createChatMatcher, scanHistory, searchRows, type SearchRow } from "../src/react-app/domains/session/surface/find-in-chat";

function message(id: string, text: string, role: UIMessage["role"] = "assistant"): UIMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

test("find counts literal occurrences, ignores hidden content and preserves message identity", () => {
  const rows = searchRows([
    message("user", "§ 12 (a)?", "user"),
    message("assistant", "§ 12 (A)? and § 12 (a)?"),
    { ...message("hidden", "§ 12 (a)?"), metadata: { opencode: { summary: true } } },
    { id: "tool", role: "assistant", parts: [{ type: "reasoning", text: "§ 12 (a)?" }] },
  ]);
  const hits = createChatMatcher(chatPattern(" § 12 (a)? ")!)(rows, new Map());
  expect(hits.total).toBe(3);
  expect(hits.indexOf({ id: "assistant", occurrence: 1 })).toBe(2);
  expect([hits.at(0), hits.at(1), hits.at(2)]).toEqual([
    { id: "user", occurrence: 0 }, { id: "assistant", occurrence: 0 }, { id: "assistant", occurrence: 1 },
  ]);
  expect(searchRows([message("md", "A **notice** [period](https://hidden.invalid)")])[0].text).toBe("A notice period");
  expect(chatPattern("   ")).toBeNull();
  expect("one and two".match(chatPattern("two one")!.phrase)).toBeNull();
});

test("global search counts the selected passage once and ignores isolated words in other messages", () => {
  const query = "When is the payment due";
  const rows = [
    { id: "intro", text: "The service agreement covers the payment schedule. This is the draft." },
    { id: "prompt", text: "When is the first payment due?", cursor: "older" },
    { id: "reply", text: "The first payment is due on signature. What is the next step?" },
  ];
  const pattern = chatPattern(query, "prompt")!;
  const hits = createChatMatcher(pattern)(rows, new Map());
  expect(hits.total).toBe(1);
  expect(hits.at(0)).toEqual({ id: "prompt", occurrence: 0 });
  expect(createChatMatcher(chatPattern(query)!)(rows, new Map()).total).toBe(0);
  const exact = createChatMatcher(chatPattern("the first payment", "prompt")!)(rows, new Map());
  expect(exact.total).toBe(2);
  expect(exact.indexOf({ id: "reply", occurrence: 0 })).toBe(1);
});

test("a loose global result picks a compact passage without marking intervening paragraphs", () => {
  const pattern = chatPattern("due payment", "prompt")!;
  const closest = "Due in May. The first payment is due today.";
  expect(pattern.passage(["Due tomorrow.", closest])).toEqual({ part: 1, index: closest.indexOf("payment"), length: "payment is due".length });
  expect(pattern.passage(["Payment " + "unrelated text. ".repeat(100) + "due"])).toEqual({ part: 0, index: 0, length: 7 });
  expect(pattern.passage(["Due tomorrow.", "Payment details."])).toEqual({ part: 1, index: 0, length: 7 });
  expect(pattern.passage(["Due tomorrow."])).toBeUndefined();
});

test("older pages keep only text and a direct cursor, including across empty visible pages", async () => {
  const rows: SearchRow[] = [];
  await scanHistory("2", async cursor => ({
    count: 1, olderCursor: cursor === "1" ? undefined : "1",
    messages: cursor === "1" ? [message("early", "Historical match")] : [],
  }), new AbortController().signal, page => rows.unshift(...page));
  expect(rows).toEqual([{ id: "early", text: "Historical match", cursor: "1" }]);
  await expect(scanHistory("bad", async () => ({ count: 1, olderCursor: "bad", messages: [] }),
    new AbortController().signal, () => {})).rejects.toThrow("Repeated search cursor");
  const controller = new AbortController();
  await expect(scanHistory("cancel", async () => {
    controller.abort();
    return { count: 1, messages: [message("stale", "ignored")] };
  }, controller.signal, page => rows.unshift(...page))).rejects.toThrow();
  expect(rows).toHaveLength(1);
});

test("the rail pairs each prompt with the first public reply, skipping internal activity", () => {
  expect(chatTurns([
    message("u1", "First?", "user"), { id: "t", role: "assistant", parts: [{ type: "reasoning", text: "private" }] },
    message("a1", "Answer"), message("a2", "More"), message("u2", "Second?", "user"),
  ])).toEqual([{ id: "u1", prompt: "First?", reply: "Answer" }, { id: "u2", prompt: "Second?", reply: "" }]);
});

test("find shortcuts, split replies, global navigation, paged matches and rail previews", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/find-in-chat.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Chat navigation passed");
}, 30_000);
