import { expect, test } from "bun:test";
import Capabilities from "./legalwork-capabilities-knowledge.js";
import { nativePluginTestRuntime } from "./native-plugin-test-support.js";

const catalog = [
  "# Code Mode", "Use search({query})", "## Available tools", "",
  "- legalwork_task_get (1 tool, none shown)",
  "- legalwork_task_update (1 tool, none shown)",
  "- cms (3 tools, 1 shown) // Firm records", "  - tools.cms.find(): Promise<string>",
  "- legalwork_assistant_react (1 tool, 1 shown)", "  - tools.legalwork_assistant_react(...)",
  "", "Skills provide specialized instructions and workflows for specific tasks.",
  "Use the skill tool to load.", "The user may also invoke a skill.", "<available_skills>",
  ...["legalwork-help", "firm-workflow", "alternate"].flatMap(id => [
    "  <skill>", `    <id>${id}</id>`, `    <name>${id === "alternate" ? "legalwork-help" : id}</name>`,
    `    <description>Trigger for ${id}</description>`, "  </skill>",
  ]),
  "</available_skills>", "", "Today's date: Mon Nov 02 2026", "<env>", "  Working directory: /project", "</env>",
].join("\n");

test("only compact the default agent's native index and preserve custom, pinned and firm content", async () => {
  const runtime = nativePluginTestRuntime();
  try {
    await runtime.start(Capabilities);
    const system = [{ text: "Firm instructions\n" + catalog }, { text: catalog }, { text: "# Code Mode\nNew engine format" }];
    const context = (agent: string) => ({ agent, sessionID: "chat", system: structuredClone(system), tools: {} });
    const output = context("legalwork");
    await runtime.hook("session", "context", output);
    expect(output.system[0]).toEqual(system[0]);
    expect(output.system[2]).toEqual(system[2]);
    const text = output.system[1].text;
    expect(text.match(/legalwork_task_\*/g)).toHaveLength(1);
    expect(text).not.toContain("legalwork_task_update");
    expect(text).not.toContain("Trigger for legalwork-help");
    for (const fragment of ["search({", "Firm records", "tools.cms.find()", "tools.legalwork_assistant_react(",
      "Trigger for firm-workflow", "<id>alternate</id>", "Trigger for alternate", "Mon Nov 02 2026", "/project"]) expect(text).toContain(fragment);
    const several = context("legalwork");
    several.system[1].text = catalog.replace("legalwork_task_update", "legalwork_calendar_event_draft");
    await runtime.hook("session", "context", several);
    expect(several.system[1].text).toContain("legalwork_{task,calendar}_*");
    const generation = context("legalwork");
    await runtime.hook("session", "generate", generation);
    expect(generation).toEqual(output);
    const worker = context("document-extractor");
    await runtime.hook("session", "context", worker);
    expect(worker.system).toEqual(system);
  } finally { await runtime.close(); }
});

test("native help preserves schema constraints, field names, tool order and custom agents without mutating the registry", async () => {
  const runtime = nativePluginTestRuntime();
  try {
    await runtime.start(Capabilities);
    const input = {
      type: "object", properties: { questions: { type: "array", minItems: 1, items: {
        type: "object", properties: { description: { type: "string", description: "Explain choice", minLength: 2 } },
        required: ["description"], additionalProperties: false,
      } } }, required: ["questions"], additionalProperties: false,
    };
    const custom = { description: "Firm-specific editing policy", input };
    const tools = {
      question: { description: "Use this tool when you need to ask the user questions", input },
      edit: custom,
      subagent: { description: "Spawns an agent in a child session.\nAvailable subagents:\n- counsel: use for firm playbooks", input },
    };
    const event = { agent: "legalwork", tools: { ...tools }, system: [] };
    await runtime.hook("session", "context", event);
    expect(Object.keys(event.tools)).toEqual(Object.keys(tools));
    expect(event.tools.edit).toBe(custom);
    expect(event.tools.subagent.description).toContain("counsel: use for firm playbooks");
    const field = event.tools.question.input.properties.questions.items.properties.description;
    expect(field).toMatchObject({ type: "string", minLength: 2 });
    expect(field).not.toHaveProperty("description");
    expect(event.tools.question.input.properties.questions.items.required).toEqual(["description"]);
    expect(event.tools.question.input.properties.questions.minItems).toBe(1);
    expect(event.tools.question.input.additionalProperties).toBe(false);
    expect(input.properties.questions.items.properties.description.description).toBe("Explain choice");
  } finally { await runtime.close(); }
});
