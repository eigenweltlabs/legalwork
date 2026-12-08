import { expect, test } from "bun:test";
import { pendingRetry } from "./pending-retry.js";

/** Passes run one after another, as the server's reload queue runs them. */
function fixture(pass: (pending: Set<string>, passes: number) => Promise<void> | void, attempts = 5) {
  let queue = Promise.resolve();
  const seen: string[][] = [];
  const retry = pendingRetry({ retryMs: 5, attempts,
    enqueue: run => { queue = queue.then(run); },
    pass: async pending => { seen.push([...pending]); await pass(pending, seen.length); } });
  /** Waits until no pass has started for much longer than the pause between two passes. */
  const settled = async () => {
    for (let passes = -1; passes !== seen.length;) { passes = seen.length; await Bun.sleep(100); await queue; }
  };
  return { retry, seen, settled };
}

test("ids that are done are not tried again", async () => {
  const { retry, seen, settled } = fixture(pending => pending.clear());
  retry.add(["a", "b"]);
  await settled();
  expect(seen).toEqual([["a", "b"]]);
});

test("ids that remain are tried again after the pause, until they are done", async () => {
  const { retry, seen, settled } = fixture((pending, passes) => { pending.delete("a"); if (passes === 3) pending.delete("b"); });
  retry.add(["a", "b"]);
  await settled();
  expect(seen).toEqual([["a", "b"], ["b"], ["b"]]);
});

test("the tries end after the given number of passes, and a pass that fails counts as one", async () => {
  const { retry, seen, settled } = fixture(() => { throw new Error("The engine is unreachable"); }, 3);
  retry.add(["a"]);
  await settled();
  expect(seen).toEqual([["a"], ["a"], ["a"]]);
  // New work starts the count again.
  retry.add(["b"]);
  await settled();
  expect(seen.length).toBe(6);
});

test("adding during a running pass joins the one chain of passes", async () => {
  let release = () => {};
  const { retry, seen, settled } = fixture(async (_pending, passes) => { if (passes === 1) await new Promise<void>(resolve => { release = resolve; }); }, 4);
  retry.add(["a"]);
  await Bun.sleep(5);
  retry.add(["b"]);
  retry.add(["c"]);
  release();
  await settled();
  // One chain ends after its four passes. A chain per add would put its own passes on top.
  expect(seen).toEqual([["a"], ["a", "b", "c"], ["a", "b", "c"], ["a", "b", "c"]]);
});
