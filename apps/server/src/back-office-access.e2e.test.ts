import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { BackOfficeRecordSchema } from "./back-office/schema.js";
import { startServer } from "./server.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { ANONYMOUS_ACTOR, taskStore } from "./task-store.js";

test("the screens read and change a record's sharing and a type's rule, and apply it to existing records", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-back-office-access-e2e-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`, { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(300); return response.json(); };
  try {
    const client = BackOfficeRecordSchema.parse((await json(await request("/back-office/records", { objectId: "clients", revision: 0, values: { name: "Acme AG" } }))).record);
    expect(await json(await request(`/back-office/records/${client.id}/sharing`))).toMatchObject({
      recordId: client.id, role: "manage", canShare: true, owner: { id: "local" }, entries: [{ kind: "firm", role: "edit", name: null }], follows: false, follow: null, followers: [] });
    const changed = await json(await request(`/back-office/records/${client.id}/sharing`, { revision: client.revision, sharing: { entries: [{ kind: "user", id: "ada", role: "view" }], follows: false } }, "PUT"));
    expect(changed).toMatchObject({ revision: client.revision + 1, entries: [{ kind: "user", id: "ada", role: "view" }] });
    // Naming someone twice is refused.
    expect((await request(`/back-office/records/${client.id}/sharing`, { revision: changed.revision, sharing: { entries: [{ kind: "user", id: "ada", role: "view" }, { kind: "user", id: "ada", role: "edit" }], follows: false } }, "PUT")).status).toBe(400);

    const rule = await json(await request("/back-office/objects/clients/access-rule"));
    expect(rule).toMatchObject({ rule: { newRecords: "everyone" }, explicit: false, canChange: true });
    // `linked` needs the relation it follows.
    expect((await request("/back-office/objects/clients/access-rule", { revision: rule.revision, rule: { newRecords: "linked" } }, "PUT")).status).toBe(400);
    expect(await json(await request("/back-office/objects/clients/access-rule", { revision: rule.revision, rule: { newRecords: "creator" } }, "PUT")))
      .toMatchObject({ rule: { newRecords: "creator" }, explicit: true });
    expect(await json(await request("/back-office/objects/clients/access-rule/apply", { apply: false }))).toEqual({ changed: 1, privateToOthers: 0, applied: false });
    expect(await json(await request("/back-office/objects/clients/access-rule/apply", { apply: true }))).toEqual({ changed: 1, privateToOthers: 0, applied: true });
    expect(await json(await request(`/back-office/records/${client.id}/sharing`))).toMatchObject({ entries: [], follows: false });
    expect(z.object({ code: z.string() }).parse(await (await request("/back-office/objects/unknown/access-rule")).json()).code).toBe("back_office_object");
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test("an owner erases a private task here: offered only where allowed, its notes go with it", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-back-office-erase-e2e-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${url}${path}`, { method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(300); return response.json(); };
  try {
    const id = crypto.randomUUID();
    await json(await request("/back-office/records", { id, create: true, objectId: "tasks", revision: 0, values: { name: "Synthetic private task" } }));
    const tasks = await taskStore(config);
    tasks.patchTask(id, { note: "Synthetic note" }, ANONYMOUS_ACTOR);
    expect(tasks.listNotes(id)).toHaveLength(1);
    const client = BackOfficeRecordSchema.parse((await json(await request("/back-office/records", { objectId: "clients", revision: 0, values: { name: "Acme AG" } }))).record);
    expect(await json(await request(`/back-office/records/${id}/erase`))).toEqual({ erasable: true });
    expect(await json(await request(`/back-office/records/${client.id}/erase`))).toEqual({ erasable: false });
    expect((await request(`/back-office/records/${client.id}/erase`, {})).status).toBe(409);
    expect((await request(`/back-office/records/${id}/erase`, {}, { "x-legalwork-agent": "1" })).status).toBe(403);
    const erased = BackOfficeRecordSchema.parse((await json(await request(`/back-office/records/${id}/erase`, {}))).record);
    expect(erased).toMatchObject({ values: { name: "Erased" } });
    expect(erased.archivedAt).toBeTruthy();
    expect(await json(await request(`/back-office/records/${id}/erase`))).toEqual({ erasable: false });
    expect(tasks.listNotes(id)).toEqual([]);
    expect(JSON.stringify(tasks.getTask(id))).not.toContain("Synthetic");
    const history = await json(await request(`/back-office/history/record/${id}`));
    expect(history.items.map((item: { source: string }) => item.source)).toEqual(["versions"]);
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
