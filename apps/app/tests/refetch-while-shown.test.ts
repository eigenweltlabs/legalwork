import { expect, test } from "bun:test";
import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { refetchWhileShown } from "../src/react-app/kernel/sync-events";

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test("a change announced while the window is hidden is read once when it is shown again, not at once", async () => {
  let state = "visible";
  const original = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: { get visibilityState() { return state; } } });
  const client = new QueryClient();
  client.mount();
  let reads = 0;
  const observer = new QueryObserver(client, { queryKey: ["workspace-files", "w", ""], queryFn: async () => ++reads, staleTime: 15_000, refetchOnWindowFocus: "always" });
  const stop = observer.subscribe(() => undefined);
  try {
    await settle(); expect(reads).toBe(1);
    // Shown: an announced change is read at once.
    await client.invalidateQueries({ queryKey: ["workspace-files", "w", ""], refetchType: refetchWhileShown() });
    expect(reads).toBe(2);
    // Hidden: two changes, no read.
    state = "hidden"; focusManager.setFocused(false);
    await client.invalidateQueries({ queryKey: ["workspace-files", "w", ""], refetchType: refetchWhileShown() });
    await client.invalidateQueries({ queryKey: ["workspace-files", "w", ""], refetchType: refetchWhileShown() });
    await settle(); expect(reads).toBe(2);
    // Shown again: one catch-up read.
    state = "visible"; focusManager.setFocused(true);
    await settle(); expect(reads).toBe(3);
  } finally {
    stop(); client.unmount(); client.clear(); focusManager.setFocused(undefined);
    Object.defineProperty(globalThis, "document", { configurable: true, value: original });
  }
});
