import { afterAll, beforeAll, describe, expect, test } from "bun:test";

// What an app shows of tasks and the calendar stays current: a save is shown
// at once, and a change LegalWork announces is read again only where it
// matters. The frame's parent window is played by a host that keeps tasks and
// entries in memory and counts what it is asked.

type Message = { lw: number; id: number; method: string; params: Record<string, unknown> };
type Listener = (event: { source: unknown; data: unknown }) => void;

const asked: string[] = [];
const held = {
  tasks: [] as Record<string, unknown>[],
  entries: [] as Record<string, unknown>[],
};
const listeners = new Set<Listener>();
const NOW = "2026-02-13T09:00:00.000Z";
const CALCULATION = {
  rule: "de-zpo-517", deadlineDay: "2026-03-13", cutoff: "2026-03-13T23:00:00.000Z", timeZone: "Europe/Berlin", trace: ["Start on 2026-02-14."],
  sources: ["https://www.gesetze-im-internet.de/zpo/__517.html"], skill: "de-civil-deadlines", version: "2026.10.04.1", input: {},
};

function answer({ method, params }: Message): unknown {
  asked.push(method);
  if (method === "tasks.list") {
    const statuses = Array.isArray(params.statuses) ? params.statuses : null;
    return { tasks: held.tasks.filter((task) => (!params.projectId || task.projectId === params.projectId) && (!statuses || statuses.includes(task.status))) };
  }
  if (method === "tasks.save") {
    const values = typeof params.values === "object" && params.values !== null ? params.values : {};
    const before = held.tasks.find((task) => task.id === params.id);
    const task = {
      id: params.id, title: "", description: "", status: "open", priority: 2, tags: [], dueDate: null, assigneeUserId: null, assigneeName: null, projectId: null,
      createdAt: NOW, ...before, ...values, updatedAt: NOW,
    };
    held.tasks = [...held.tasks.filter((each) => each.id !== params.id), task];
    return { task };
  }
  if (method === "calendar.list") return { entries: held.entries.filter((entry) => !params.projectId || entry.projectId === params.projectId) };
  if (method === "calendar.addDeadline") {
    // No project named and none open: the entry is one of no project, kept with the assistant's.
    const general = params.projectId === null;
    const entry = {
      id: params.id, itemId: params.id, kind: "deadline", title: params.title, start: CALCULATION.deadlineDay, end: null, allDay: true, timeZone: "Europe/Berlin",
      status: "active", projectId: general ? "assistant" : params.projectId ?? "ws_1", projectName: general ? "Assistant" : "Alpha lease", general,
      verified: false, recurring: false, origin: "calculated", revision: 1, calculation: CALCULATION,
    };
    held.entries = [...held.entries, entry];
    return { entry };
  }
  if (method === "calendar.update" || method === "calendar.confirm" || method === "calendar.remove") {
    const before = held.entries.find((entry) => entry.itemId === params.itemId && entry.projectId === params.projectId);
    if (!before) throw new Error(`The host of this test holds no entry ${String(params.itemId)}.`);
    held.entries = held.entries.filter((entry) => entry !== before);
    if (method === "calendar.remove") return null;
    const values = method === "calendar.update" && typeof params.values === "object" && params.values !== null ? params.values : { verified: true };
    const entry = { ...before, ...values, revision: Number(params.revision) + 1 };
    held.entries = [...held.entries, entry];
    return { entry };
  }
  if (method === "projects.list") return { projects: [{ id: "ws_1", name: "Alpha lease" }, { id: "ws_2", name: "Beta supply" }] };
  throw new Error(`The host of this test has no answer for ${method}.`);
}

const parent = {
  postMessage(message: Message) {
    queueMicrotask(() => {
      const data = { lw: message.lw, id: message.id, ok: true, result: answer(message) };
      for (const listener of [...listeners]) listener({ source: parent, data });
    });
  },
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const count = (method: string) => asked.filter((each) => each === method).length;
let hadWindow = false;
let previous: unknown;

beforeAll(async () => {
  hadWindow = "window" in globalThis;
  previous = Reflect.get(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true, writable: true,
    value: { parent, addEventListener: (type: string, listener: Listener) => { if (type === "message") listeners.add(listener); }, removeEventListener: (_type: string, listener: Listener) => listeners.delete(listener) },
  });
  (await import("../bridge")).connect();
  (await import("./context")).setContext({ app: { id: "deadline-tracker", name: "Deadline tracker", version: "1.0.0" }, surface: "project", project: { id: "ws_1", name: "Alpha lease" }, theme: "light", locale: "en", mode: "live" });
});

afterAll(() => {
  listeners.clear();
  if (hadWindow) Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: previous });
  else Reflect.deleteProperty(globalThis, "window");
});

describe("tasks and the calendar on screen", () => {
  test("a task the app creates shows at once in every list it belongs to, and in none it does not", async () => {
    const { store, taskFilter } = await import("./store");
    const { tasks } = await import("./tasks");
    const all = store.tasks(taskFilter({}));
    const here = store.tasks(taskFilter({ projectId: "ws_1" }));
    const elsewhere = store.tasks(taskFilter({ projectId: "ws_2" }));
    const done = store.tasks(taskFilter({ status: "done" }));
    for (const list of [all, here, elsewhere, done]) list.subscribe(() => undefined);
    await settled();
    expect(count("tasks.list")).toBe(4);

    // In a project's tab the task goes into that project unless the app says otherwise.
    const created = tasks.create({ title: "File the appeal", dueDate: "2026-03-13" });
    const task = await created;
    expect([task.projectId, task.status, task.dueDate]).toEqual(["ws_1", "open", "2026-03-13"]);
    // Before anything is read again.
    expect([all, here, elsewhere, done].map((list) => list.getSnapshot().data?.map((each) => each.title))).toEqual([["File the appeal"], ["File the appeal"], [], []]);
    await settled();
    expect(count("tasks.list")).toBe(8);

    // Done: it moves into the list of done tasks and stays in the others it still belongs to.
    await tasks.update(task.id, { status: "done" });
    expect([all, here, elsewhere, done].map((list) => list.getSnapshot().data?.map((each) => each.status))).toEqual([["done"], ["done"], [], ["done"]]);
    // The inbox is no project's list.
    const inbox = await tasks.create({ title: "Call the client", projectId: null });
    expect(inbox.projectId).toBeNull();
    expect([all, here].map((list) => list.getSnapshot().data?.length)).toEqual([2, 1]);
    await settled();
  });

  test("a change is read again where it shows: tasks for tasks, calendars for the calendar, and a due task changes both", async () => {
    const { store, taskFilter } = await import("./store");
    const { calendar } = await import("./calendar");
    const year = store.calendar({ from: "2026-01-01", to: "2026-12-31" });
    year.subscribe(() => undefined);
    await settled();
    const before = () => [count("tasks.list"), count("calendar.list")];
    const [tasksAsked, calendarAsked] = before();
    const lists = 4;

    store.changed(["calendar"]);
    await settled();
    expect(before()).toEqual([tasksAsked, calendarAsked + 1]);
    store.changed(["tasks"]);
    await settled();
    expect(before()).toEqual([tasksAsked + lists, calendarAsked + 1]);
    // Records and the project's assignment are neither.
    store.changed(["project"]);
    await settled();
    expect(before()).toEqual([tasksAsked + lists, calendarAsked + 1]);

    // A deadline the app adds is in the calendar it shows once that is read again; the same span is read once, whoever asks.
    const added = await calendar.addDeadline({ title: "Appeal", input: { rule: "de-zpo-517", triggerDate: "2026-02-13", source: "Acknowledgement of receipt" } });
    expect([added.origin, added.start, added.verified]).toEqual(["calculated", "2026-03-13", false]);
    await settled();
    expect(year.getSnapshot().data?.map((entry) => entry.title)).toEqual(["Appeal"]);
    expect(store.calendar({ from: "2026-01-01", to: "2026-12-31" })).toBe(year);
    expect(store.tasks(taskFilter({ status: ["done"] }))).toBe(store.tasks(taskFilter({ status: "done" })));
    expect(before()).toEqual([tasksAsked + lists, calendarAsked + 2]);
  });

  test("an entry the app read is changed, confirmed and removed as it was read; each time the calendars are read again", async () => {
    const { store } = await import("./store");
    const { calendar } = await import("./calendar");
    const { AppError } = await import("./errors");
    const year = store.calendar({ from: "2026-01-01", to: "2026-12-31" });
    const other = store.calendar({ from: "2026-01-01", to: "2026-12-31", projectId: "ws_2" });
    expect(other).not.toBe(year);
    other.subscribe(() => undefined);
    await settled();
    expect(other.getSnapshot().data).toEqual([]);
    const sent = () => asked.filter((method) => method.startsWith("calendar.") && method !== "calendar.list");
    const from = sent().length;
    const read = () => count("calendar.list");

    // Filed under a project the member chose, and under none.
    const chosen = await calendar.addDeadline({ title: "Reply", projectId: "ws_2", input: { rule: "de-zpo-517", triggerDate: "2026-02-13", source: "Order of the court" } });
    const general = await calendar.addDeadline({ title: "Bar exam board", projectId: null, input: { rule: "de-zpo-517", triggerDate: "2026-02-13", source: "Letter of the board" } });
    expect([chosen.projectId, chosen.general, general.general, general.revision]).toEqual(["ws_2", false, true, 1]);
    await settled();
    expect(other.getSnapshot().data?.map((entry) => entry.title)).toEqual(["Reply"]);

    let asks = read();
    const renamed = await calendar.update(chosen, { title: "Reply to the chamber", description: undefined });
    expect([renamed.title, renamed.revision]).toEqual(["Reply to the chamber", 2]);
    await settled();
    expect(read()).toBe(asks + 2);
    expect(other.getSnapshot().data?.map((entry) => entry.title)).toEqual(["Reply to the chamber"]);

    asks = read();
    const confirmed = await calendar.confirm(renamed);
    expect([confirmed.verified, confirmed.revision]).toEqual([true, 3]);
    await settled();
    expect(read()).toBe(asks + 2);

    asks = read();
    expect(await calendar.remove(confirmed)).toBeUndefined();
    await settled();
    expect(read()).toBe(asks + 2);
    expect(other.getSnapshot().data).toEqual([]);
    expect(year.getSnapshot().data?.map((entry) => entry.title)).toEqual(["Appeal", "Bar exam board"]);
    expect(sent().slice(from)).toEqual(["calendar.addDeadline", "calendar.addDeadline", "calendar.update", "calendar.confirm", "calendar.remove"]);

    // A task that is due shows in the calendar and is changed as a task: nothing is sent.
    const due = { ...general, id: "task:t1", kind: "task" as const, revision: null };
    for (const change of [() => calendar.update(due, { title: "Other" }), () => calendar.confirm(due), () => calendar.remove(due)]) {
      const refused = await change().then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(AppError);
      expect(refused instanceof AppError ? refused.code : null).toBe("invalid");
    }
    expect(sent().slice(from).length).toBe(5);
  });

  test("the member's projects are read when asked for, and again on screen when LegalWork says they changed", async () => {
    const { store } = await import("./store");
    const { projects } = await import("./projects");
    expect(await projects.list()).toEqual([{ id: "ws_1", name: "Alpha lease" }, { id: "ws_2", name: "Beta supply" }]);
    // Shown from what was just read.
    store.projects.subscribe(() => undefined);
    await settled();
    expect(store.projects.getSnapshot().data?.map((project) => project.name)).toEqual(["Alpha lease", "Beta supply"]);
    expect(count("projects.list")).toBe(1);
    store.changed(["calendar"]);
    await settled();
    expect(count("projects.list")).toBe(1);
    store.changed(["project"]);
    await settled();
    expect(count("projects.list")).toBe(2);
  });
});
