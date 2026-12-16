import { expect, test } from "bun:test";
import { loadFirstThenFew } from "../src/react-app/shell/load-first-then-few";

test("the first project loads at once; the others load a few at a time in order", async () => {
  let running = 0, peak = 0;
  const started: number[] = [];
  await loadFirstThenFew(Array.from({ length: 20 }, (_, index) => index), 4, async item => {
    started.push(item); running += 1; peak = Math.max(peak, running);
    await new Promise(resolve => setTimeout(resolve, 2));
    running -= 1;
  });
  expect(started[0]).toBe(0);
  expect([...started].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => index));
  expect(started.slice(1)).toEqual(Array.from({ length: 19 }, (_, index) => index + 1));
  expect(peak).toBe(5);
});
