import { afterEach, expect, test } from "bun:test";
import { resolveWorkspaceId } from "./office-plugin-shared.js";

const originalFetch = globalThis.fetch;
const previous = { url: process.env.LEGALWORK_SERVER_URL, token: process.env.LEGALWORK_SERVER_TOKEN };
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previous.url === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = previous.url;
  if (previous.token === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = previous.token;
});

test("a project registered after the shared workspace list was read is found in a fresh list", async () => {
  // A server URL of its own: the list is shared by every plugin and project of the process.
  process.env.LEGALWORK_SERVER_URL = "http://127.0.0.1:9931";
  process.env.LEGALWORK_SERVER_TOKEN = "fixture-token";
  const items = [{ id: "ws-existing", path: "/firm/existing" }];
  let lists = 0;
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.endsWith("/workspaces")) return new Response("not found", { status: 404 });
    lists++;
    return Response.json({ items });
  }, { preconnect: originalFetch.preconnect });
  expect(await resolveWorkspaceId({ directory: "/firm/existing" }, { requireDirectory: true })).toBe("ws-existing");
  expect(await resolveWorkspaceId({ directory: "/firm/existing" }, { requireDirectory: true })).toBe("ws-existing");
  expect(lists).toBe(1);
  items.push({ id: "ws-new", path: "/firm/new" });
  expect(await resolveWorkspaceId({ directory: "/firm/new" }, { requireDirectory: true })).toBe("ws-new");
  expect(lists).toBe(2);
  await expect(resolveWorkspaceId({ directory: "/firm/unknown" }, { requireDirectory: true })).rejects.toThrow("No LegalWork workspace matches");
});
