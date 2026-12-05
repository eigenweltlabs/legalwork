import { expect, test } from "bun:test";
import type { LegalworkServerClient } from "../src/app/lib/legalwork-server";
import type { ApprovalWorkspace } from "../src/react-app/shell/host-approval-feed";
import { createHostApprovalFeed } from "../src/react-app/shell/use-host-approval-sync";

const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const client = (name: string) => ({ name } as unknown as LegalworkServerClient);

test("the shell and every open chat share one approvals read per client", async () => {
  const reads: Array<{ client: LegalworkServerClient; workspaces: string[] }> = [];
  const feed = createHostApprovalFeed(async (source, workspaces: readonly ApprovalWorkspace[]) => {
    if (source) reads.push({ client: source, workspaces: workspaces.map(workspace => workspace.id) });
  }, 20);
  const local = client("local"), remote = client("remote");
  const release = [
    feed.add({ client: local, workspaces: [{ id: "a" }, { id: "b" }] }),
    ...["a", "a", "c"].map(id => feed.add({ client: local, workspaces: [{ id }] })),
    feed.add({ client: remote, workspaces: [{ id: "r" }] }),
  ];
  await settle();
  reads.length = 0;
  await new Promise(resolve => setTimeout(resolve, 50));
  // Each periodic tick reads once per client, never once per mounted chat.
  const local1 = reads.filter(read => read.client === local), remote1 = reads.filter(read => read.client === remote);
  expect(local1.length).toBeGreaterThanOrEqual(1);
  expect(local1.length).toBe(remote1.length);
  for (const read of local1) expect(read.workspaces.sort()).toEqual(["a", "b", "c"]);
  release.forEach(stop => stop());
  expect(feed.size).toBe(0);
  reads.length = 0;
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(reads).toEqual([]);
});

test("a chat that mounts while a read runs gets its own read at once and the stale result is not applied", async () => {
  let resolveFirst = () => {};
  const applied: boolean[] = [];
  const calls: string[][] = [];
  const feed = createHostApprovalFeed(async (_client, workspaces, current) => {
    calls.push(workspaces.map(workspace => workspace.id));
    if (calls.length === 1) await new Promise<void>(resolve => { resolveFirst = resolve; });
    applied.push(current());
  }, 10_000);
  const shell = feed.add({ client: client("local"), workspaces: [{ id: "a" }] });
  const chat = feed.add({ client: client("local-2"), workspaces: [{ id: "b" }] });
  resolveFirst();
  await settle();
  expect(calls[0]).toEqual(["a"]);
  expect(applied[0]).toBe(false);
  expect(calls.length).toBeGreaterThanOrEqual(3);
  expect(applied.slice(1).every(Boolean)).toBe(true);
  shell(); chat();
});

test("while sync events are live, approvals are read on announcements and reconciled only while a decision is pending", async () => {
  let pending = 0;
  const reads: number[] = [];
  const feed = createHostApprovalFeed(async () => { reads.push(Date.now()); return pending; }, 10, () => true);
  const stop = feed.add({ client: client("local"), workspaces: [{ id: "a" }] });
  await new Promise(resolve => setTimeout(resolve, 60));
  // Nothing pending: one read when the consumer joined, none on a timer.
  expect(reads.length).toBe(1);
  pending = 1;
  // Another chat mounts (as an approvals announcement would): it reads at once.
  const chat = feed.add({ client: client("local"), workspaces: [{ id: "b" }] });
  await new Promise(resolve => setTimeout(resolve, 60));
  // A pending decision is reconciled every interval until it is gone.
  expect(reads.length).toBeGreaterThan(3);
  pending = 0;
  await new Promise(resolve => setTimeout(resolve, 30));
  const settled = reads.length;
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(reads.length).toBe(settled);
  stop(); chat();
});
