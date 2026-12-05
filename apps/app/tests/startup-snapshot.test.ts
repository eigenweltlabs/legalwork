import { expect, test } from "bun:test";
import { buildStartupSnapshot, parseStartupSnapshot, setStartupIntent, takeStartupIntent } from "../src/react-app/shell/startup-snapshot";

const session = (id: string, updated: number, extra: { parentID?: string; title?: string } = {}) => ({ id, title: extra.title ?? `Chat ${id}`, parentID: extra.parentID ?? null, time: { updated } });

test("the snapshot keeps names, the open project and the newest and pinned chats, and nothing else", () => {
  const sessions = Array.from({ length: 12 }, (_, index) => session(`s${index}`, index));
  const snapshot = buildStartupSnapshot({
    workspaces: [{ id: "ws_a", name: "PERF Alpha", wiki: false }, { id: "ws_w", name: "Research", wiki: true }],
    sessionsByWorkspaceId: { ws_a: [...sessions, session("child", 99, { parentID: "s1" })] },
    selectedWorkspaceId: "ws_a",
    pinnedIds: new Set(["s0"]),
  }, 1000);
  expect(snapshot.selectedProjectId).toBe("ws_a");
  expect(snapshot.projects.map(project => project.name)).toEqual(["PERF Alpha", "Research"]);
  const chats = snapshot.projects[0]!.chats.map(chat => chat.id);
  expect(chats).toEqual(["s11", "s10", "s9", "s8", "s7", "s6", "s5", "s4", "s0"]);
  expect(snapshot.projects[1]!.chats).toEqual([]);
  expect(Object.keys(snapshot.projects[0]!.chats[0]!).sort()).toEqual(["id", "title", "updated"]);
  expect(parseStartupSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
});

test("a missing, damaged or foreign snapshot is ignored as a whole", () => {
  const good = buildStartupSnapshot({ workspaces: [{ id: "ws_a", name: "A", wiki: false }], sessionsByWorkspaceId: {}, selectedWorkspaceId: null, pinnedIds: new Set() });
  expect(parseStartupSnapshot(null)).toBeNull();
  expect(parseStartupSnapshot("{not json")).toBeNull();
  expect(parseStartupSnapshot(JSON.stringify({ ...good, version: 2 }))).toBeNull();
  expect(parseStartupSnapshot(JSON.stringify({ ...good, projects: [{ id: "ws_a", name: 3, wiki: false, chats: [] }] }))).toBeNull();
  expect(parseStartupSnapshot(JSON.stringify({ ...good, projects: [{ id: "ws_a", name: "A", wiki: false, chats: [{ id: "x" }] }] }))).toBeNull();
  expect(parseStartupSnapshot(JSON.stringify({ ...good, projects: [] }))).toBeNull();
  expect(parseStartupSnapshot(JSON.stringify(good))).toEqual(good);
});

test("a click in the start screen is taken once", () => {
  setStartupIntent({ workspaceId: "ws_a", sessionId: null });
  expect(takeStartupIntent()).toEqual({ workspaceId: "ws_a", sessionId: null });
  expect(takeStartupIntent()).toBeNull();
});
