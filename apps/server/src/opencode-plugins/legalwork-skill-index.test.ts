import { afterEach, describe, expect, test } from "bun:test";
import { Skill } from "@opencode/schema/skill";
import { Schema } from "effect";
import LegalWorkSkillTools from "./legalwork-skill-tools.js";
import { nativePluginTestRuntime } from "./native-plugin-test-support.js";
import { SKILL_INDEX_HEADER, SKILL_SUMMARY_CHARS, isCoreLibrarySkill, renderSkillIndex, skillSummary } from "../skill-index.js";

const runtimes: Array<ReturnType<typeof nativePluginTestRuntime>> = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.close(); });

const LONG = "Use when the matter concerns a lease, a supply agreement, a non-disclosure agreement, a shareholder resolution or a court deadline. It explains which clauses to read first.";
const CORE = "C:\\Users\\lawyer\\AppData\\Roaming\\legalwork\\runtime\\capability-library\\.opencode\\skills\\legal-research\\SKILL.md";

function skill(id: string, path: string, extra: { description?: string; autoinvoke?: boolean } = {}) {
  return Schema.decodeUnknownSync(Skill.Info)({ id, name: id, path, content: `# ${id}\n\nFull instructions for ${id}.`, ...extra });
}

const INSTALLED = [
  skill("legal-research", CORE, { description: "Use for legal research, legislation and case law." }),
  skill("nda-review", "/Users/lawyer/.config/opencode/skills/nda-review/SKILL.md", { description: LONG }),
  skill("workflow-assistant-lease", "/Users/lawyer/.config/opencode/skills/workflow-assistant-lease/SKILL.md", { description: "Draft a lease memo." }),
  skill("manual-only", "/Users/lawyer/.config/opencode/skills/manual-only/SKILL.md", { description: "Only when the user asks.", autoinvoke: false }),
  skill("no-description", "/Users/lawyer/.config/opencode/skills/no-description/SKILL.md"),
];

async function started() {
  const runtime = nativePluginTestRuntime();
  runtimes.push(runtime);
  runtime.skills(INSTALLED);
  await runtime.start(LegalWorkSkillTools);
  return runtime;
}

async function turn(runtime: ReturnType<typeof nativePluginTestRuntime>, sessionID = "ses_1") {
  await runtime.hook("session", "prompt", { sessionID, messageID: "msg_user", prompt: { text: "Review the NDA" }, delivery: "steer" });
  const context = { sessionID, agent: "legalwork", model: { providerID: "eigenwelt", id: "deepseek" }, system: [], messages: [], options: {}, tools: {} };
  await runtime.hook("session", "context", context);
  return JSON.stringify(context.system);
}

describe("skill summaries", () => {
  test("cap each description at a word boundary on one line", () => {
    const summary = skillSummary(`  ${LONG.replace(/ /g, "\n ")}  `);
    expect(summary.length).toBeLessThanOrEqual(SKILL_SUMMARY_CHARS + 1);
    expect(summary).toEndWith("…");
    expect(summary).not.toContain("\n");
    expect(LONG.startsWith(summary.slice(0, -1))).toBe(true);
    expect(skillSummary("Draft a lease memo.")).toBe("Draft a lease memo.");
  });

  test("render identical bytes for the same skills in any order", () => {
    const a = { id: "b-skill", description: "Second." }, b = { id: "a-skill", description: "First." };
    expect(renderSkillIndex([a, b])).toBe(renderSkillIndex([b, a]));
    expect(renderSkillIndex([a, b])).toBe(`${SKILL_INDEX_HEADER}\na-skill: First.\nb-skill: Second.`);
    expect(renderSkillIndex([])).toBe("");
  });

  test("recognise the bundled core library on Windows and POSIX paths", () => {
    expect(isCoreLibrarySkill(CORE)).toBe(true);
    expect(isCoreLibrarySkill("/home/u/.local/share/legalwork/capability-library/.opencode/skills/x/SKILL.md")).toBe(true);
    expect(isCoreLibrarySkill("/Users/lawyer/.config/opencode/skills/nda-review/SKILL.md")).toBe(false);
  });
});

describe("installed skills in the conversation", () => {
  test("leave the engine listing but stay loadable, while core and manual-only skills keep their settings", async () => {
    const runtime = await started();
    const listed = new Map(runtime.listSkills().map(item => [String(item.id), item]));
    expect(listed.get("nda-review")).toMatchObject({ autoinvoke: false, description: LONG, content: expect.stringContaining("Full instructions") });
    expect(listed.get("workflow-assistant-lease")?.autoinvoke).toBe(false);
    expect(listed.get("legal-research")?.autoinvoke).toBeUndefined();
    expect(listed.get("manual-only")?.autoinvoke).toBe(false);
    expect(listed.get("no-description")?.autoinvoke).toBeUndefined();
  });

  test("arrive once as a compact index on the first message; the system prompt stays byte-stable across turns", async () => {
    const runtime = await started();
    const system = await turn(runtime);
    const first = runtime.prompts[0]?.text ?? "";
    expect(first).toStartWith("Review the NDA\n\n<system-reminder topic=\"skills\">\n");
    expect(first).toContain(`nda-review: ${skillSummary(LONG)}`);
    expect(first).toContain("workflow-assistant-lease: Draft a lease memo.");
    expect(first).not.toContain("legal-research");
    expect(first).not.toContain("manual-only");
    expect(first).not.toContain(LONG);
    expect(system).not.toContain("nda-review");

    expect(await turn(runtime)).toBe(system);
    expect(runtime.prompts[1]?.text).toBe("Review the NDA");

    // A skill installed mid-conversation is announced in the conversation, never in the system prompt.
    runtime.skills([...INSTALLED, skill("deadline-check", "/Users/lawyer/.config/opencode/skills/deadline-check/SKILL.md", { description: "Compute a court deadline." })]);
    expect(await turn(runtime)).toBe(system);
    expect(runtime.prompts[2]?.text).toContain("deadline-check: Compute a court deadline.");
  });

  test("skills from a source registered after the plugin are indexed before the model call", async () => {
    const runtime = nativePluginTestRuntime();
    runtimes.push(runtime);
    await runtime.start(LegalWorkSkillTools);
    // Like the engine's configured skill folders: scanned, then registered after plugin setup.
    await runtime.ctx.skill.transform(editor => { for (const item of INSTALLED) editor.add(item); });
    expect(runtime.listSkills().find(item => item.id === "nda-review")?.autoinvoke).toBeUndefined();
    await turn(runtime);
    expect(runtime.listSkills().find(item => item.id === "nda-review")?.autoinvoke).toBe(false);
    expect(runtime.prompts[0]?.text).toContain("nda-review: ");
    expect(runtime.prompts[0]?.text).not.toContain("legal-research");
  });

  test("a new chat gets the index again", async () => {
    const runtime = await started();
    await turn(runtime, "ses_1");
    await turn(runtime, "ses_2");
    expect(runtime.prompts[1]?.text).toContain("nda-review: ");
  });
});
