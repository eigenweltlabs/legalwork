import { expect, test } from "bun:test";
import { nativePluginTestRuntime, nativeTestInvocation } from "./native-plugin-test-support.js";
import { GUIDANCE_SUMMARY_BUDGET, guidanceText, registerGuidance } from "./plugin-guidance.js";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { toolDisplayText } from "../native-shared-values.js";

/** Plugins that add fixed instructions to every primary chat request. */
const PLUGINS = ["legalwork-extensions-preview", "legalwork-wiki-tools", "legalwork-capabilities-knowledge", "legalwork-project-tools",
  "legalwork-storage-tools", "legalwork-task-tools", "legalwork-calendar-tools", "legalwork-scheduled-task-tools", "legalwork-skill-tools",
  "legalwork-draft-tools", "legalwork-word-tools", "legalwork-excel-tools", "legalwork-tool-image-originals", "legalwork-powerpoint-tools",
  "legalwork-sandbox", "legalwork-history-image-tools", "legalwork-tool-output", "legalwork-support-tools", "legalwork-digest-tools",
  "legalwork-review-tools"];

async function systemOf(name: string, sessionID = "ses_budget") {
  const module: { default: Parameters<ReturnType<typeof nativePluginTestRuntime>["start"]>[0] } = await import(`./${name}.js`);
  const runtime = nativePluginTestRuntime("/Users/lawyer/Matter", { directory: "/tmp/legalwork-guidance", settingsPath: "/tmp/legalwork-guidance.json" });
  await runtime.start(module.default);
  const event = { sessionID, agent: "legalwork", model: { providerID: "fixture", id: "fixture" }, system: [] as Array<{ type: string; text: string }>, messages: [], tools: {}, options: {} };
  await runtime.hook("session", "context", event);
  await runtime.close();
  return event.system.map(part => part.text);
}

test("the fixed plugin instructions in every request stay within the budget, and each full text is available on demand", async () => {
  let bytes = 0;
  for (const name of PLUGINS) {
    const parts = await systemOf(name);
    bytes += parts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    for (const text of parts) {
      const topic = /^\[guide:([a-z0-9-]+)\] /.exec(text)?.[1];
      if (topic) expect(guidanceText(topic)?.length ?? 0).toBeGreaterThan(text.length);
    }
  }
  // Was about 103 KB before the instructions moved behind legalwork_guide.
  expect(bytes).toBeLessThanOrEqual(GUIDANCE_SUMMARY_BUDGET);
});

test("the system text is byte-identical for every request of a chat and across chats", async () => {
  for (const name of PLUGINS) {
    const first = await systemOf(name, "ses_first");
    expect(await systemOf(name, "ses_first")).toEqual(first);
    expect(await systemOf(name, "ses_second")).toEqual(first);
  }
});

const fixture = Plugin.define({ id: "legalwork.guidance-fixture", async setup(ctx) {
  await registerGuidance(ctx, [{ topic: "fixture-area", summary: "Fixture area: fixture_* tools.", text: "Complete fixture instructions.", tools: tool => tool.startsWith("fixture_") }]);
} });

test("the first result of an area's tool in a chat carries the complete instructions once; Code Mode gets them on the outer result", async () => {
  const runtime = nativePluginTestRuntime();
  await runtime.start(fixture);
  const call = (sessionID: string, tool: string, id: string, messageID = "msg_1") => ({ sessionID, messageID, id, tool, status: "completed", result: { content: "tool output" } });
  const first = call("ses_direct", "fixture_read", "call_1");
  await runtime.hook("tool", "execute.after", first);
  expect(JSON.stringify(first.result)).toContain('<legalwork-guide topic=\\"fixture-area\\">');
  expect(JSON.stringify(first.result)).toContain("tool output");
  // Attested, so the window hides the guide and still parses the tool's own output.
  expect(first.result).toMatchObject({ metadata: { legalworkGuides: { "fixture-area": "Complete fixture instructions." } } });
  expect(toolDisplayText(z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(Reflect.get(first.result, "content")),
    z.record(z.string(), z.unknown()).parse(Reflect.get(first.result, "metadata")))).toBe("tool output");
  const second = call("ses_direct", "fixture_read", "call_2");
  await runtime.hook("tool", "execute.after", second);
  expect(second.result).toEqual({ content: "tool output" });
  const other = call("ses_direct", "other_tool", "call_3");
  await runtime.hook("tool", "execute.after", other);
  expect(other.result).toEqual({ content: "tool output" });

  await runtime.hook("tool", "execute.before", { sessionID: "ses_code", messageID: "msg_2", id: "outer", tool: "execute" });
  const nested = call("ses_code", "fixture_read", "inner", "msg_2");
  await runtime.hook("tool", "execute.after", nested);
  expect(nested.result).toEqual({ content: "tool output" });
  const outer = call("ses_code", "execute", "outer", "msg_2");
  await runtime.hook("tool", "execute.after", outer);
  expect(JSON.stringify(outer.result)).toContain("Complete fixture instructions.");
  await runtime.close();
});

test("legalwork_guide returns the complete instructions and marks them delivered for the chat", async () => {
  const module = await import("./legalwork-capabilities-knowledge.js");
  const runtime = nativePluginTestRuntime();
  await runtime.start(module.default);
  await runtime.start(fixture);
  const tool = runtime.tools.get("legalwork_guide");
  if (!tool) throw new Error("legalwork_guide is not registered");
  const result = await tool.execute({ topics: ["fixture-area", "missing-area"] }, nativeTestInvocation("ses_guide"));
  const text = JSON.stringify(result);
  expect(text).toContain("Complete fixture instructions.");
  expect(text).toContain("Unknown topic: missing-area");
  const later = { sessionID: "ses_guide", messageID: "msg_2", id: "call_2", tool: "fixture_read", status: "completed", result: { content: "tool output" } };
  await runtime.hook("tool", "execute.after", later);
  expect(later.result).toEqual({ content: "tool output" });
  await runtime.close();
});
