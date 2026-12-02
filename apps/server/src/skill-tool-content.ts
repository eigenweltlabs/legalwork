// Same cap as validateSkillName. The engine passes a skill's name to its single
// `skill` tool as an argument, so the providers' 64-char tool-name cap doesn't apply.
const MAX_SKILL_NAME_LENGTH = 200;

/**
 * Coerce a free-text name into a valid kebab-case slug of at most 200 chars,
 * dropping whole trailing words rather than cutting mid-word (same rule the
 * desktop import uses, so a name behaves identically whichever path created it).
 */
export function fitSkillName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    // German umlauts first: NFKD would split "ö" into "o" + a combining mark, and the
    // mark would become "-" ("persönlich" → "perso-nlich"). Then drop other accents.
    .normalize("NFC")
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return "";
  if (cleaned.length <= MAX_SKILL_NAME_LENGTH) return cleaned;
  const words = cleaned.split("-");
  let candidate = words[0]!.slice(0, MAX_SKILL_NAME_LENGTH);
  for (let index = 1; index < words.length; index += 1) {
    const next = `${candidate}-${words[index]}`;
    if (next.length > MAX_SKILL_NAME_LENGTH) break;
    candidate = next;
  }
  return candidate.replace(/-+$/g, "");
}

/**
 * Workflows are marked by a `workflow-<type>-` name prefix, not by frontmatter:
 * the app detects them by it, and the engine skips a SKILL.md that carries
 * non-standard frontmatter keys. Mirrors the Workflows view's naming.
 */
export function resolveSkillName(input: { name: string; kind: "skill" | "workflow"; workflowType: "assistant" }): string {
  const slug = fitSkillName(input.name);
  if (!slug) return "";
  if (input.kind !== "workflow") return slug;
  const bare = slug.replace(/^workflow-(?:assistant|tabular)-/, "").replace(/^workflow-/, "");
  return fitSkillName(`workflow-${input.workflowType}-${bare}`);
}

/**
 * Build the SKILL.md. Frontmatter stays standard (name + description only) so
 * the engine loads it as an ordinary skill. Review prompts use the structured library.
 */
export function buildSkillMarkdown(input: {
  fullName: string;
  description: string;
  instructions: string;
  kind: "skill" | "workflow";
  workflowType: "assistant";
}): string {
  const frontmatter = `---\nname: ${input.fullName}\ndescription: ${JSON.stringify(input.description.trim())}\n---\n`;
  const body = input.instructions.trim();
  return `${frontmatter}\n${body}\n`;
}
