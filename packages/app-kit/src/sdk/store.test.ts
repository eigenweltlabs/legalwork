import { describe, expect, test } from "bun:test";
import { AppError } from "./errors";
import { Resource } from "./store";

/** A read the test answers by hand, to see what the resource does in between. */
function reads<T>() {
  const calls: { resolve: (value: T) => void; reject: (reason: unknown) => void }[] = [];
  const read = () => new Promise<T>((resolve, reject) => calls.push({ resolve, reject }));
  return { calls, read };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Resource", () => {
  test("the first subscriber starts one read; everyone shares it", async () => {
    const { calls, read } = reads<string[]>();
    const resource = new Resource(read);
    let notified = 0;
    resource.subscribe(() => notified++);
    resource.subscribe(() => notified++);
    const shared = resource.load();
    expect(calls.length).toBe(1);
    calls[0]?.resolve(["a"]);
    expect(await shared).toEqual(["a"]);
    expect(resource.getSnapshot()).toEqual({ data: ["a"], error: null });
    expect(notified).toBe(2);
  });

  test("a change during a read is read once more after it; what is shown stays until then", async () => {
    const { calls, read } = reads<string[]>();
    const resource = new Resource(read);
    resource.subscribe(() => undefined);
    calls[0]?.resolve(["old"]);
    await tick();
    resource.invalidate();
    expect(calls.length).toBe(2);
    resource.invalidate();
    resource.invalidate();
    expect(resource.getSnapshot().data).toEqual(["old"]);
    calls[1]?.resolve(["stale"]);
    await tick();
    expect(calls.length).toBe(3);
    calls[2]?.resolve(["new"]);
    await tick();
    expect(resource.getSnapshot().data).toEqual(["new"]);
    expect(calls.length).toBe(3);
  });

  test("nobody looking: a change is read when someone next does", async () => {
    const { calls, read } = reads<number>();
    const resource = new Resource(read);
    resource.invalidate();
    expect(calls.length).toBe(0);
    const stop = resource.subscribe(() => undefined);
    expect(calls.length).toBe(1);
    calls[0]?.resolve(1);
    await tick();
    stop();
    resource.invalidate();
    expect(calls.length).toBe(1);
  });

  test("a failed read keeps what was shown, says why, and the next look tries again", async () => {
    const { calls, read } = reads<string>();
    const resource = new Resource(read);
    resource.subscribe(() => undefined);
    calls[0]?.resolve("first");
    await tick();
    resource.invalidate();
    calls[1]?.reject(new AppError("unavailable", "offline"));
    await tick();
    expect(resource.getSnapshot().data).toBe("first");
    expect(resource.getSnapshot().error?.code).toBe("unavailable");
    resource.subscribe(() => undefined);
    expect(calls.length).toBe(3);
    calls[2]?.reject(new Error("boom"));
    await tick();
    expect(resource.getSnapshot().error).toBeInstanceOf(AppError);
    expect(resource.getSnapshot().error?.code).toBe("unknown");
  });

  test("an unchanged read keeps its object, so nothing renders again", async () => {
    const { calls, read } = reads<string[]>();
    const resource = new Resource(read, (fresh, previous) => (previous && previous.join() === fresh.join() ? previous : fresh));
    let notified = 0;
    resource.subscribe(() => notified++);
    calls[0]?.resolve(["a"]);
    await tick();
    const first = resource.getSnapshot();
    resource.invalidate();
    calls[1]?.resolve(["a"]);
    await tick();
    expect(resource.getSnapshot()).toBe(first);
    expect(notified).toBe(1);
  });

  test("change() shows a known result at once", async () => {
    const { calls, read } = reads<string[]>();
    const resource = new Resource(read);
    resource.change((list) => [...list, "never"]);
    expect(resource.getSnapshot().data).toBeUndefined();
    resource.subscribe(() => undefined);
    calls[0]?.resolve(["a"]);
    await tick();
    resource.change((list) => [...list, "b"]);
    expect(resource.getSnapshot().data).toEqual(["a", "b"]);
  });
});
