import { describe, expect, it } from "vitest";
import { mergeText } from "./text-merge.ts";

describe("mergeText", () => {
  it("keeps both changes to different lines and words, and hands back the same words changed differently", () => {
    expect(mergeText("one\ntwo\nthree\n", "one!\ntwo\nthree\n", "one\ntwo\nthree?\n")).toBe("one!\ntwo\nthree?\n");
    expect(mergeText("the quick fox", "the slow fox", "the quick brown fox")).toBe("the slow brown fox");
    expect(mergeText("the fox", "the cat", "the dog")).toBeNull();
  });

  it("hands back texts whose merge would hold the server, instead of merging them", () => {
    const text = (length: number, every: number, word: string, other: string) =>
      Array.from({ length }, (_, i) => (i % every ? word : other)).join(" ");
    const started = performance.now();
    expect(mergeText(text(20_000, 2, "a", "b"), text(20_000, 3, "a", "c"), text(20_000, 5, "b", "d"))).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("still merges long ordinary text", () => {
    const base = Array.from({ length: 3_000 }, (_, i) => `Absatz ${i}: Der Kläger trägt vor, die Frist sei gewahrt.`).join("\n");
    const mine = base.replace("Absatz 10:", "Absatz zehn:");
    const theirs = base.replace("Absatz 2999:", "Letzter Absatz:");
    expect(mergeText(base, mine, theirs)).toBe(mine.replace("Absatz 2999:", "Letzter Absatz:"));
  });
});
