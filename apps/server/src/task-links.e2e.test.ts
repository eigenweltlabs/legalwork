import { expect, test } from "bun:test";
import { projectLinkFields } from "./project-schema.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordSchema } from "./back-office/schema.js";
import { startServer } from "./server.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { taskStore } from "./task-store.js";

const stateSchema = z.object({ directoryId: z.string(), model: BackOfficeModelSchema, permissions: z.object({ userId: z.string() }) });
const codeOf = async (response: Response) => z.object({ code: z.string() }).parse(await response.json()).code;

test("a task's links are its record's fields: Link records, the record page's tasks, a firm's own link field and the Back Office table", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-task-links-e2e-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`, { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(300); return response.json(); };
  const save = async (body: Record<string, unknown>) => BackOfficeRecordSchema.parse(z.object({ record: z.unknown() }).parse(await json(await request("/back-office/records", body))).record);
  try {
    const record = (objectId: string, name: string) => save({ objectId, revision: 0, values: { name } });
    const matter = await record("matters", "Acme ./. Beta"), client = await record("clients", "Acme AG");
    const person = await record("people", "Erika Muster"), company = await record("companies", "Beta GmbH");
    const state = stateSchema.parse(await json(await request("/back-office")));
    const guard = { directoryId: state.directoryId, userId: state.permissions.userId };
    const created = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/projects", { name: "Kündigung", projectFields: projectLinkFields() })));

    // Link records of a new task: the fields of its record.
    const task = z.object({ task: z.object({ id: z.string() }) }).parse(await json(await request(`/workspace/${created.activeId}/tasks`,
      { title: "Klage prüfen", backOfficeLinks: { ...guard, add: [matter.id, person.id], remove: [] } }))).task;
    const tasks = await taskStore(config);
    expect(tasks.findRecord(task.id)?.values).toMatchObject({ matters: [matter.id], people: [person.id] });
    const links = async () => z.object({ ids: z.array(z.string()) }).parse(await json(await request(`/back-office/native-links?${new URLSearchParams({ kind: "task", projectKey: "", sourceId: task.id, ...guard })}`))).ids.sort();
    expect(await links()).toEqual([matter.id, person.id].sort());
    await json(await request("/back-office/native-links", { kind: "task", projectKey: "", sourceId: task.id, ...guard, add: [client.id, company.id], remove: [person.id] }));
    expect(tasks.findRecord(task.id)?.values).toMatchObject({ matters: [matter.id], clients: [client.id], people: [], companies: [company.id] });

    // The record page of each lists the task, from the record index.
    await json(await request("/back-office/native-links", { kind: "task", projectKey: "", sourceId: task.id, ...guard, add: [person.id], remove: [] }));
    for (const target of [matter, client, person, company]) {
      const linked = z.object({ links: z.array(z.object({ kind: z.string(), sourceId: z.string(), title: z.string() })) }).parse(await json(await request(`/back-office/native-linked/${target.id}`)));
      expect(linked.links, target.objectId).toEqual([{ kind: "task", sourceId: task.id, title: "Klage prüfen" }]);
    }

    // A type without a link field on tasks is refused, until the firm adds one.
    const fee = await save({ objectId: "feeAgreements", revision: 0, values: { name: "Pauschale" } });
    const link = (add: string[]) => request("/back-office/native-links", { kind: "task", projectKey: "", sourceId: task.id, ...guard, add, remove: [] });
    expect(await codeOf(await link([fee.id]))).toBe("task_link_type");
    const model = stateSchema.parse(await json(await request("/back-office"))).model;
    const withFees = { ...model, objects: model.objects.map(object => object.id !== "tasks" ? object : { ...object, fields: [...object.fields,
      { id: "fees", label: "Fee agreements", type: "relation", target: "feeAgreements", multiple: true, required: false, protected: false, visibility: "normal", options: [] }] }) };
    await json(await request("/back-office/model", { model: withFees, revision: model.revision }, "PUT"));
    await json(await link([fee.id]));
    expect(tasks.findRecord(task.id)?.values.fees).toEqual([fee.id]);
    expect(await links()).toContain(fee.id);

    // The Tasks table in Back Office: a task made there is made as in Tasks; what Tasks and the firm write is refused.
    const id = crypto.randomUUID();
    const made = await save({ id, create: true, objectId: "tasks", revision: 0, values: { name: "Aus Back Office", matters: [matter.id] } });
    expect(tasks.getTask(id)).toMatchObject({ title: "Aus Back Office", origin: "desktop", status: "open", priority: 2, deletedAt: null });
    expect(made.values).toMatchObject({ status: "Open", priority: "High", origin: "Desktop", matters: [matter.id] });
    const edited = await save({ id, objectId: "tasks", revision: made.revision, values: { status: "Done" }, expectedValues: { status: "Open" } });
    expect(tasks.getTask(id)?.status).toBe("done");
    for (const values of [{ noteCount: 4 }, { origin: "Intake" }, { lastLocalRunAt: new Date().toISOString() }, { assignee: person.id }])
      expect(await codeOf(await request("/back-office/records", { id, objectId: "tasks", revision: edited.revision, values })), JSON.stringify(values))
        .toBe(Object.hasOwn(values, "assignee") ? "task_assignee" : "back_office_task_record");
    const archived = await save({ id, objectId: "tasks", revision: edited.revision, values: {}, archived: true });
    expect(tasks.getTask(id)?.deletedAt).not.toBeNull();
    await save({ id, objectId: "tasks", revision: archived.revision, values: {}, archived: false });
    expect(tasks.getTask(id)?.deletedAt).toBeNull();
    expect(await codeOf(await request(`/back-office/records/${id}/sharing`, { revision: 1, sharing: { entries: [], follows: false } }, "PUT"))).toBe("back_office_task_record");
    expect(await codeOf(await request("/back-office/records/batch", { directoryId: state.directoryId, records: [{ id: crypto.randomUUID(), objectId: "tasks", values: { name: "Imported" } }] })))
      .toBe("back_office_task_record");
    // Its table reads it like any type.
    const page = z.object({ records: z.array(z.object({ id: z.string() })) }).parse(await json(await request("/back-office/query", { objectId: "tasks" })));
    expect(page.records.map(row => row.id).sort()).toEqual([task.id, id].sort());
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
