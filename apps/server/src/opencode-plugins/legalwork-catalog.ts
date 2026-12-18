import type { Plugin } from "@opencode/plugin";
import { isValidSkillName } from "../validators.js";
import { registerModelContext } from "./native-review-worker.js";

const routes: Record<string, string> = {
  "legalwork-documents": "Word, Excel, PowerPoint, Markdown, templates, redlines and locations",
  "docx-edit": "Word file fallback only after legalwork-documents",
  "libra-research": "Libra by Wolters Kluwer",
  "legalwork-app-icon": "App icons",
  "benchmark-task": "Benchmarks and evaluations",
  "pdf-tools": "Annotate, fill or sign PDFs. Use read for reading",
  "start-tabular-review": "Tabular review, results and reports",
  "author-review-prompts": "Reusable review prompts and sets",
  "legal-research": "Legal research. Check integrations before paywalls",
  "legalwork-back-office": "CRM changes, project creation and metadata",
  "legalwork-project-setup": "Initialize projects from folders",
  "legalwork-file-storage": "Drive, OneDrive, SharePoint and network storage",
  "legalwork-tasks": "Firm tasks including [task <id> via legalwork_task_get]",
  "legalwork-scheduling": "Recurring or timed work. Local morning defaults to 06:00",
  "legalwork-wiki": "Write or propose wiki pages",
  "legalwork-browser": "Websites and downloads. Login setup via legalwork_browser_request_password",
  "legalwork-skill-authoring": "Skills, workflows, expert corrections",
  "legalwork-apps": "Apps and buttons. Discuss functionality only",
  "legalwork-help": "Features, troubleshooting, settings, support tickets",
};

// The combined plugin gives each project load its own set. Only tools built
// by LegalWork in that load qualify, even if a custom tool shares a prefix.
export const bundledTools = new WeakMap<Plugin.Context, Set<string>>();

const toolHeader = "## Available tools\n\n";
const skillIntro = "Skills provide specialized instructions and workflows for specific tasks.";

function compactTools(text: string, tools: ReadonlySet<string>) {
  const header = text.indexOf(toolHeader);
  const start = header + toolHeader.length;
  const end = text.indexOf("\n\n", start);
  if (header < 0 || end < 0 || !text.slice(0, header).includes("search({")) return text;

  const groups = new Set<string>();
  const remaining = text.slice(start, end).split("\n").filter(line => {
    const row = /^- (((?:legalwork_(?:back_office|[a-z]+)|inapp_[a-z0-9]+|excel|ppt|storage|view|wiki|word)_)[a-z0-9_]+) \(1 tool, none shown\)$/.exec(line);
    if (!row || !tools.has(row[1])) return true;
    groups.add(row[2] + "*");
    return false;
  });
  if (!groups.size) return text;
  const hints = "LegalWork tools by prefix: " + [...groups].join(", ");
  return text.slice(0, start) + [hints, ...remaining].join("\n") + text.slice(end);
}

const skillHeader = "<available_skills>\n";
const skillFooter = "</available_skills>";

export type CatalogSkill = { description: string; bundled: boolean; nativeName?: string; verbatim?: boolean };
type Visible = Map<string, CatalogSkill>;

// Roughly 1,500–2,000 tokens across providers. Preserve names and native
// entries even if they alone exceed the budget. Spend the rest on hints.
const catalogBytes = 6_000;

function workflowHint(description: string) {
  const line = description.replace(/\s+/g, " ").trim();
  const characters = Array.from(line);
  if (characters.length <= 140) return line;
  const prefix = characters.slice(0, 139).join("");
  return (prefix.replace(/\s+\S*$/, "") || prefix) + "…";
}

function compactSkills(text: string, skills: ReadonlyMap<string, CatalogSkill>, visible: Visible) {
  const header = text.indexOf(skillHeader);
  const start = header + skillHeader.length;
  const end = text.indexOf(skillFooter, start);
  if (header < 0 || end < 0 || !text.slice(0, header).includes(skillIntro)) return text;

  const core: [string, string][] = [];
  const workflows: [string, string][] = [];
  const titles: string[] = [];
  const native: string[] = [];
  const remaining = text.slice(start, end).replace(
    /^  <skill>\n    <id>([\w.:-]+)<\/id>\n    <name>([^<\n]+)<\/name>\n    <description>([^<]*)<\/description>\n  <\/skill>\n/gm,
    (entry, id: string, name: string, description: string) => {
      const match = skills.get(id);
      if (!match || (match.nativeName ?? id) !== name || match.description !== description) return entry;
      visible.set(id, match);
      if (match.verbatim) return entry;
      if (match.nativeName) native.push(id === name ? id : id + " (" + name + ")");
      else if (match.bundled && Object.hasOwn(routes, id)) core.push([id, routes[id]]);
      else if (id.startsWith("workflow-")) workflows.push([id, workflowHint(description)]);
      else titles.push(id);
      return "";
    },
  );
  if (!core.length && !workflows.length && !titles.length && !native.length) return text;

  const hints = [...core, ...workflows];
  const rows = hints.map(([id]) => id);
  const before = [skillHeader + remaining + skillFooter];
  if (rows.length || titles.length) before.push("LegalWork skills via legalwork_skill_load");
  if (titles.length) rows.push("Other installed skills: " + titles.join(", "));
  if (native.length) rows.push("Native skill IDs via skill: " + native.join(", "));

  const render = () => [...before, ...rows].join("\n");
  let available = catalogBytes - Buffer.byteLength(render());
  for (const [i, [id, hint]] of hints.entries()) {
    const cost = Buffer.byteLength(": " + hint);
    if (!hint || cost > available) continue;
    rows[i] = id + ": " + hint;
    available -= cost;
  }
  return text.slice(0, header) + render() + text.slice(end + skillFooter.length);
}

// Leave built-in help, MCP namespaces, inline signatures and
// unfamiliar formats verbatim. Never edit the registry or the user's files.
export function compactLegalWorkCatalog(text: string, tools: ReadonlySet<string>, skills: ReadonlyMap<string, CatalogSkill>, visible: Visible = new Map()) {
  if (text.startsWith("# Code Mode\n")) return compactSkills(compactTools(text, tools), skills, visible);
  return text.startsWith(skillIntro) ? compactSkills(text, skills, visible) : text;
}

export function catalogSkill(skill: { id: string; name: string; path?: string; description?: string; autoinvoke?: boolean }): CatalogSkill | undefined {
  if (!skill.description || skill.autoinvoke === false) return;
  const path = skill.path?.replaceAll("\\", "/");
  const packagePath = path?.match(/(?:^|\/)(?:skills|Skills)\/(.+)\/SKILL\.md$/)?.[1];
  // Built-ins and remote skills keep their original XML and native loader.
  if (!path || path.includes("://") || !packagePath || skill.id === "opencode" || skill.id === "report") {
    return { description: skill.description, bundled: false, nativeName: skill.name, verbatim: true };
  }
  // listSkillsInDir supports direct packages and one category level.
  // Keep deeper imports, aliases and unsupported names on their native ID.
  if (skill.id !== skill.name || !isValidSkillName(skill.id) || packagePath.split("/").length > 2) {
    return { description: skill.description, bundled: false, nativeName: skill.name };
  }
  return { description: skill.description, bundled: path.endsWith("/capability-library/.opencode/skills/" + skill.id + "/SKILL.md") };
}

// A Code Mode refresh is a chronological system message, separate from the
// initial catalog. Only shorten the same LegalWork rows on the outgoing copy.
const changeHeader = "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog.\n\n";
export function compactCatalogUpdate(text: string, tools: ReadonlySet<string>) {
  if (!text.startsWith(changeHeader + "# Code Mode\n")) return text;
  const catalog = text.slice(changeHeader.length);
  // A refresh can end at the last tool instead of continuing with skills.
  return changeHeader + compactTools(catalog + "\n\n", tools).slice(0, -2);
}


export async function registerLegalWorkCatalog(ctx: Plugin.Context) {
  const tools = bundledTools.get(ctx) ?? new Set<string>();
  // Describe only entries the engine actually advertised to this session.
  // Keep description references, never the contents of skill files.
  const advertised = new Map<string, Visible>();
  let loaded: Promise<Map<string, CatalogSkill>> | undefined;
  await ctx.skill.transform(() => { loaded = undefined; advertised.clear(); });
  const readSkills = async () => {
    const skills = new Map<string, CatalogSkill>();
    const { data } = await ctx.skill.list();
    for (const skill of data) {
      const item = catalogSkill(skill);
      if (item) skills.set(skill.id, item);
    }
    return skills;
  };
  await registerModelContext(ctx, async event => {
    if (event.agent !== "legalwork") return;
    const skills = await (loaded ??= readSkills()).catch(() => {
      loaded = undefined;
      return new Map<string, CatalogSkill>();
    });
    const visible: Visible = new Map();
    event.system = event.system.map(part => {
      const text = compactLegalWorkCatalog(part.text, tools, skills, visible);
      return text === part.text ? part : { ...part, text };
    });
    event.messages = event.messages.map(message => {
      if (message.role !== "system") return message;
      const content = message.content.map(part => {
        if (part.type !== "text") return part;
        const text = compactCatalogUpdate(part.text, tools);
        return text === part.text ? part : { ...part, text };
      });
      return { ...message, content };
    });

    advertised.delete(event.sessionID);
    if (advertised.size >= 128) {
      const oldest = advertised.keys().next().value;
      if (oldest) advertised.delete(oldest);
    }
    advertised.set(event.sessionID, visible);
  });
  return (sessionID: string) => advertised.get(sessionID);
}
