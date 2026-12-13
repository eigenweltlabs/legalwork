import type { Plugin } from "@opencode/plugin";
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

function compactSkills(text: string, skills: ReadonlyMap<string, string>) {
  const header = text.indexOf(skillHeader);
  const start = header + skillHeader.length;
  const end = text.indexOf(skillFooter, start);
  if (header < 0 || end < 0 || !text.slice(0, header).includes(skillIntro)) return text;

  const hints: string[] = [];
  const remaining = text.slice(start, end).replace(
    /^  <skill>\n    <id>([\w.-]+)<\/id>\n    <name>\1<\/name>\n    <description>([^<\n]*)<\/description>\n  <\/skill>\n/gm,
    (entry, id: string, description: string) => {
      if (!Object.hasOwn(routes, id) || skills.get(id) !== description) return entry;
      hints.push(id + ": " + routes[id]);
      return "";
    },
  );
  if (!hints.length) return text;
  return text.slice(0, start) + remaining + skillFooter + "\nLegalWork skills via legalwork_skill_load\n" +
    hints.join("\n") + text.slice(end + skillFooter.length);
}

// Leave built-in help, signatures, third-party entries and unknown formats
// verbatim. The engine's registry, schemas and permissions are never edited.
export function compactLegalWorkCatalog(text: string, tools: ReadonlySet<string>, skills: ReadonlyMap<string, string>) {
  if (text.startsWith("# Code Mode\n")) return compactSkills(compactTools(text, tools), skills);
  return text.startsWith(skillIntro) ? compactSkills(text, skills) : text;
}

export function bundledSkill(skill: { id: string; name: string; path?: string }) {
  return skill.id === skill.name && Object.hasOwn(routes, skill.id) &&
    skill.path?.replaceAll("\\", "/").endsWith("/capability-library/.opencode/skills/" + skill.id + "/SKILL.md");
}

export async function registerLegalWorkCatalog(ctx: Plugin.Context) {
  const tools = bundledTools.get(ctx) ?? new Set<string>();
  // The skill editor can run before configured files are resolved. Read the
  // final catalog once per load and invalidate on a native skill refresh.
  let loaded: Promise<Map<string, string>> | undefined;
  await ctx.skill.transform(() => { loaded = undefined; });
  const readSkills = async () => {
    const skills = new Map<string, string>();
    const { data } = await ctx.skill.list();
    for (const skill of data) {
      if (skill.description && bundledSkill(skill)) skills.set(skill.id, skill.description);
    }
    return skills;
  };
  await registerModelContext(ctx, async event => {
    if (event.agent !== "legalwork") return;
    const skills = await (loaded ??= readSkills()).catch(() => {
      // Keep every skill visible if discovery fails and retry next time.
      loaded = undefined;
      return new Map<string, string>();
    });
    event.system = event.system.map(part => {
      const text = compactLegalWorkCatalog(part.text, tools, skills);
      return text === part.text ? part : { ...part, text };
    });
  });
}
