import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BackOfficeRecordSchema } from "./back-office/schema.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { startServer } from "./server.js";

test("the app's browser may store no answer of the local server, except where a route chose its own cache rule", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-cache-control-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const project = join(root, "project");
  await mkdir(join(project, "Notes"), { recursive: true });
  await writeFile(join(project, "Notes", "Synthetic note.md"), "Synthetic note text\n", "utf8");
  const config = backOfficeTestConfig(root, {
    token: "owner", projectsDirectory: join(root, "projects"), authorizedRoots: [root],
    workspaces: [{ id: "ws_1", name: "Project", path: project, preset: "starter", workspaceType: "local" }],
    wordAddin: { enabled: true, port: 45989, certPath: join(root, "missing.crt"), keyPath: join(root, "missing.key") },
  });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown) => fetch(`${url}${path}`, { method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const cacheRule = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(400); await response.arrayBuffer(); return response.headers.get("cache-control"); };
  try {
    const created = await request("/back-office/records", { objectId: "clients", revision: 0, values: { name: "Acme AG" } });
    expect(created.headers.get("cache-control")).toBe("no-store");
    const client = BackOfficeRecordSchema.parse((await created.json()).record);
    expect(await cacheRule(await request(`/back-office/history/record/${client.id}?limit=30&scope=local`))).toBe("no-store");
    expect(await cacheRule(await request(`/workspace/ws_1/files/content?path=${encodeURIComponent("Notes/Synthetic note.md")}`))).toBe("no-store");
    expect(await cacheRule(await request("/capabilities"))).toBe("no-store");
    // An error answer is not stored either.
    const missing = await request("/back-office/records/unknown");
    await missing.arrayBuffer();
    expect(missing.headers.get("cache-control")).toBe("no-store");
    // A stream of events is not stored either.
    const events = new AbortController();
    const stream = await fetch(`${url}/sync/events`, { headers: { authorization: "Bearer owner" }, signal: events.signal });
    expect(stream.headers.get("cache-control")).toBe("no-store, no-transform");
    events.abort();
    await stream.body?.cancel().catch(() => undefined);
    // The Word add-in's redirector is meant to be kept by Office's webview, also when it is revalidated.
    expect(await cacheRule(await fetch(`${url}/word-addin/taskpane.html`))).toBe("public, max-age=2592000");
    const unchanged = await fetch(`${url}/word-addin/taskpane.html`, { headers: { "if-none-match": '"lw-redirector-v1"' } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("cache-control")).toBe("public, max-age=2592000");
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
