import type { SessionContext } from "@opencode/plugin/promise/session";
import { agentSkillRoutes } from "../agent-skill-routes.js";

// Only rewrite the pinned engine's own catalog. Keep inline signatures, MCP
// namespaces, custom tools and the environment following the catalog intact.
const catalogHeader = "## Available tools\n\n";
const skillIntro = "Skills provide specialized instructions and workflows for specific tasks.";
const searchHelp = `# Code Mode
Inside execute: return search({query:"...",limit:5}) for items (path,description,signature), remaining and next. Optional namespace/offset. Use exact paths: return await tools.<name>({...}).\n`;

// Match only the pinned engine's own worktree help. Preserve unfamiliar
// versions verbatim, including other inline signatures.
const sessionMove = `- opencode (5 tools, 1 shown) // Tools for managing OpenCode itself, such as working with sessions and worktrees, searching the available models, and reading MCP resources.
  - tools.opencode.session_move({
  /** Omit to move the current session. @pattern ^ses */
  sessionID?: string,
  /** Destination directory, relative to the target session's directory or absolute. Supports ~. @minLength 1 */
  directory: string,
}): Promise<{
  /** @pattern ^ses */
  sessionID: string,
  directory: string,
}> // Move a session to another directory, or omit sessionID to move the current session. The current session moves at the ...`;
const worktreeTip = "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session_move` and make the worktree the session's working directory.";

function compactCatalog(text: string) {
  if (!text.startsWith("# Code Mode\n")) return text;
  const start = text.indexOf(catalogHeader);
  const end = text.indexOf("\n\n", start + catalogHeader.length);
  if (start < 0 || end < 0 || !text.slice(0, start).includes("search({")) return text;
  const groups = new Set<string>();
  const other: string[] = [];
  for (const line of text.slice(start + catalogHeader.length, end).split("\n")) {
    const match = /^- ((?:legalwork_(?:back_office|[a-z]+)|inapp_[a-z0-9]+|excel|ppt|storage|view|wiki|word)_)[a-z0-9_]+ \(1 tool, none shown\)$/.exec(line);
    if (match) groups.add(match[1] + "*");
    else if (/^- legalwork_(?:shell|webfetch|websearch) \(1 tool, none shown\)$/.test(line)) other.push(line.split(" (")[0]);
    else other.push(line);
  }
  if (!groups.size) return text;
  const prefixes = [...groups].filter(group => !group.startsWith("legalwork_"));
  const domains = [...groups].filter(group => group.startsWith("legalwork_")).map(group => group.slice("legalwork_".length, -2));
  if (domains.length) prefixes.push(domains.length === 1 ? `legalwork_${domains[0]}_*` : `legalwork_{${domains.join(",")}}_*`);
  return searchHelp + "Searchable prefixes: " + prefixes.join(", ") + "\n" + other.join("\n").replace(sessionMove,
    "- tools.opencode.session_move({directory:string,sessionID?:string}) returns {sessionID,directory}. Default current session. Relative or absolute paths.") + text.slice(end);
}

function compactSkills(text: string) {
  const start = text.indexOf(skillIntro);
  if (start < 0) return text;
  // Match entire, well-formed entries. Keep distinct native IDs, custom
  // descriptions and any unfamiliar markup verbatim.
  const before = text.slice(0, start);
  const skills = text.slice(start).replace(/^Skills provide [^\n]+\nUse the skill tool [^\n]+\nThe user may also invoke [^\n]+\n<available_skills>\n([\s\S]*?)\n<\/available_skills>/,
    (_block, entries: string) => {
      const remaining = entries.replace(/^  <skill>\n    <id>([\w.-]+)<\/id>\n    <name>\1<\/name>\n    <description>([^<]*)<\/description>\n  <\/skill>$/gm,
        (_entry, name: string, description: string) => Object.hasOwn(agentSkillRoutes, name) ? "" : `- ${name}  ${description}`);
      const extra = remaining.trim().replace(/\n{3,}/g, "\n\n");
      return "Already supplied <skill_content> needs no reload." + (extra ? "\nAdditional skills\n" + extra : "");
    });
  return before + skills;
}

// Shorten only known native help on the model-facing copy. All schema
// constraints, executor definitions, permissions and tool order stay intact.
const nativeHelp: Record<string, [string, string]> = {
  edit: ["Edit the contents of a file", "Replace exact unique text. Preserve indentation and omit read's line numbers. Use replaceAll for every occurrence."],
  glob: ["Search file paths using", "Glob paths from path or cwd (e.g. **/*.pdf). Hidden off, limit 100."],
  grep: ["Search file contents using", "Search files with ripgrep regex or literal. include is a file glob. Defaults to cwd, case-sensitive, 100 matches."],
  question: ["Use this tool when you need to ask", "Ask for decisions. Short header (≤30 chars), concise options, recommended first. Free text automatic. multiple enables multi-select."],
  shell: ["Execute a shell command", "Prefer dedicated tools. Quote paths and set workdir. Timeout in ms (0 disables, foreground default 120000). Background completion notifies you. Do not poll."],
  skill: ["Load a specialized skill", "Load a native skill by exact available or user-specified ID. Prefer legalwork_skill_load for firm resources."],
  todowrite: ["Create and update a todo list", "Show plan for 3+ steps, multiple tasks or on request. Replace full list when status changes."],
  webfetch: ["Fetch content from an HTTP", "Read HTTP(S), default markdown. Timeout in seconds. Prefer specialized tools."],
  websearch: ["Search the web using", "Search the web for current information. Use the current year for recent events."],
  write: ["Writes a file to the local filesystem", "Create or overwrite a file and create missing directories. Prefer edit for partial changes."],
  execute: ["Run JavaScript in a confined", "JS with search, tools and fetch. No imports, timers, files or direct-only tools. Return results, await calls. Use Promise.allSettled for independent work."],
};

function subagentHelp(text: string) {
  const start = text.indexOf("Available subagents:\n");
  if (start < 0 || !text.startsWith("Spawns an agent in a child session")) return;
  const agents = text.slice(start)
    .replace(/^- fusion-candidate: Produces one complete candidate answer for a Fusion-mode task\..*$/m, "- fusion-candidate: read-only Fusion answer for review")
    .replace(/^- explore: Fast agent specialized .*$/m, "- explore: file and code search, specify thoroughness")
    .replace(/^- general: General-purpose agent .*$/m, "- general: research and multi-step tasks")
    .replace(/^- docx-redliner: Turns a Word document .*$/m, "- docx-redliner: read-only Word comments and tracked edits plan via docx-edit");
  return "Delegate with full context or resume sessionID. background=true notifies automatically. Set model only on explicit request after lookup (providerID/modelID#variant).\n" + agents;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutDescriptions(schema: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...schema };
  delete copy.description;
  if (isRecord(copy.properties)) {
    copy.properties = Object.fromEntries(Object.entries(copy.properties).map(([key, value]) =>
      [key, isRecord(value) ? withoutDescriptions(value) : value]));
  }
  if (isRecord(copy.items)) copy.items = withoutDescriptions(copy.items);
  return copy;
}

export function compactAgentContext(event: SessionContext) {
  if (event.agent !== "legalwork") return;
  event.system = event.system.filter(part => part.text.trim() !== worktreeTip).map(part => {
    if (!part.text.startsWith("# Code Mode\n") && !part.text.startsWith(skillIntro)) return part;
    const text = compactSkills(compactCatalog(part.text))
      .replace(/Here is some useful information about the environment you are running in:\n<env>\n  Working directory: ([^\n]+)\n  Workspace root folder: \1\n/, "<env>\n  Working directory and workspace root: $1\n")
      .replace("</env>\n" + worktreeTip, "</env>")
      // LegalWork requires project-local scratch, so omit the conflicting native temp suggestion.
      .replace(/\n  Prefer [^\n]+ over generic system temporary directories such as \/tmp; it is pre-created and approved for external access\.(?=\n<\/env>)/, "");
    return { ...part, text };
  });
  for (const [name, tool] of Object.entries(event.tools)) {
    // These built-in schemas have no references. The provider needs the
    // parameter definitions, not the repeated Zod dialect annotation.
    if (["read", "view_create", "view_update"].includes(name) &&
        tool.input.$schema === "https://json-schema.org/draft/2020-12/schema" &&
        /^(Read files \(line numbers|Preview an OpenUI|Preview only\. Read view_catalog)/.test(tool.description)) {
      const { $schema: _dialect, ...input } = tool.input;
      event.tools[name] = { ...tool, input };
      continue;
    }
    const help = Object.hasOwn(nativeHelp, name) ? nativeHelp[name] : undefined;
    const description = name === "subagent" ? subagentHelp(tool.description)
      : help && tool.description.startsWith(help[0]) ? help[1] : undefined;
    if (!description) continue;
    const platform = name === "shell" && tool.description.match(/Commands run on [^\n.]+\./)?.[0];
    event.tools[name] = { ...tool, description: platform ? platform + " " + description : description, input: withoutDescriptions(tool.input) };
  }
}
