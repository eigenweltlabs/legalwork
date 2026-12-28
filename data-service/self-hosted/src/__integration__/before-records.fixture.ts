// Run by data-service.test.ts ("keeps LegalWork before records working beside this one …"), with bun from
// apps/server: computers with a released LegalWork from before records (its own checkout, `released`) and with
// this one, each its real server in its own process (before-records.desk.fixture.ts), against the firm.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer, request as forward, type Server } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()), released: z.string() })
  .parse(JSON.parse(input));
const here = dirname(fileURLToPath(import.meta.url)), current = resolve(here, "../../../..");
const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-before-records-")));
const ALL = { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true };
type Desk = { label: string; user: string; records: boolean; home: string; port: number; control: number; process: ChildProcess; line: Line };
/** A computer's way to the firm; `up` false: it is offline. */
type Line = { url: string; up: boolean };
const desks = new Set<Desk>();
/** Of every computer, a stopped one's too: one left open keeps this process from ending. */
const lines = new Set<Server>();
// The computers' own timers sync too: the firm's request limits, per member and minute, are not what is tested.
const limits = setInterval(() => void fetch(`${settings.url}/__fixture/limits`, { method: "POST" }).catch(() => undefined), 500);

async function connect(): Promise<Line> {
  const server = createServer((req, res) => {
    if (!line.up) return void req.socket.destroy();
    const next = forward(`${settings.url}${req.url}`, { method: req.method, headers: req.headers }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    next.on("error", () => res.destroy());
    res.on("close", () => next.destroy());
    req.pipe(next);
  });
  const line: Line = { url: "", up: true };
  lines.add(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  line.url = `http://127.0.0.1:${address.port}`;
  return line;
}
/** A member's computer: LegalWork from before records, or this one (`records`), over the files in its home. */
async function start(user: string, label: string, records: boolean, before?: Desk): Promise<Desk> {
  const source = records ? current : settings.released, home = before?.home ?? join(root, label), line = before?.line ?? await connect();
  const child = spawn(process.execPath, [join(here, "before-records.desk.fixture.ts")], {
    cwd: join(source, "apps/server"), stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, LEGALWORK_TEST_DESK: JSON.stringify({ source, records, home, url: line.url, orgId: settings.orgId, user, label,
      role: user === settings.admin ? "org:admin" : "org:member", token: settings.tokens[user] }) },
  });
  const ports = await new Promise<{ port: number; control: number }>((done, failed) => {
    child.once("exit", code => failed(new Error(`${label} ended with ${code}`)));
    createInterface({ input: child.stdout }).on("line", text => {
      if (text.startsWith("desk {")) done(z.object({ port: z.number(), control: z.number() }).parse(JSON.parse(text.slice(5))));
      else if (process.env.LEGALWORK_TEST_DESK_LOG) console.log(`[${label}] ${text}`);
    });
  });
  const desk = { label, user, records, home, ...ports, process: child, line };
  desks.add(desk);
  return desk;
}
async function stop(desk: Desk) {
  desks.delete(desk);
  const ended = new Promise(done => desk.process.once("exit", done));
  desk.process.stdin?.end();
  await Promise.race([ended, new Promise(done => setTimeout(done, 10_000))]);
  desk.process.kill("SIGKILL");
}

/** A request of LegalWork's window to its server. */
async function request(desk: Desk, method: string, path: string, body?: unknown) {
  const form = body instanceof FormData;
  return fetch(`http://127.0.0.1:${desk.port}${path}`, { method, headers: { authorization: "Bearer desk", "x-legalwork-host-token": "desk-host", ...(form || body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
}
async function app<T>(shape: z.ZodType<T>, desk: Desk, method: string, path: string, body?: unknown): Promise<T> {
  const response = await request(desk, method, path, body), text = await response.text();
  assert.ok(response.ok, `${desk.label}: ${method} ${path}: ${response.status} ${text}`);
  const parsed = shape.safeParse(text ? JSON.parse(text) : null);
  if (!parsed.success) throw new Error(`${desk.label}: ${method} ${path}: ${parsed.error.message} ${text}`);
  return parsed.data;
}
const anything = z.unknown();
async function control(desk: Desk, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${desk.control}${path}`, { method: "POST", body: JSON.stringify(body ?? {}) });
  assert.ok(response.ok, `${desk.label}: ${path}: ${await response.clone().text()}`);
  return response.json();
}
async function sync(...all: Desk[]) {
  for (const desk of all) assert.deepEqual(await control(desk, "/round"), { projects: null, tasks: null }, desk.label);
}

/** The firm's routes as a member calls them. */
async function firm<T>(shape: z.ZodType<T>, user: string, method: string, path: string, body?: unknown): Promise<T> {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return shape.parse(text ? JSON.parse(text) : null);
}

const Workspace = z.object({ id: z.string(), name: z.string(), path: z.string(), contentPath: z.string().nullish() });
async function project(desk: Desk, name: string) {
  const { items } = await app(z.object({ items: z.array(Workspace) }), desk, "GET", "/workspaces");
  const found = items.filter(item => item.name === name);
  assert.equal(found.length, 1, `${desk.label} has ${found.length} projects ${name} of ${items.map(item => item.name).join(", ")}`);
  return found[0];
}
const Task = z.object({
  id: z.string(), title: z.string(), description: z.string().nullish(), status: z.string(), priority: z.number(), dueDate: z.string().nullish(), projectId: z.string().nullish(),
  tags: z.array(z.string()), assigneeUserId: z.string().nullish(), attachments: z.array(z.object({ id: z.string(), filename: z.string() })),
});
const TaskAnswer = z.object({ task: Task });
const Item = z.object({ id: z.string(), title: z.string(), start: z.string(), kind: z.string(), status: z.string(), description: z.string().nullish(), revision: z.number(), deletedAt: z.unknown() });
const ItemAnswer = z.object({ item: Item });
const Record = z.object({ id: z.string(), objectId: z.string(), values: z.record(z.string(), z.unknown()), revision: z.number() });
const Directory = z.object({ directoryId: z.string(), permissions: z.object({ userId: z.string() }), model: z.object({ templateVersion: z.number(), objects: z.array(z.object({ id: z.string() })) }),
  sync: z.object({ error: z.string().nullish(), pending: z.number().optional() }).loose() });
const directory = (desk: Desk) => app(Directory, desk, "GET", "/back-office?schema=1");

/** A file saved a minute ago: past the time a file needs to settle. */
async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}
/** A project's notes: in its own folder, or with the documents on the older layout. */
const notesFolder = (workspace: z.infer<typeof Workspace>, older: boolean) => join(older ? workspace.contentPath ?? workspace.path : workspace.path, "Notes");
const reviewsFolder = (workspace: z.infer<typeof Workspace>) => join(workspace.path, ".opencode", "legalwork", "reviews");
async function texts(folder: string) {
  const names = (await readdir(folder).catch(() => [])).filter(name => !name.startsWith(".") && /\.(md|json)$/.test(name)).sort();
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(folder, name), "utf8")] as const)));
}
const short = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).map(([name, text]) => [name, text.length > 200 ? `${text.slice(0, 30)}… (${text.length})` : text]));
const review = (id: string, name: string, values: object = {}) => ({ id, name, sessionId: null, revision: 1, createdAt: 1, updatedAt: 1, settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } },
  columns: [{ key: "parties", label: "Parties", question: "Who are the parties?", kind: "text", options: [], hint: "" }], documents: [], cells: [], status: "draft", runId: null, error: null, ...values });

/** What a computer shows of a project: its tasks with notes, files and links, its calendar, notes and reviews. */
async function view(desk: Desk, name: string, older: boolean) {
  const workspace = await project(desk, name), at = `/workspace/${workspace.id}`, { directoryId, permissions } = await directory(desk);
  const links = async (kind: string, sourceId: string, projectKey: string) => (await app(z.object({ ids: z.array(z.string()) }), desk, "GET",
    `/back-office/native-links?${new URLSearchParams({ kind, sourceId, projectKey, directoryId, userId: permissions.userId })}`)).ids.sort();
  const listed = await app(z.object({ tasks: z.array(Task) }), desk, "GET", `${at}/tasks?projectId=${workspace.id}`);
  const tasks = await Promise.all(listed.tasks.map(async ({ projectId, ...task }) => {
    assert.equal(projectId, workspace.id);
    const detail = await app(z.object({ notes: z.array(z.object({ body: z.string() })), conflicts: z.array(z.unknown()) }), desk, "GET", `${at}/tasks/${task.id}`);
    // This version keeps a due day as its midnight, and shows it as the day.
    return { ...task, dueDate: desk.records ? task.dueDate?.replace(/T00:00:00$/, "") ?? null : task.dueDate, attachments: task.attachments.map(file => file.filename), notes: detail.notes.map(note => note.body), conflicts: detail.conflicts.length, links: await links("task", task.id, "") };
  }));
  const calendar = await app(z.object({ items: z.array(Item), conflicts: z.array(z.unknown()) }), desk, "GET", `${at}/calendar`);
  const entries = await Promise.all(calendar.items.map(async ({ revision: _, deletedAt: __, ...item }) => ({ ...item, links: item.kind === "deadline" ? await links("deadline", item.id, workspace.id) : [] })));
  const reviews = Object.entries(await texts(reviewsFolder(workspace))).map(([file, text]) => [file, z.object({ name: z.string(), status: z.string(), columns: z.array(z.object({ label: z.string() })) }).parse(JSON.parse(text))] as const);
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  return { tasks: tasks.sort(byId), calendar: entries.sort(byId), conflicts: calendar.conflicts.length, notes: short(await texts(notesFolder(workspace, older))), reviews: Object.fromEntries(reviews) };
}
/**
 * Rounds of these computers until `check` holds: a file still being written or a link whose task is not here yet
 * takes another, and a project from before records has its record's id within half a minute (task-store.ts).
 */
async function until<T>(check: () => Promise<T>, ...all: Desk[]): Promise<T> {
  const since = Date.now();
  for (let attempt = 1; ; attempt++) {
    await sync(...all);
    try {
      return await check();
    } catch (error) {
      if (Date.now() - since > 45_000) throw error;
      if (attempt === 2) console.log(`two rounds were not enough: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
      await new Promise(done => setTimeout(done, 1000));
    }
  }
}
/** Every computer shows the same of a project; the first one's view. */
async function same(name: string, older: boolean, ...all: Desk[]) {
  const [first, ...others] = await Promise.all(all.map(desk => view(desk, name, older)));
  for (const [index, other] of others.entries()) assert.deepEqual(other, first, `${all[index + 1].label} (${name}) differs from ${all[0].label}`);
  return first;
}
/** The error a computer shows for its records, and what waits. */
async function healthy(...all: Desk[]) {
  for (const desk of all) {
    const { sync: state } = await directory(desk);
    assert.equal(state.error ?? null, null, `${desk.label}: ${state.error}`);
    const overview = JSON.stringify(await app(anything, desk, "GET", "/project-sync"));
    assert.ok(!/"lastError":"/.test(overview), `${desk.label}: ${overview}`);
  }
}

/** A project's details as its page shows them: each field's value, a reference's as its records' ids. */
const Details = z.object({ revision: z.number(), detailsMoved: z.boolean().optional(), fields: z.array(z.looseObject({ id: z.string(), value: z.unknown() })) });
const details = async (desk: Desk, name: string) => app(Details, desk, "GET", `/workspace/${(await project(desk, name)).id}/project`);
async function shownDetails(desk: Desk, name: string) {
  const reference = z.object({ recordIds: z.array(z.string()) });
  return Object.fromEntries((await details(desk, name)).fields.map(({ id, value }) => [id, reference.safeParse(value).data?.recordIds ?? value]));
}
/** Saves a project's details as its page does: `change` replaces or adds fields, or is all of them (`whole`). */
async function saveDetails(desk: Desk, name: string, change: Record<string, unknown>[], whole = false) {
  const { revision, ...now } = await details(desk, name), fields = whole ? [] : now.fields, changed = new Map(change.map(field => [field.id, field]));
  await app(anything, desk, "PATCH", `/workspace/${(await project(desk, name)).id}/project`,
    { revision, fields: [...fields.map(field => changed.get(field.id) ?? field), ...change.filter(field => !fields.some(each => each.id === field.id))] });
}
/** A type's records as Back Office lists them, in either version. */
const recordsOf = async (desk: Desk, objectId: string) => (await app(z.object({ records: z.array(Record) }), desk, ...(desk.records ? ["POST", "/back-office/query", { objectId }] as const : ["GET", `/back-office/records/${objectId}`] as const))).records;
/** The firm's members (whoever has a task) are in People once, not again for each computer that updated; and nothing waits. */
async function peopleOnce(...all: Desk[]) {
  for (const desk of all) {
    const names = (await recordsOf(desk, "people")).map(person => person.values.name);
    assert.ok(names.length, desk.label);
    assert.deepEqual(names, [...new Set(names)], `people on ${desk.label}'s computer`);
    assert.equal((await directory(desk)).sync.pending ?? 0, 0, desk.label);
  }
}

const OLDER = "Akte Müller", NEWER = "Akte Meier";
/** Kept beside a note that both sides changed, or that both had when its sharing began again. */
const isCopy = (name: string) => / \(.+, \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\)( \d+)?\.md$/.test(name);
/** After a project's parts were not shared for a while: everyone shows the owner's again, nothing is missing or there twice. */
async function shownAgain(name: string, older: boolean, before: Awaited<ReturnType<typeof view>>, task: { id: string; title: string }, owner: Desk, ...others: Desk[]) {
  await until(async () => {
    const again = await same(name, older, owner, ...others);
    assert.deepEqual([again.tasks.map(each => each.id), again.calendar.map(each => each.id), again.conflicts, Object.keys(again.notes).filter(note => !isCopy(note)), Object.keys(again.reviews)],
      [before.tasks.map(each => each.id), before.calendar.map(each => each.id), 0, Object.keys(before.notes), Object.keys(before.reviews)]);
    // Known gap: until the owner's computer files its tasks again, the firm shows it theirs from before; a task round
    // of the released version just then takes that title over the one given while the project was not shared.
    const title = again.tasks.find(each => each.id === task.id)?.title, earlier = before.tasks.find(each => each.id === task.id)?.title;
    assert.ok(title === task.title || title === earlier, `the task's title: ${title}`);
    if (title === earlier) console.log(`before records: ${task.title}: the title from before came back`);
    assert.ok(Object.values(again.notes).includes(`# Telefonat\n${task.title}`), `the owner's note is lost: ${JSON.stringify(again.notes)}`);
  }, owner, ...others);
  // Of a note changed meanwhile both texts stay, one as a copy (the released version alone does so too): put away.
  const folder = notesFolder(await project(owner, name), older), copies = Object.keys(await texts(folder)).filter(isCopy);
  console.log(`before records: ${task.title}: ${copies.length} copies of notes`);
  for (const copy of copies) await rm(join(folder, copy));
  await app(anything, owner, "PATCH", `/workspace/${(await project(owner, name)).id}/tasks/${task.id}`, { title: before.tasks.find(each => each.id === task.id)?.title });
  await until(async () => {
    const after = await same(name, older, owner, ...others);
    assert.deepEqual([after.tasks, after.calendar, Object.keys(after.notes)], [before.tasks, before.calendar, Object.keys(before.notes)]);
  }, owner, ...others);
}
/** What the owner changes while the others must not see it; everything of the project's name another computer shows, as text. */
async function changedAlone(name: string, older: boolean, title: string, taskId: string, owner: Desk, ...others: Desk[]) {
  const workspace = await project(owner, name);
  await app(anything, owner, "PATCH", `/workspace/${workspace.id}/tasks/${taskId}`, { title });
  await write(join(notesFolder(workspace, older), "Telefonat.md"), `# Telefonat\n${title}`);
  await sync(owner, owner, ...others, owner, ...others);
  for (const desk of others) {
    const { items } = await app(z.object({ items: z.array(Workspace) }), desk, "GET", "/workspaces");
    for (const { id, ...paths } of items) {
      const shown = JSON.stringify([await (await request(desk, "GET", `/workspace/${id}/tasks?projectId=${id}`)).text(), await (await request(desk, "GET", `/workspace/${id}/calendar`)).text(), await texts(notesFolder({ id, ...paths }, older))]);
      assert.ok(!shown.includes(title), `${desk.label} shows what is not shared: ${title}`);
    }
  }
}
async function offAndOn(name: string, older: boolean, owner: Desk, ...others: Desk[]) {
  const shared = await same(name, older, owner, ...others), at = `/workspace/${(await project(owner, name)).id}`, [task] = shared.tasks;
  await app(anything, owner, "PUT", `${at}/project/sync`, { access: "org", memberIds: [], scope: { ...ALL, notes: false, tasks: false, reviews: false, calendar: false } });
  await sync(owner, ...others);
  await changedAlone(name, older, `Nicht geteilt ${name}`, task.id, owner, ...others);
  await app(anything, owner, "PUT", `${at}/project/sync`, { access: "org", memberIds: [], scope: ALL });
  await shownAgain(name, older, shared, { id: task.id, title: `Nicht geteilt ${name}` }, owner, ...others);
}
async function stopAndShare(name: string, older: boolean, owner: Desk, ...others: Desk[]) {
  const shared = await same(name, older, owner, ...others), at = `/workspace/${(await project(owner, name)).id}`, [task] = shared.tasks;
  await app(anything, owner, "DELETE", `${at}/project/sync`);
  await sync(owner, owner, ...others);
  await changedAlone(name, older, `Nach dem Ende ${name}`, task.id, owner, ...others);
  await app(anything, owner, "PUT", `${at}/project/sync`, { access: "org", memberIds: [], scope: ALL });
  await shownAgain(name, older, shared, { id: task.id, title: `Nach dem Ende ${name}` }, owner, ...others);
}
async function main() {
  const { admin, member, third } = settings;
  // A firm no computer with records was at yet.
  assert.ok((await fetch(`${settings.url}/__fixture/empty`, { method: "POST" })).ok);
  const max = await start(member, "Max", false), ada = await start(admin, "Ada", false);
  let tim = await start(third, "Tim", false);
  console.log("before records 0: three computers with the released LegalWork");

  // 1. A firm with the released version alone: two projects of Max's, one of each layout, shared with the firm.
  await control(max, "/older", { name: OLDER });
  await app(anything, max, "POST", "/workspaces/local", { name: NEWER, folderMode: "default" });
  for (const name of [OLDER, NEWER]) await app(anything, max, "PUT", `/workspace/${(await project(max, name)).id}/project/sync`, { access: "org", memberIds: [], scope: ALL });
  const { record: matter } = await app(z.object({ record: Record }), max, "POST", "/back-office/records", { objectId: "matters", revision: 0, values: { name: "Müller ./. Meier" } });
  await sync(max, max);
  // Their details, of the Legal Matter template and of the Contracts one.
  const [opponent, court] = await Promise.all(["Schmidt AG", "LG Berlin"].map(async name => (await app(z.object({ record: Record }), max, "POST", "/back-office/records", { objectId: "companies", revision: 0, values: { name } })).record));
  const text = (id: string, label: string, value: string) => ({ id, label, labelSource: "suggested", type: "text", value });
  const { directoryId } = await directory(max);
  const refs = (id: string, label: string, objectId: string, recordIds: string[]) => ({ id, label, labelSource: "suggested", type: "backoffice", objectId, multiple: true, value: recordIds.length ? { directoryId, recordIds } : null });
  await saveDetails(max, OLDER, [refs("matter", "Matters", "matters", [matter.id]), refs("client", "Clients", "clients", []), text("matter_number", "Matter reference", "2026/017"), text("subject", "Subject", "Kündigung"),
    refs("opposing_party", "Opposing party", "companies", [opponent.id]), refs("court", "Court / authority", "companies", [court.id]), text("eigene_notiz", "Eigene Notiz", "Original anfordern")], true);
  await saveDetails(max, NEWER, [refs("counterparty", "Counterparty", "companies", [opponent.id]), text("contract_type", "Contract type", "Liefervertrag"), text("reference", "Reference", "V-9"),
    { id: "status", label: "Status", labelSource: "suggested", type: "select", options: ["Open", "In progress", "Waiting", "Closed"], value: "Open" }], true);
  // And two of Tim's, who updates first, of two further templates.
  const TIMS = [["Gutachten Huber", "projectDetails_research", { research_question: "Ist § 5 unwirksam?", jurisdiction: "Deutschland" }], ["Kanzleiumzug", "projectDetails_internal", { objective: "Neues Büro bis März", priority: "Sehr hoch" }]] as const;
  for (const [name, , values] of TIMS) {
    await app(anything, tim, "POST", "/workspaces/local", { name, folderMode: "default" });
    await saveDetails(tim, name, Object.entries(values).map(([id, value]) => text(id, id, value)), true);
    await app(anything, tim, "PUT", `/workspace/${(await project(tim, name)).id}/project/sync`, { access: "org", memberIds: [], scope: ALL });
  }
  const DETAILS: Record<string, Record<string, unknown>> = {
    [OLDER]: { matter: [matter.id], client: null, matter_number: "2026/017", subject: "Kündigung", opposing_party: [opponent.id], court: [court.id], eigene_notiz: "Original anfordern" },
    [NEWER]: { counterparty: [opponent.id], contract_type: "Liefervertrag", reference: "V-9", status: "Open" },
  };
  const sameDetails = async (...all: Desk[]) => { for (const name of [OLDER, NEWER]) for (const desk of all) assert.deepEqual(await shownDetails(desk, name), DETAILS[name], `details of ${name} on ${desk.label}'s computer`); };
  const linked = async (desk: Desk) => { const { directoryId, permissions } = await directory(desk); return { directoryId, userId: permissions.userId, add: [matter.id], remove: [] }; };
  for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) {
    const workspace = await project(max, name), at = `/workspace/${workspace.id}`;
    const { task } = await app(TaskAnswer, max, "POST", `${at}/tasks`, { title: `Klage ${name}`, description: "Entwurf bis Freitag", projectId: workspace.id, dueDate: "2027-01-15", priority: 2, tags: ["Gericht"], backOfficeLinks: await linked(max) });
    await app(anything, max, "PATCH", `${at}/tasks/${task.id}`, { note: "Vollmacht liegt vor.", assigneeUserId: admin });
    const files = new FormData();
    files.append("files[]", new File(["Entwurf"], "Entwurf.txt", { type: "text/plain" }));
    await app(anything, max, "POST", `${at}/tasks/${task.id}/attachments`, files);
    await app(anything, max, "POST", `${at}/tasks`, { title: `Akte anlegen ${name}`, projectId: workspace.id });
    await app(anything, max, "POST", `${at}/calendar`, { title: `Klagefrist ${name}`, start: "2027-01-15", kind: "deadline", backOfficeLinks: await linked(max) });
    await app(anything, max, "POST", `${at}/calendar`, { title: `Verhandlung ${name}`, start: "2027-02-01T09:00:00+01:00", end: "2027-02-01T10:00:00+01:00", kind: "event" });
    await write(join(notesFolder(workspace, older), "Telefonat.md"), `# Telefonat\n${name}: Mandant rief an.`);
    await write(join(notesFolder(workspace, older), "Lang.md"), `# Lang\n${"Sachverhalt ".repeat(4000)}`);
    const id = randomUUID();
    await write(join(reviewsFolder(workspace), `${id}.json`), JSON.stringify(review(id, `Prüfung ${name}`)));
  }
  await sync(max, max, ada, tim);
  // What the released version does alone when parts are switched off and on, and when sharing stops and starts, is what it does later too.
  for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) await until(() => same(name, older, max, ada, tim), max, ada, tim);
  for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) await offAndOn(name, older, max, ada, tim);
  for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) await stopAndShare(name, older, max, ada, tim);
  const before = await until(async () => ({ [OLDER]: await same(OLDER, true, max, ada, tim), [NEWER]: await same(NEWER, false, max, ada, tim) }), max, ada, tim);
  // A computer with all of it that stays closed while the firm moves (step 2).
  const closed = await start(admin, "Ada zuhause", false);
  await until(async () => { for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) assert.deepEqual(await view(closed, name, older), before[name], `${name} on ${closed.label}'s computer`); }, closed);
  await stop(closed);
  await healthy(max, ada, tim);
  await sameDetails(max, ada, tim);
  await until(async () => { for (const [name, , values] of TIMS) for (const desk of [max, ada, tim]) assert.deepEqual(await shownDetails(desk, name), values, `details of ${name} on ${desk.label}'s computer`); }, tim, max, ada);
  for (const shown of Object.values(before)) {
    assert.deepEqual([shown.tasks.length, shown.calendar.length, Object.keys(shown.notes).length, Object.keys(shown.reviews).length], [2, 2, 2, 1], JSON.stringify(shown));
    assert.ok(shown.tasks.some(task => task.links.includes(matter.id) && task.notes.includes("Vollmacht liegt vor.") && task.attachments.includes("Entwurf.txt")), JSON.stringify(shown.tasks));
    assert.ok(shown.calendar.some(entry => entry.links.includes(matter.id)));
  }
  assert.equal((await directory(max)).model.templateVersion, 8);
  console.log("before records 1: a firm with the released LegalWork alone syncs as before, its content stays where it was");

  // 2. Tim updates: the first computer with records, over the same files. It moves the firm.
  await stop(tim);
  tim = await start(third, "Tim", true, tim);
  await until(async () => {
    for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) assert.deepEqual(await view(tim, name, older), before[name], `${name} on Tim's updated computer`);
  }, tim);
  assert.ok((await directory(tim)).model.templateVersion >= 14);
  // His own projects' details move with the firm: at every step each is in the project or in Back Office.
  await until(async () => {
    for (const [name, table, values] of TIMS) {
      const shown = JSON.stringify([await shownDetails(tim, name), await recordsOf(tim, table).catch(() => [])]);
      for (const value of Object.values(values)) assert.ok(shown.includes(value), `"${value}" of ${name} is gone: ${shown}`);
    }
    for (const [name] of TIMS) assert.equal((await details(tim, name)).detailsMoved, true, name);
  }, tim);
  await healthy(tim);
  // The others go on as before: nothing changed for them, nothing is there twice.
  await sync(max, ada, max, ada);
  await healthy(max, ada, tim);
  for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) for (const desk of [max, ada]) assert.deepEqual(await view(desk, name, older), before[name], `${name} on ${desk.label}'s computer`);
  // Tim's details are gone from the project's page for everyone. The released version does not know that their table's
  // records follow the project, so it shows its colleague none of them until it is updated (step 11).
  await until(async () => {
    for (const [name, table, values] of TIMS) for (const desk of [tim, max, ada]) {
      assert.deepEqual((await recordsOf(desk, table)).map(row => row.values), desk.records ? [{ name, ...values }] : [], `${table} on ${desk.label}'s computer`);
      assert.deepEqual(await shownDetails(desk, name), {}, `details of ${name} on ${desk.label}'s computer`);
    }
  }, tim, max, ada);
  // The computer that was closed meanwhile opens with this version: the same again, and nothing of it is new to the firm.
  await until(() => peopleOnce(tim), tim);
  const opened = await start(admin, "Ada zuhause", true, closed);
  await until(async () => {
    for (const [name, older] of [[OLDER, true], [NEWER, false]] as const) assert.deepEqual(await view(opened, name, older), before[name], `${name} on ${opened.label}'s computer`);
    await healthy(opened);
    await peopleOnce(opened, tim);
  }, opened, tim);
  await stop(opened);
  // Those of Max's projects stay in the projects until he updates, and either version changes them.
  await sameDetails(max, ada, tim);
  for (const [writer, readers] of [[tim, [max, ada]], [max, [tim, ada]]] as const) {
    await saveDetails(writer, NEWER, [text("reference", "Reference", `V-9 (${writer.label})`)]);
    DETAILS[NEWER].reference = `V-9 (${writer.label})`;
    await until(() => sameDetails(max, ada, tim), writer, ...readers);
  }
  console.log("before records 2: the first update moves the firm; the other computers show the same as before");

  // 3. Work goes on, on Max's computer from before records and on Tim's updated one, in both projects: everyone gets it.
  const PROJECTS = [[OLDER, true], [NEWER, false]] as const;
  const { record: client } = await app(z.object({ record: Record }), tim, "POST", "/back-office/records", { objectId: "clients", revision: 0, values: { name: "Müller GmbH" } });
  await until(async () => assert.ok((await app(z.object({ records: z.array(Record) }), max, "GET", "/back-office/records/clients")).records.some(record => record.id === client.id)), tim, max);
  const links = async (desk: Desk, add: string[], remove: string[]) => ({ ...await linked(desk), add, remove });
  for (const [round, desk] of [max, tim, max].entries()) for (const [name, older] of PROJECTS) {
    const workspace = await project(desk, name), at = `/workspace/${workspace.id}`, mark = `${desk.label} ${round}`, seen = await view(desk, name, older);
    const [claim] = seen.tasks.filter(task => task.attachments.length), [deadline] = seen.calendar.filter(entry => entry.kind === "deadline");
    await app(anything, desk, "PATCH", `${at}/tasks/${claim.id}`, { title: `Klage (${mark})`, description: `Entwurf (${mark})`, status: round === 1 ? "in_progress" : "open", priority: round + 1, dueDate: `2027-03-0${round + 1}`,
      tags: ["Gericht", mark], assigneeUserId: desk.user, note: `Notiz (${mark})` });
    const files = new FormData();
    files.append("files[]", new File([mark], `Anlage ${round}.txt`, { type: "text/plain" }));
    await app(anything, desk, "POST", `${at}/tasks/${claim.id}/attachments`, files);
    await app(anything, desk, "POST", `${at}/tasks`, { title: `Neu (${mark})`, projectId: workspace.id, backOfficeLinks: await links(desk, [client.id], []) });
    // The matter's link goes and comes back, the client's comes and goes.
    const source = { kind: "task", sourceId: claim.id, projectKey: "" };
    await app(anything, desk, "POST", "/back-office/native-links", { ...source, ...await links(desk, round === 1 ? [matter.id] : [client.id], round === 1 ? [client.id] : [matter.id]) });
    const { item } = await app(ItemAnswer, desk, "GET", `${at}/calendar/${deadline.id}`);
    await app(anything, desk, "PATCH", `${at}/calendar/${deadline.id}`, { revision: item.revision, title: `Klagefrist (${mark})`, start: `2027-03-1${round}`, backOfficeLinks: await links(desk, round === 1 ? [] : [client.id], round === 1 ? [client.id] : []) });
    await app(anything, desk, "POST", `${at}/calendar`, { title: `Termin (${mark})`, start: "2027-04-01T09:00:00+02:00", end: "2027-04-01T10:00:00+02:00", kind: "event" });
    await write(join(notesFolder(workspace, older), "Telefonat.md"), `# Telefonat\n${mark}`);
    await write(join(notesFolder(workspace, older), `Neu ${round}.md`), mark);
    const [file] = Object.keys(seen.reviews).filter(each => seen.reviews[each].name.startsWith("Prüfung")), added = randomUUID();
    await write(join(reviewsFolder(workspace), file), JSON.stringify(review(file.slice(0, -5), `Prüfung (${mark})`, { revision: 5 + round, updatedAt: Date.now(), sessionId: undefined })));
    await write(join(reviewsFolder(workspace), `${added}.json`), JSON.stringify(review(added, `Neue Prüfung (${mark})`)));
    // And one of each goes.
    if (round > 0) {
      const gone = seen.tasks.find(task => task.title.startsWith("Neu")), entry = seen.calendar.find(each => each.title.startsWith("Termin"));
      assert.ok(gone && entry);
      await app(anything, desk, "DELETE", `${at}/tasks/${gone.id}`);
      await app(anything, desk, "POST", `${at}/calendar/${entry.id}/delete`, { revision: (await app(ItemAnswer, desk, "GET", `${at}/calendar/${entry.id}`)).item.revision });
      await rm(join(notesFolder(workspace, older), `Neu ${round - 1}.md`));
      const other = Object.keys(seen.reviews).find(each => seen.reviews[each].name.startsWith("Neue"));
      assert.ok(other);
      await rm(join(reviewsFolder(workspace), other));
    }
    await until(async () => {
      const all = await same(name, older, max, ada, tim), changed = all.tasks.find(task => task.id === claim.id), moved = all.calendar.find(entry => entry.id === deadline.id);
      assert.deepEqual(changed && { ...changed, attachments: changed.attachments.sort() }, { id: claim.id, title: `Klage (${mark})`, description: `Entwurf (${mark})`, status: round === 1 ? "in_progress" : "open", priority: round + 1, dueDate: `2027-03-0${round + 1}`, tags: ["Gericht", mark],
        assigneeUserId: desk.user, attachments: [...Array(round + 1).keys()].map(each => `Anlage ${each}.txt`).concat("Entwurf.txt"), conflicts: 0,
        notes: ["Vollmacht liegt vor.", ...["Max 0", "Tim 1", "Max 2"].slice(0, round + 1).map(each => `Notiz (${each})`)], links: [round === 1 ? matter.id : client.id] });
      assert.deepEqual(moved && [moved.title, moved.start, moved.links], [`Klagefrist (${mark})`, `2027-03-1${round}`, (round === 1 ? [matter.id] : [matter.id, client.id]).sort()]);
      assert.deepEqual(all.tasks.map(task => task.title).sort(), [`Akte anlegen ${name}`, `Klage (${mark})`, `Neu (${mark})`]);
      assert.deepEqual(all.calendar.map(entry => entry.title).sort(), [`Klagefrist (${mark})`, `Termin (${mark})`, `Verhandlung ${name}`]);
      assert.deepEqual([all.notes["Telefonat.md"], Object.keys(all.notes).sort(), all.conflicts], [`# Telefonat\n${mark}`, ["Lang.md", `Neu ${round}.md`, "Telefonat.md"], 0]);
      assert.deepEqual(Object.values(all.reviews).map(each => each.name).sort(), [`Neue Prüfung (${mark})`, `Prüfung (${mark})`]);
    }, desk, ...[max, ada, tim].filter(other => other !== desk));
    await healthy(max, ada, tim);
  }
  console.log("before records 3: changes, new and deleted tasks, entries, notes, reviews and links go both ways");

  // 4. Both work offline on the same things; either comes back first. Nobody's words are lost.
  const everyone = [max, ada, tim];
  /** A computer's view without what only the one that has to choose shows. */
  const settled = ({ tasks, conflicts: _, ...rest }: Awaited<ReturnType<typeof view>>) => ({ ...rest, tasks: tasks.map(({ conflicts: __, ...task }) => task) });
  for (const [round, [first, second]] of [[tim, max], [max, tim]].entries()) for (const [name, older] of PROJECTS) {
    for (const desk of [first, second]) desk.line.up = false;
    const seen = await view(max, name, older), claim = seen.tasks.find(task => task.title.startsWith("Klage")), deadline = seen.calendar.find(entry => entry.kind === "deadline"), file = Object.keys(seen.reviews).find(each => seen.reviews[each].name.startsWith("Prüfung"));
    assert.ok(claim && deadline && file);
    // One word each: the same words changed differently, which no merge decides.
    const mark = (desk: Desk) => `offline-${round}-${desk.label}`;
    // The one that comes back last changed the title first: the later change of a task's title stands.
    for (const desk of [second, first]) {
      const workspace = await project(desk, name), at = `/workspace/${workspace.id}`;
      await app(anything, desk, "PATCH", `${at}/tasks/${claim.id}`, { title: `Klage ${mark(desk)}`, ...(desk === second ? { priority: 4 } : { tags: [mark(desk)] }), note: `Notiz ${mark(desk)}` });
      await app(anything, desk, "PATCH", `${at}/calendar/${deadline.id}`, { revision: (await app(ItemAnswer, desk, "GET", `${at}/calendar/${deadline.id}`)).item.revision, title: `Klagefrist ${mark(desk)}` });
      await write(join(notesFolder(workspace, older), "Telefonat.md"), `# Telefonat\n${mark(desk)}`);
      await write(join(reviewsFolder(workspace), file), JSON.stringify(review(file.slice(0, -5), `Prüfung ${mark(desk)}`, { revision: 20 + round, updatedAt: Date.now() })));
      await new Promise(done => setTimeout(done, 50));
    }
    first.line.up = true;
    await sync(first, first);
    second.line.up = true;
    await until(async () => {
      const views = await Promise.all(everyone.map(async desk => settled(await view(desk, name, older)))), mine = await view(second, name, older), firm = views[everyone.indexOf(first)];
      const task = firm.tasks.find(each => each.id === claim.id);
      assert.deepEqual(task && [task.title, task.priority, task.tags, task.notes.filter(note => note.includes(`offline-${round}`)).sort()], [`Klage ${mark(first)}`, 4, [mark(first)], [first, second].map(desk => `Notiz ${mark(desk)}`).sort()]);
      for (const [index, desk] of everyone.entries()) assert.deepEqual(views[index].tasks, firm.tasks, `tasks of ${desk.label}`);
      // The entry is a conflict to choose on the computer that came last, the others have the first one's.
      assert.equal(firm.calendar.find(entry => entry.id === deadline.id)?.title, `Klagefrist ${mark(first)}`);
      assert.deepEqual([mine.calendar.find(entry => entry.id === deadline.id)?.title, mine.conflicts], [`Klagefrist ${mark(second)}`, 1]);
      // Both texts of the note are there, on every computer the same.
      for (const [index, desk] of everyone.entries()) assert.deepEqual([views[index].notes, views[index].reviews], [firm.notes, firm.reviews], `files of ${desk.label}`);
      const words = Object.values(firm.notes).join("\n");
      for (const desk of [first, second]) assert.ok(words.includes(mark(desk)), `the note of ${desk.label} is lost: ${words}`);
      assert.ok([first, second].some(desk => firm.reviews[file].name === `Prüfung ${mark(desk)}`));
    }, first, second, ada);
    const { id } = await project(second, name), { item } = await app(ItemAnswer, second, "GET", `/workspace/${id}/calendar/${deadline.id}`);
    await app(anything, second, "POST", `/workspace/${id}/calendar/${deadline.id}/conflict`, { revision: item.revision, keep: round ? "theirs" : "mine" });
    // The title both changed in the same words is that computer's to choose too: once its own, once the firm's.
    await app(anything, second, "POST", `/workspace/${id}/tasks/${claim.id}/conflicts`, { field: "title", keep: round ? "theirs" : "mine" });
    await until(async () => {
      const chosen = mark(round ? first : second);
      for (const desk of everyone) {
        const shown = await view(desk, name, older);
        assert.deepEqual([shown.calendar.find(entry => entry.id === deadline.id)?.title, shown.conflicts], [`Klagefrist ${chosen}`, 0], desk.label);
        assert.deepEqual(shown.tasks.filter(each => each.id === claim.id).map(each => [each.title, each.conflicts]), [[`Klage ${chosen}`, 0]], desk.label);
      }
    }, second, first, ada);
    // One note again.
    const folder = notesFolder(await project(first, name), older);
    for (const each of Object.keys(await texts(folder))) if (!["Lang.md", "Telefonat.md"].includes(each) && !each.startsWith("Neu")) await rm(join(folder, each));
    await until(async () => { for (const desk of everyone) assert.equal(Object.keys((await view(desk, name, older)).notes).length, 3, desk.label); }, first, second, ada);
  }
  await healthy(...everyone);
  console.log("before records 4: changes made offline on both sides come together, nothing is lost");

  // 5. Settled, nobody writes: no computer sends again what another one has.
  const cursor = async () => (await firm(z.object({ cursor: z.number() }), admin, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] })).cursor;
  await until(async () => { for (const [name, older] of PROJECTS) await same(name, older, ...everyone); }, ...everyone);
  await sync(...everyone);
  const settledAt = await cursor();
  await sync(...everyone, ...everyone);
  assert.equal(await cursor(), settledAt, "a computer writes although nothing changed");
  console.log("before records 5: once everyone has everything, no computer writes again");

  // 6. The owner's computer from before records switches each part off and on again.
  for (const [name, older] of PROJECTS) await offAndOn(name, older, max, ada, tim);
  await healthy(...everyone);
  console.log("before records 6: shared parts switched off and on again, as with the released LegalWork alone");

  // 7. Back Office itself, both ways: a record, and the admin's data model from before records, which keeps what it does not know.
  const known = await directory(tim), { model: adas } = await app(z.object({ model: z.looseObject({ revision: z.number(), objects: z.array(z.looseObject({ id: z.string(), fields: z.array(z.looseObject({ id: z.string() })) })) }) }), ada, "GET", "/back-office?schema=1");
  await app(anything, ada, "PUT", "/back-office/model", { revision: adas.revision, model: { ...adas, objects: adas.objects.map(object => object.id === "clients" ? { ...object, fields: [...object.fields, { id: "rechtsform", label: "Rechtsform", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] } : object) } });
  await until(async () => {
    for (const desk of everyone) assert.ok(JSON.stringify((await app(z.object({ model: z.unknown() }), desk, "GET", "/back-office?schema=1")).model).includes("Rechtsform"), desk.label);
  }, ada, tim, max);
  const now = await directory(tim);
  assert.deepEqual([now.model.templateVersion, now.model.objects.map(object => object.id)], [known.model.templateVersion, known.model.objects.map(object => object.id)]);
  for (const [writer, readers] of [[tim, [max, ada]], [max, [tim, ada]]] as const) {
    const read = async (desk: Desk) => (await app(z.object({ rows: z.array(z.object({ record: Record })) }), desk, "GET", `/back-office/record-page?ids=${client.id}`)).rows[0]?.record;
    const mine = await read(writer);
    assert.ok(mine);
    await app(anything, writer, "POST", "/back-office/records", { id: client.id, objectId: "clients", revision: mine.revision, values: { name: `Müller GmbH (${writer.label})`, rechtsform: writer.label } });
    await until(async () => { for (const desk of readers) assert.deepEqual([(await read(desk))?.values.name, (await read(desk))?.values.rechtsform], [`Müller GmbH (${writer.label})`, writer.label], desk.label); }, writer, ...readers);
  }
  for (const [name, older] of PROJECTS) await same(name, older, ...everyone);
  await healthy(...everyone);
  console.log("before records 7: Back Office records and the data model go both ways");

  // 8. A project made on the updated computer reaches the others, and so do computers that sign in only now.
  const MADE = "Akte Schulz";
  await app(anything, tim, "POST", "/workspaces/local", { name: MADE, folderMode: "default" });
  const made = await project(tim, MADE);
  await app(anything, tim, "PUT", `/workspace/${made.id}/project/sync`, { access: "org", memberIds: [], scope: ALL });
  const { task: checked } = await app(TaskAnswer, tim, "POST", `/workspace/${made.id}/tasks`, { title: "Mandat prüfen", projectId: made.id, dueDate: "2027-05-01", backOfficeLinks: await links(tim, [matter.id], []) });
  await app(anything, tim, "PATCH", `/workspace/${made.id}/tasks/${checked.id}`, { note: "Von Tim." });
  await app(anything, tim, "POST", `/workspace/${made.id}/calendar`, { title: "Berufungsfrist", start: "2027-05-15", kind: "deadline", backOfficeLinks: await links(tim, [matter.id], []) });
  await write(join(notesFolder(made, false), "Notiz.md"), "# Notiz\nVon Tim.");
  const reviewId = randomUUID();
  await write(join(reviewsFolder(made), `${reviewId}.json`), JSON.stringify(review(reviewId, "Prüfung Schulz")));
  const latest = [await start(member, "Max neu", false), await start(third, "Tim neu", true)];
  await until(async () => {
    const all = await same(MADE, false, ...everyone, ...latest);
    assert.deepEqual([all.tasks.map(each => [each.title, each.notes, each.links]), all.calendar.map(entry => [entry.title, entry.links]), all.notes, Object.values(all.reviews).map(each => each.name)],
      [[["Mandat prüfen", ["Von Tim."], [matter.id]]], [["Berufungsfrist", [matter.id]]], { "Notiz.md": "# Notiz\nVon Tim." }, ["Prüfung Schulz"]]);
    for (const [name, older] of PROJECTS) await same(name, older, ...everyone, ...latest);
  }, tim, max, ada, ...latest);
  await healthy(...everyone, ...latest);
  console.log("before records 8: a new project and newly signed in computers of both versions have everything");

  // 9. It stops sharing and shares again: the same project, nothing twice.
  for (const [name, older] of PROJECTS) await stopAndShare(name, older, max, ada, tim);
  await healthy(...everyone);
  console.log("before records 9: sharing stopped and started again, as with the released LegalWork alone");

  // 10. The projects' owner updates: their details move to the matter and a table, once. The admin stays with the released version.
  await sameDetails(...everyone);
  const [unmoved] = [await Promise.all(PROJECTS.map(([name, older]) => same(name, older, ...everyone)))];
  await stop(max);
  const updated = await start(member, "Max", true, max), all = [updated, ada, tim];
  await until(async () => { for (const [name] of PROJECTS) assert.equal((await details(updated, name)).detailsMoved, true, name); }, updated);
  const left: Record<string, Record<string, unknown>> = { [OLDER]: { matter: [matter.id], client: null }, [NEWER]: {} };
  const TABLES = { projectDetails_legal_matter: { name: OLDER, eigene_notiz: "Original anfordern" }, projectDetails_contracts: { name: NEWER, counterparty: [opponent.id], contract_type: "Liefervertrag", reference: "V-9 (Max)", status: "Open" } };
  await until(async () => {
    for (const desk of all) {
      // Everyone finds what went to the matter and its parties in Back Office, the released version too; the tables only this one.
      const [mine] = (await recordsOf(desk, "matters")).filter(record => record.id === matter.id), parties = (await recordsOf(desk, "parties")).filter(record => record.values.matter === matter.id);
      assert.deepEqual([mine?.values.fileNumber, mine?.values.subject], ["2026/017", "Kündigung"], desk.label);
      assert.deepEqual(parties.map(party => [party.values.role, party.values.company]).sort(), [["Counterparty", opponent.id], ["Court", court.id]], desk.label);
      for (const [table, values] of Object.entries(TABLES)) assert.deepEqual((await recordsOf(desk, table)).map(row => row.values), desk.records ? [values] : [], `${table} on ${desk.label}'s computer`);
      // The project's page of the released version shows what is left in the project: its matters and clients.
      for (const [name] of PROJECTS) assert.deepEqual(await shownDetails(desk, name), left[name], `details of ${name} on ${desk.label}'s computer`);
    }
    // Nothing else of the projects changed.
    for (const [index, [name, older]] of PROJECTS.entries()) assert.deepEqual(await same(name, older, ...all), unmoved[index], name);
  }, ...all);
  await healthy(...all);
  // A colleague changes a moved value in Back Office, and the admin adds a detail to the project again: neither replaces the other.
  const [row] = await recordsOf(tim, "projectDetails_contracts");
  await app(anything, tim, "POST", "/back-office/records", { id: row.id, objectId: "projectDetails_contracts", revision: row.revision, values: { status: "Closed" } });
  await saveDetails(ada, OLDER, [text("court", "Court / authority", "LG Hamburg")]);
  await until(async () => {
    for (const desk of all) {
      if (desk.records) assert.equal((await recordsOf(desk, "projectDetails_contracts"))[0]?.values.status, "Closed", desk.label);
      assert.deepEqual(await shownDetails(desk, OLDER), { ...left[OLDER], court: "LG Hamburg" }, desk.label);
      assert.deepEqual((await recordsOf(desk, "parties")).filter(party => party.values.role === "Court").map(party => party.values.company), [court.id], desk.label);
    }
  }, ada, tim, updated);
  await healthy(...all);
  console.log("before records 10: the owner's update moves the projects' details once; the released LegalWork has the matter's in Back Office");

  // 11. The admin updates last: every detail is there, as for the others.
  await stop(ada);
  const last = await start(admin, "Ada", true, ada), TIMS_TABLES = TIMS.map(([name, table, values]) => [table, { name, ...values }] as const);
  await until(async () => {
    for (const desk of [updated, tim, last]) {
      for (const [table, values] of [...Object.entries({ ...TABLES, projectDetails_contracts: { ...TABLES.projectDetails_contracts, status: "Closed" } }), ...TIMS_TABLES])
        assert.deepEqual((await recordsOf(desk, table)).map(each => each.values), [values], `${table} on ${desk.label}'s computer`);
      assert.deepEqual(await shownDetails(desk, OLDER), { ...left[OLDER], court: "LG Hamburg" }, desk.label);
    }
    for (const [name, older] of PROJECTS) await same(name, older, updated, tim, last);
    await peopleOnce(updated, tim, last);
  }, last, updated, tim);
  await healthy(updated, tim, last);
  console.log("before records 11: once everyone is updated, everyone has every detail");
}

try {
  await main();
} finally {
  clearInterval(limits);
  await Promise.all([...desks].map(stop));
  for (const server of lines) server.closeAllConnections(), server.close();
  await rm(root, { recursive: true, force: true });
}
