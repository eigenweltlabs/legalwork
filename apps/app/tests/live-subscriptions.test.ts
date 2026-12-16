import { expect, test } from "bun:test";
import type { LiveSubscriptionRequest } from "@legalwork/types/sync-events";
import { createLiveSubscriptions } from "../src/react-app/kernel/live-subscriptions";
import { useSyncEventsLive } from "../src/react-app/kernel/sync-events";

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test("watches are sent in batches, sent again after the stream reconnects, and removed with their screen", async () => {
  useSyncEventsLive.setState({ live: true, metadata: true, baseUrl: "http://local", connection: "c1" });
  const requests: LiveSubscriptionRequest[] = [];
  const registry = createLiveSubscriptions(() => async request => {
    requests.push(request);
    return { watching: Object.fromEntries((request.add ?? []).map(item => [item.id, true])) };
  }, run => { setTimeout(run, 0); });
  const states = new Map<string, boolean>();
  const stopFiles = registry.add({ id: "files", kind: "files", workspaceId: "w" }, watching => states.set("files", watching));
  registry.add({ id: "wiki", kind: "wiki", wikiId: "k" }, watching => states.set("wiki", watching));
  await settle();
  expect(requests).toEqual([{ connection: "c1", add: [{ id: "files", kind: "files", workspaceId: "w" }, { id: "wiki", kind: "wiki", wikiId: "k" }] }]);
  expect(states.get("files")).toBe(true);

  // The stream dropped and came back with a new id: the server forgot the watches, so all are sent again.
  useSyncEventsLive.setState({ live: false, connection: null });
  expect(states.get("files")).toBe(false);
  useSyncEventsLive.setState({ live: true, connection: "c2" });
  await settle();
  expect(requests.at(-1)).toEqual({ connection: "c2", add: [{ id: "files", kind: "files", workspaceId: "w" }, { id: "wiki", kind: "wiki", wikiId: "k" }] });

  stopFiles();
  await settle();
  expect(requests.at(-1)).toEqual({ connection: "c2", add: [], remove: ["files"] });
  expect(registry.size).toBe(1);
  useSyncEventsLive.setState({ live: false, metadata: false, baseUrl: null, connection: null });
});
