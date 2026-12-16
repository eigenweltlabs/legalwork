import { nativePluginTools } from "./native-plugin-test-support.js";
import { CORE_OPENCODE_FILES } from "../core-skills.js";
const LegalWorkSkillTools = (context = {}) => nativePluginTools(LegalWorkSkillToolsDefinition, context);
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import LegalWorkSkillToolsDefinition from "./legalwork-skill-tools.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSkillMarkdown,
  fitSkillName,
  resolveSkillName,
} from "../skill-tool-content.js";

type Recorded = { url: string; method: string; body: Record<string, unknown> | null; headers: Headers };

const originalFetch = globalThis.fetch;
const originalUrl = process.env.LEGALWORK_SERVER_URL;
const originalToken = process.env.LEGALWORK_SERVER_TOKEN;
const originalWikiToken = process.env.LEGALWORK_WIKI_AGENT_TOKEN;

let requests: Recorded[] = [];
let installedNames: string[] = [];
let existingCorrection = false;

// The office-plugin-shared workspace lookup caches per URL, so every test hits
// the same server URL and workspace to keep the cache consistent.
const SERVER_URL = "http://127.0.0.1:9911";
const WORKSPACE = { id: "ws-1", path: "/firm/matters" };
let workspace = WORKSPACE;

function stubFetch() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    requests.push({ url, method, body, headers: new Headers(init?.headers) });

    const path = url.slice(SERVER_URL.length);
    if (path === "/workspaces") {
      return new Response(JSON.stringify({ items: [workspace] }), { status: 200 });
    }
    if (path === "/workspace/ws-1/skills/wiki-setup/composed") {
      return Response.json({ chain: [{ name: "wiki-setup", directory: join(workspace.path, "Skills/wiki-setup"), files: [{ path: "SKILL.md", size: 12 }] }] });
    }
    if (path.startsWith("/workspace/ws-1/skills/wiki-setup/package-file?")) return Response.json({ text: "Wiki-local setup" });
    if (path.startsWith("/workspace/ws-1/skills?")) {
      return new Response(JSON.stringify({ items: installedNames.map((name) => ({ name, scope: "global", ...(existingCorrection ? { kind: "workflow" } : {}) })) }), {
        status: 200,
      });
    }
    if (path === "/workspace/ws-1/skills" && method === "POST") {
      const name = String(body?.name ?? "");
      installedNames.push(name);
      return new Response(
        JSON.stringify({ name, path: `/config/opencode/skills/${name}/SKILL.md`, scope: "global" }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ message: `unexpected ${method} ${path}` }), { status: 404 });
  }) as typeof fetch;
}

async function createSkill(args: Record<string, unknown>) {
  const plugin = await LegalWorkSkillTools();
  const raw = await plugin.tool.legalwork_skill_create.execute(args, { directory: WORKSPACE.path });
  return JSON.parse(raw) as Record<string, unknown>;
}

beforeEach(() => {
  requests = [];
  installedNames = [];
  existingCorrection = false;
  workspace = WORKSPACE;
  delete process.env.LEGALWORK_WIKI_AGENT_TOKEN;
  process.env.LEGALWORK_SERVER_URL = SERVER_URL;
  process.env.LEGALWORK_SERVER_TOKEN = "test-token";
  stubFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.LEGALWORK_SERVER_URL;
  else process.env.LEGALWORK_SERVER_URL = originalUrl;
  if (originalToken === undefined) delete process.env.LEGALWORK_SERVER_TOKEN;
  else process.env.LEGALWORK_SERVER_TOKEN = originalToken;
  if (originalWikiToken === undefined) delete process.env.LEGALWORK_WIKI_AGENT_TOKEN;
  else process.env.LEGALWORK_WIKI_AGENT_TOKEN = originalWikiToken;
});

test("describe returns only requested, advertised metadata without loading packages or granting reads", async () => {
  const plugin = await LegalWorkSkillTools();
  try {
    const workflow = { id: "workflow-assistant-cite", name: "workflow-assistant-cite",
      description: "Verify authorities. ".repeat(10) + "Check quotations.", path: "/app/skills/cite/SKILL.md" };
    const alias = { id: "firm-tables", name: "accounts", description: "Compare\nfinancial statements.", path: "/app/skills/firm-tables/SKILL.md" };
    const builtin = { id: "report", name: "Report", description: "Report an issue." };
    const hidden = { id: "private", name: "private", description: "Confidential", path: "/app/skills/private/SKILL.md" };
    plugin.runtime.skills.push(workflow, alias, builtin, hidden);
    const advertise = async (sessionID: string, entries: typeof plugin.runtime.skills) => {
      const rows = entries.map(({id, name, description}) =>
        `  <skill>\n    <id>${id}</id>\n    <name>${name}</name>\n    <description>${description}</description>\n  </skill>\n`);
      const text = "Skills provide specialized instructions and workflows for specific tasks.\n<available_skills>\n" + rows.join("") + "</available_skills>";
      const event = { agent: "legalwork", sessionID, system: [{ type: "text", text }], messages: [] };
      await plugin.runtime.hook("session", "context", event);
      return event.system[0].text;
    };
    const prompt = await advertise("first", [workflow, alias, builtin]);
    expect(prompt).not.toContain("Check quotations.");
    expect(prompt).toContain("<id>report</id>");
    await advertise("second", [hidden]);
    const describe = plugin.tool.legalwork_skill_describe;
    const names = [alias.id, workflow.id, alias.id, "quotations", hidden.id, builtin.id];
    expect(JSON.parse(await describe.execute({ names }, { sessionID: "first" }))).toEqual({
      ok: true, unavailable: ["quotations", hidden.id],
      skills: [
        { name: alias.id, displayName: alias.name, description: alias.description, loader: "skill" },
        { name: workflow.id, description: workflow.description, loader: "legalwork_skill_load" },
        { name: builtin.id, displayName: builtin.name, description: builtin.description, loader: "skill" },
      ],
    });
    expect(JSON.parse(await describe.execute({ names: [workflow.id] }, { sessionID: "second" }))).toEqual({
      ok: true, skills: [], unavailable: [workflow.id],
    });
    expect(JSON.parse(await describe.execute({ names }, { sessionID: "unknown" })).ok).toBe(false);
    expect(requests).toEqual([]);
    await expect(plugin.tool.legalwork_skill_read.execute({ name: workflow.id, path: "SKILL.md" },
      { sessionID: "first", directory: WORKSPACE.path })).rejects.toThrow("Load this skill");
  } finally { await plugin.close(); }
});

test("describe requires names and list remains a library inventory without keyword queries", async () => {
  const plugin = await LegalWorkSkillTools();
  try {
    for (const input of [{ names: [] }, { names: [" "] }, { query: "review" }]) {
      await expect(plugin.tool.legalwork_skill_describe.execute(input)).rejects.toThrow();
    }
    await expect(plugin.tool.legalwork_skill_list.execute({ query: "review" })).rejects.toThrow();
    installedNames.push("pdf-tools", "workflow-assistant-cite");
    const inventory = JSON.parse(await plugin.tool.legalwork_skill_list.execute({}, { directory: WORKSPACE.path }));
    expect(inventory.skills).toMatchObject([{ name: "pdf-tools" }]);
    expect(inventory.workflows).toMatchObject([{ name: "workflow-assistant-cite" }]);
  } finally { await plugin.close(); }
});

test("wiki-local skill loading and resource reads retain authenticated chat origin", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "wiki-skill-origin-")));
  try {
    workspace = { id: "ws-1", path: directory };
    process.env.LEGALWORK_WIKI_AGENT_TOKEN = "test-wiki-runtime-token";
    const context = { directory, sessionID: "wiki-chat", ask: async () => {} };
    const plugin = await LegalWorkSkillTools();
    expect(JSON.parse(await plugin.tool.legalwork_skill_load.execute({ name: "wiki-setup" }, context)).ok).toBe(true);
    expect(JSON.parse(await plugin.tool.legalwork_skill_read.execute({ name: "wiki-setup", path: "SKILL.md" }, context)).ok).toBe(true);
    expect(requests.filter(request => request.url.includes("/skills/"))).toHaveLength(2);
    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe("Bearer test-token");
      expect(request.headers.get("x-legalwork-wiki-agent-token")).toBe("test-wiki-runtime-token");
      expect(request.headers.get("x-legalwork-wiki-agent-session")).toBe("wiki-chat");
      expect(request.headers.get("x-legalwork-wiki-agent-directory")).toBe(encodeURIComponent(directory));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("skill naming", () => {
  test("slugifies a free-text name, transliterating umlauts", () => {
    expect(fitSkillName("Antrag Baugenehmigung (Bayern)")).toBe("antrag-baugenehmigung-bayern");
    expect(fitSkillName("Mandanten-E-Mails kurz und persönlich")).toBe("mandanten-e-mails-kurz-und-persoenlich");
    expect(fitSkillName("Prüfung Größe Übersicht")).toBe("pruefung-groesse-uebersicht");
    expect(fitSkillName("Résumé café")).toBe("resume-cafe");
  });

  test("drops whole trailing words to fit the 200-char name cap", () => {
    const fitted = fitSkillName(`workflow assistant a very long ${"german sounding workflow name that keeps going ".repeat(5)}`);
    expect(fitted.length).toBeLessThanOrEqual(200);
    expect(fitted.endsWith("-")).toBe(false);
    expect(fitted.startsWith("workflow-assistant-a-very-long")).toBe(true);
  });

  test("marks workflows with the workflow-<type>- prefix the app filters on", () => {
    expect(resolveSkillName({ name: "NDA review", kind: "workflow", workflowType: "assistant" })).toBe(
      "workflow-assistant-nda-review",
    );
    expect(resolveSkillName({ name: "workflow-tabular-lease-terms", kind: "workflow", workflowType: "assistant" })).toBe(
      "workflow-assistant-lease-terms",
    );
    expect(resolveSkillName({ name: "NDA review", kind: "skill", workflowType: "assistant" })).toBe("nda-review");
  });

  test("does not stack the prefix when the name already carries one", () => {
    expect(
      resolveSkillName({ name: "workflow-assistant-nda-review", kind: "workflow", workflowType: "assistant" }),
    ).toBe("workflow-assistant-nda-review");
  });
});

describe("SKILL.md content", () => {
  test("keeps frontmatter to name + description so the engine loads it", () => {
    const md = buildSkillMarkdown({
      fullName: "workflow-assistant-nda-review",
      description: 'Use when reviewing an "NDA".',
      instructions: "Do the review.",
      kind: "workflow",
      workflowType: "assistant",
    });
    expect(md.startsWith('---\nname: workflow-assistant-nda-review\ndescription: "Use when reviewing an \\"NDA\\"."\n---\n')).toBe(true);
    expect(md).not.toContain("kind: workflow");
    expect(md).toContain("Do the review.");
  });

  test("rejects retired tabular workflow creation and points authors to the prompt library", async () => {
    await expect(createSkill({ name: "Lease terms", description: "Reusable questions", instructions: "Rent, term, break clause", kind: "workflow", workflowType: "tabular" })).rejects.toThrow();
    expect(requests).toHaveLength(0);
    const plugin = await LegalWorkSkillTools();
    const guidance: { system: Array<{type:"text";text:string}> } = { system: [] };
    await plugin.runtime.hook("session", "context", guidance);
    expect(guidance.system).toEqual([]);
    expect((CORE_OPENCODE_FILES.find(file => file.path === ".opencode/skills/legalwork-skill-authoring/SKILL.md")?.content ?? "")).toContain("author-review-prompts");
    expect((CORE_OPENCODE_FILES.find(file => file.path === ".opencode/skills/legalwork-skill-authoring/SKILL.md")?.content ?? "")).toContain("legalwork_review_library_save");
  });
});

describe("legalwork_skill_create", () => {
  // The desktop Skills/Workflows screens list the shared library only — a skill
  // written into the workspace never shows up there.
  test("installs into the shared library, not the workspace", async () => {
    const result = await createSkill({
      name: "NDA review",
      description: "Use when a counterparty sends an NDA.",
      instructions: "Review the NDA against the firm playbook.",
      kind: "workflow",
    });

    expect(result).toMatchObject({ ok: true, name: "workflow-assistant-nda-review", kind: "workflow" });
    const post = requests.find((entry) => entry.method === "POST");
    expect(post?.url).toBe(`${SERVER_URL}/workspace/ws-1/skills`);
    expect(post?.body).toMatchObject({ name: "workflow-assistant-nda-review", scope: "global" });
  });

  test("refuses to silently replace an existing name", async () => {
    installedNames.push("workflow-assistant-nda-review");
    const result = await createSkill({
      name: "NDA review",
      description: "Use when a counterparty sends an NDA.",
      instructions: "Review it.",
      kind: "workflow",
    });

    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("already exists");
    expect(requests.some((entry) => entry.method === "POST")).toBe(false);
  });

  test.each(["global", "project"])("saves %s corrections in Workflows even for older callers", async (scope) => {
    const lesson = { base: "de-civil-deadlines", appliesWhen: "Absolute payment-order cutoff", correction: "Require the later procedural record.", examples: [{ input: "Record missing", expected: "No date" }, { input: "Ordinary response", expected: "Calculate the supported period" }] };
    const result = await createSkill({ name: "Payment order cutoff", description: "Use for payment-order objections.", instructions: "Check which cutoff was requested.", kind: "skill", ...(scope === "project" ? { scope } : {}), lesson });
    expect(result).toMatchObject({ ok: true, name: "workflow-assistant-payment-order-cutoff", kind: "workflow", scope, extends: lesson.base });
    expect(String(result.message)).toContain("in Workflows");
    expect(String(result.message)).toContain("loads automatically");
    const body = requests.find((entry) => entry.method === "POST")?.body;
    expect(body).toMatchObject({ name: result.name, scope, lesson });
    expect(body?.content).not.toContain("kind:");
  });

  test("editing a previously saved correction preserves its unprefixed name", async () => {
    installedNames.push("payment-order-cutoff");
    existingCorrection = true;
    const result = await createSkill({ name: "payment-order-cutoff", description: "Use for payment-order objections.", instructions: "Refined instructions.", kind: "workflow", overwrite: true });
    expect(result).toMatchObject({ ok: true, name: "payment-order-cutoff", kind: "workflow" });
    expect(requests.find((entry) => entry.method === "POST")?.body).toMatchObject({ name: "payment-order-cutoff" });
  });

  test("overwrites when asked", async () => {
    installedNames.push("workflow-assistant-nda-review");
    const result = await createSkill({
      name: "NDA review",
      description: "Use when a counterparty sends an NDA.",
      instructions: "Review it.",
      kind: "workflow",
      overwrite: true,
    });

    expect(result.ok).toBe(true);
    expect(requests.some((entry) => entry.method === "POST")).toBe(true);
  });

  test("reports a missing server connection instead of throwing", async () => {
    delete process.env.LEGALWORK_SERVER_TOKEN;
    const result = await createSkill({
      name: "NDA review",
      description: "Use when a counterparty sends an NDA.",
      instructions: "Review it.",
    });

    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("not configured");
  });
});

describe("system prompt", () => {
  test("treats workflows as automatically discoverable user-facing skills", async () => {
    const plugin = await LegalWorkSkillTools();
    const output: { system: Array<{type:"text";text:string}> } = { system: [] };
    await plugin.runtime.hook("session", "context", output);
    // Authoring rules load with the legalwork-skill-authoring skill.
    expect(output.system).toEqual([]);
    for (const text of ["legalwork_skill_create", "Both kinds can be loaded automatically", "kind=workflow, lesson="]) expect((CORE_OPENCODE_FILES.find(file => file.path === ".opencode/skills/legalwork-skill-authoring/SKILL.md")?.content ?? "")).toContain(text);
  });
});

test("editing an existing tabular workflow keeps its original callable name", async () => {
  installedNames.push("workflow-tabular-lease-terms");
  const result = await createSkill({ name: "workflow-tabular-lease-terms", description: "Use when reviewing leases.", instructions: "Keep these exact existing instructions.", kind: "workflow", overwrite: true });
  expect(result).toMatchObject({ ok: true, name: "workflow-tabular-lease-terms", workflowType: "assistant" });
  expect(requests.find(request => request.method === "POST")?.body).toMatchObject({ name: "workflow-tabular-lease-terms" });
});


test("configured skill resources are used without speculative template reconfirmation", async () => {
  const plugin = await LegalWorkSkillTools();
  try {
    const context: { system: Array<{ type: "text"; text: string }> } = { system: [] };
    await plugin.runtime.hook("session", "context", context);
    expect(context.system).toEqual([]);
    const guidance = plugin.tool.legalwork_skill_load.description;
    expect(guidance).toContain("load and use its configured resources, templates and defaults");
    expect(guidance).toContain("Do not ask the user to reconfirm the firm name");
    expect(guidance).toContain("an approval the skill or tool explicitly requires");
    expect(guidance).toContain("missing facts about a future case do not block recording its condition");
  } finally { await plugin.close(); }
});
