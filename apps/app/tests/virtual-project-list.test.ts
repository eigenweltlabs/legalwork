import { expect, test } from "bun:test";
import { projectRowIndexes, virtualSpacers } from "../src/react-app/domains/session/sidebar/virtual-project-list";

test("only rows near the visible part are rendered, plus open projects", () => {
  const range = { startIndex: 100, endIndex: 110, overscan: 2, count: 300 };
  expect(projectRowIndexes(range, [])).toEqual([98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112]);
  expect(projectRowIndexes(range, [3, 105, 250])).toEqual([3, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 250]);
});

test("spacers keep every row at its place in the full list", () => {
  // 300 rows of 36 px starting 200 px into the scroll container; rows 0, 50-52 and 299 rendered.
  const row = (index: number) => ({ start: 200 + index * 36, end: 200 + (index + 1) * 36 });
  const { before, after } = virtualSpacers([row(0), row(50), row(51), row(52), row(299)], 300 * 36, 200);
  expect(before).toEqual([0, 49 * 36, 0, 0, 246 * 36]);
  expect(after).toBe(0);
  expect(before.reduce((sum, gap) => sum + gap, 0) + 5 * 36 + after).toBe(300 * 36);
  expect(virtualSpacers([row(10)], 300 * 36, 200)).toEqual({ before: [360], after: 289 * 36 });
  expect(virtualSpacers([], 100, 0)).toEqual({ before: [], after: 100 });
});
