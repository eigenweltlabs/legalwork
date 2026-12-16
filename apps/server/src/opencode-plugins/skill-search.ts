// Search only metadata already advertised to this agent. No instruction body,
// dependency, template or unselected resource is loaded by a search.
export type SkillListing = { name: string; displayName?: string; description: string; kind: string; scope?: string };

function words(text: string) {
  return text.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue")
    .replace(/ß/g, "ss").normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
}

const noise = new Set(["a", "an", "the", "of", "to", "for", "and", "in", "on", "with", "my", "our", "use", "when",
  "der", "die", "das", "eine", "ein", "einen", "und", "fuer", "von", "zu", "mit", "im", "workflow", "skill", "assistant"]);

function relevance(term: string, tokens: string[]) {
  if (tokens.includes(term)) return 3;
  // Also match common inflections and compound words such as Vertragsprüfung.
  return term.length >= 4 && tokens.some(word => word.length >= 4 && (word.includes(term) || term.includes(word))) ? 1 : 0;
}

export function searchSkills(entries: readonly SkillListing[], query: string) {
  const phrase = words(query).join(" ");
  if (!phrase) return [];
  const terms = [...new Set(words(query).filter(term => !noise.has(term)))];
  return entries.map(item => {
    const title = words(item.name);
    const alias = words(item.displayName ?? "");
    const description = words(item.description);
    const exact = title.join(" ") === phrase || alias.join(" ") === phrase || title.join(" ").replace(/^workflow (?:assistant |tabular )?/, "") === phrase;
    const score = terms.reduce((total, term) =>
      total + 2 * Math.max(relevance(term, title), relevance(term, alias)) + relevance(term, description), 0);
    return { item, exact, score };
  }).filter(hit => hit.exact || hit.score > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score ||
      Number(b.item.scope === "project") - Number(a.item.scope === "project"))
    .slice(0, 5).map(hit => hit.item);
}
