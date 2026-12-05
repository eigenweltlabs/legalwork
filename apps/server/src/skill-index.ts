/**
 * A compact index of installed skills for the model.
 *
 * The engine advertises every model-invocable skill in each request as an XML
 * entry with its id, name and full description (up to 1,024 characters): about
 * 212 prompt tokens per skill. LegalWork instead lists installed skills one per
 * line with a capped summary and lets the model load the full skill on use.
 * The app's bundled core skills keep the engine's own listing.
 */

/** Folder of the app's private bundled core library (`managedCoreLibraryRoot`). */
export const CORE_LIBRARY_FOLDER = "capability-library";

/** Longest summary per skill; with the id this keeps a line under ~40 tokens. */
export const SKILL_SUMMARY_CHARS = 100;

export const SKILL_INDEX_HEADER =
  "Installed skills, one per line as `ID: summary` (summaries are shortened). When a task matches one, load it with the skill tool by its ID before you start. These skills are available even if an earlier notice listed their IDs as no longer available.";

export function isCoreLibrarySkill(path: string): boolean {
  return path.replaceAll("\\", "/").includes(`/${CORE_LIBRARY_FOLDER}/`);
}

/** A skill the engine would list for the model, outside the bundled core library. */
export function indexableSkill(skill: { autoinvoke?: boolean; description?: string; path: string }): boolean {
  return skill.autoinvoke !== false && skill.description !== undefined && !isCoreLibrarySkill(skill.path);
}

/** The description on one line, cut at a word boundary to at most SKILL_SUMMARY_CHARS. */
export function skillSummary(description: string): string {
  const text = description.replace(/\s+/g, " ").trim();
  if (text.length <= SKILL_SUMMARY_CHARS) return text;
  const head = text.slice(0, SKILL_SUMMARY_CHARS);
  const space = head.lastIndexOf(" ");
  return `${(space > SKILL_SUMMARY_CHARS / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** Identical skills render identical bytes, whatever order the engine lists them in. */
export function renderSkillIndex(skills: ReadonlyArray<{ id: string; description: string }>): string {
  if (skills.length === 0) return "";
  const lines = [...skills].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(skill => `${skill.id}: ${skillSummary(skill.description)}`);
  return [SKILL_INDEX_HEADER, ...lines].join("\n");
}
