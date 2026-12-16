import { expect, test } from "bun:test";
import type { ContentSearchResponse } from "@legalwork/types/search";
import { parseQuery, projectMatches, searchLauncher, visibleProjects, type SearchUpdate } from "../src/react-app/launcher/launcher-search";

const projects = Array.from({ length: 10 }, (_, i) => ({ id: String(i), title: "Folder " + i }));
const item = (id: string) => ({ id, workspaceId: id, title: "Lease", updatedAt: Number(id), excerpt: "" });

test("category prefixes are explicit and a single initial remains searchable", () => {
  expect(parseQuery("F annual report", "projects")).toEqual({ filter: "files", query: "annual report" });
  expect(parseQuery("r ", "all")).toEqual({ filter: "recordings", query: "" });
  expect(parseQuery("t", "all")).toEqual({ filter: "all", query: "t" });
  expect(parseQuery("contract", "sessions")).toEqual({ filter: "sessions", query: "contract" });
});

test("project matching excludes internal and hidden template workspaces", () => {
  const visible = visibleProjects(["main-assistant", "private-timekeeping:1", "wiki", "folder", "folder"].map((preset, i) =>
    ({ preset, id: String(i), name: "Original", displayName: "Lease agreements" })), new Set(["3"]));
  expect(visible).toEqual([{ id: "4", title: "Lease agreements" }]);
  expect(projectMatches(visible, "agree lease").map(result => result.workspaceId)).toEqual(["4"]);
});

test("search bounds disk and session concurrency and requests tasks once per server", async () => {
  const active = { files: 0, sessions: 0, tasks: 0 };
  const peaks = { ...active }, calls = { ...active };
  const updates: SearchUpdate[] = [];
  await searchLauncher(async (id, kind, query, signal) => {
    expect(query).toBe("lease");
    expect(signal?.aborted).toBe(false);
    calls[kind]++;
    peaks[kind] = Math.max(peaks[kind], ++active[kind]);
    await Promise.resolve();
    active[kind]--;
    if (kind === "files" && id === "1") throw new Error("offline");
    return { items: [{ ...item(id), kind }] };
  }, projects, "all", "lease", new AbortController().signal, update => updates.push(update));
  expect(peaks).toEqual({ files: 2, sessions: 3, tasks: 1 });
  expect(calls).toEqual({ files: 10, sessions: 10, tasks: 1 });
  expect(updates.at(-1)).toMatchObject({ partial: true, pending: false });
  expect(updates.at(-1)?.items).toHaveLength(20);
});

test("closing or changing the query stops the queue and discards late results", async () => {
  const controller = new AbortController();
  let requests = 0, published = 0;
  const pending = searchLauncher(async (id, kind) => {
    requests++;
    await Promise.resolve();
    return { items: [{ ...item(id), kind }] };
  }, projects, "files", "lease", controller.signal, () => published++);
  controller.abort();
  await pending;
  expect(requests).toBe(2);
  expect(published).toBe(0);
});

test("local categories and short queries do no content work, long result lists keep the top matches", async () => {
  let calls = 0;
  const updates: SearchUpdate[] = [];
  async function search(): Promise<ContentSearchResponse> {
    calls++;
    return { items: Array.from({ length: 60 }, (_, i) => ({ ...item(String(i)), kind: "tasks" })) };
  }
  const signal = new AbortController().signal;
  await searchLauncher(search, projects, "all", "l", signal, () => {});
  await searchLauncher(search, projects, "projects", "lease", signal, () => {});
  await searchLauncher(search, projects, "recordings", "lease", signal, () => {});
  expect(calls).toBe(0);
  await searchLauncher(search, projects, "tasks", "lease", signal, update => updates.push(update));
  expect(calls).toBe(1);
  expect(updates.at(-1)?.items).toHaveLength(40);
  expect(updates.at(-1)?.items[0].id).toBe("59");
  expect(updates.at(-1)?.partial).toBe(true);
});
