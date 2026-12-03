import { diff3Merge } from "node-diff3";

// Text two people changed from the same starting point, merged as LegalWork
// merges notes (apps/server/src/text-merge.ts there, the same function): a
// task's title and description edited on two machines keep both changes.

/**
 * Lines with their line breaks; and words, the spaces between them and each
 * line break on its own (so a line edited and one added below it stay
 * apart): joined, the text as it was.
 */
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const words = (text: string) => text.match(/\n|[^\S\n]+|\S+/g) ?? [];

/**
 * diff3 finds the longest common subsequence from every pair of equal parts,
 * so its work grows with their number: for ordinary text that is small, but a
 * text of a few repeated words ("a a a …") makes it the square of the length,
 * and one request would hold the server for minutes. Past this many pairs in
 * one merge, the texts are handed back as a conflict instead.
 */
const MAX_EQUAL_PAIRS = 250_000;

function equalPairs(a: string[], b: string[]): number {
  const counts = new Map<string, number>();
  for (const part of a) counts.set(part, (counts.get(part) ?? 0) + 1);
  let pairs = 0;
  for (const part of b) pairs += counts.get(part) ?? 0;
  return pairs;
}

type Merge = (mine: string, base: string, theirs: string) => string | null;

function mergeParts(mine: string[], base: string[], theirs: string[], budget: { pairs: number }, within: Merge | null): string | null {
  budget.pairs -= equalPairs(base, mine) + equalPairs(base, theirs);
  if (budget.pairs < 0) return null;
  let merged = "";
  for (const region of diff3Merge(mine, base, theirs)) {
    if (region.ok) {
      merged += region.ok.join("");
      continue;
    }
    const conflict = region.conflict;
    const inner = conflict && within ? within(conflict.a.join(""), conflict.o.join(""), conflict.b.join("")) : null;
    if (inner === null) return null;
    merged += inner;
  }
  return merged;
}

/**
 * Two versions of a text that both changed from `base`, merged as Git does,
 * by lines, and where both changed the same lines (a paragraph is one line
 * in a note), by words. Null when both changed the same words differently:
 * then a person has to choose.
 */
export function mergeText(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const budget = { pairs: MAX_EQUAL_PAIRS };
  return mergeParts(lines(mine), lines(base), lines(theirs), budget, (a, o, b) => mergeParts(words(a), words(o), words(b), budget, null));
}
