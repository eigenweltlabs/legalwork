import { expect, test } from "bun:test";

import { createServerReachability, SERVER_PROBE_PATH } from "../src/word-addin/server-reachability";

const origin = "https://localhost:42716";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeServer() {
  const state = { up: true, calls: [] as string[] };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
    state.calls.push(`${init?.method ?? "GET"} ${url.replace(origin, "")}`);
    if (!state.up) throw new TypeError("Failed to fetch");
    return new Response("{}", { status: 200 });
  };
  return { state, fetch };
}

test("a quit LegalWork holds reads, fails writes at once and resumes by itself", async () => {
  const server = fakeServer();
  const connection = createServerReachability({ fetch: server.fetch, origin, intervalMs: 20 });
  let changes = 0;
  connection.subscribe(() => { changes++; });
  try {
    expect((await connection.fetch(`${origin}/workspaces`)).ok).toBe(true);

    server.state.up = false;
    await expect(connection.fetch(`${origin}/workspaces`)).rejects.toThrow("Failed to fetch");
    await wait(5);
    expect(connection.reachable()).toBe(false);
    expect(changes).toBe(1);

    // Reads wait instead of failing in a loop; writes fail without a request.
    server.state.calls = [];
    const held = connection.fetch(`${origin}/session-inbox`);
    await expect(connection.fetch(`${origin}/workspace/w/session`, { method: "POST" })).rejects.toThrow("LegalWork is not running");
    await wait(70);
    expect(server.state.calls.every((call) => call === `GET ${SERVER_PROBE_PATH}`)).toBe(true);
    expect(server.state.calls.length).toBeGreaterThanOrEqual(2);
    expect(server.state.calls.length).toBeLessThanOrEqual(4);

    server.state.up = true;
    expect((await held).ok).toBe(true);
    expect(connection.reachable()).toBe(true);
    expect(changes).toBe(2);
  } finally {
    connection.dispose();
  }
});

test("an aborted read stops waiting, other origins and one failed request alone change nothing", async () => {
  const server = fakeServer();
  const connection = createServerReachability({ fetch: server.fetch, origin, intervalMs: 20 });
  try {
    // A failure the probe does not confirm (the server answers) keeps the pane connected.
    let failOnce = true;
    const flaky = createServerReachability({
      fetch: async (input, init) => {
        if (failOnce) { failOnce = false; throw new TypeError("Failed to fetch"); }
        return server.fetch(input, init);
      },
      origin,
    });
    await expect(flaky.fetch(`${origin}/a`)).rejects.toThrow();
    await wait(5);
    expect(flaky.reachable()).toBe(true);
    flaky.dispose();

    server.state.up = false;
    await expect(connection.fetch(`${origin}/a`)).rejects.toThrow();
    await wait(5);
    const controller = new AbortController();
    const held = connection.fetch(`${origin}/b`, { signal: controller.signal });
    controller.abort();
    await expect(held).rejects.toBeDefined();
    // Office.js and other hosts are not the LegalWork server.
    await expect(connection.fetch("https://appsforoffice.microsoft.com/lib/1/hosted/office.js")).rejects.toThrow("Failed to fetch");
  } finally {
    connection.dispose();
  }
});
