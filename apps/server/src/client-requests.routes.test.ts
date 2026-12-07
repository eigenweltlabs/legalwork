import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import {
  closeEigenweltConnectionForTests,
  writeEigenweltConnection,
} from "./eigenwelt-connection-store.js";
import { buildLegalworkRuntimeConfig } from "./legalwork-runtime-config.js";
import { parseEigenweltEntitlements } from "./eigenwelt-auth.js";
import { listMcpDisplay, setMcpEnabled } from "./mcp.js";
import { firmMcpName } from "./firm-client-mcp.js";
import { startServer } from "./server.js";

test("firm activation automatically connects each workspace and keeps host and engine credentials separate", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-requests-"));
  const workspaces = ["one", "two"].map((id) => ({
    id,
    name: id,
    path: join(root, id),
    preset: "default",
    workspaceType: "local" as const,
  }));
  for (const workspace of workspaces) await mkdir(workspace.path);
  const config = backOfficeTestConfig(root, { workspaces });
  const credentials: string[] = [];
  let enabled = true;
  const assignmentWrites: unknown[] = [];
  const portal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      credentials.push(request.headers.get("authorization") ?? "");
      if (url.pathname === "/api/v1/desktop/mcp") {
        if (request.headers.get("authorization") !== "Bearer tools-only")
          return new Response(null, { status: 401 });
        return request
          .json()
          .then((body) =>
            Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [] },
            }),
          );
      }
      if (url.pathname === "/api/v1/desktop/requests/firm/00000000-0000-4000-8000-000000000001" && request.method === "PATCH") {
        if (request.headers.get("authorization") !== "Bearer tools-only") return new Response(null, { status: 403 });
        return request.json().then(body => {
          assignmentWrites.push(body);
          return Response.json({ ok: true });
        });
      }
      if (
        url.pathname !== "/api/v1/desktop/requests" ||
        url.searchParams.get("search") !== "Lease"
      ) {
        return new Response(null, { status: 400 });
      }
      return Response.json({
        servers: [{ slug: "firm", title: "Firm" }],
        server: "firm",
        requests: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            subject: "Lease review",
            status: "new",
            createdAt: "2026-01-03T00:00:00Z",
          },
        ],
        nextCursor: null,
        statusCounts: { new: 1, in_progress: 0, waiting: 0, done: 0 },
      });
    },
  });
  const platform = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/desktop/client-mcp/access")
        return new Response(null, { status: 404 });
      credentials.push(request.headers.get("authorization") ?? "");
      const mode = new URL(request.url).searchParams.get("access");
      if (mode === "tools" && enabled)
        return Response.json({
          token: "tools-only",
          origin: portal.url.origin,
        });
      if (mode !== "inbox" && mode !== "tools")
        return new Response(null, { status: 400 });
      return enabled
        ? Response.json({ token: "limited", origin: portal.url.origin })
        : new Response(null, { status: 403 });
    },
  });
  const previous = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await writeEigenweltConnection(config, {
      platformURL: platform.url.origin,
      platformToken: "desktop",
      account: {
        userId: "lawyer",
        orgId: "firm",
        orgName: "Firm",
        userName: "Lawyer",
        userEmail: null,
      },
    });
    server = await startServer(config);
    const url = new URL(
      "/client-requests?org=firm&user=lawyer&search=Lease",
      "http://127.0.0.1:" + server.port,
    );
    const headers = {
      authorization: "Bearer fixture",
      "x-legalwork-host-token": "host",
    };
    const guest = await fetch(url, {
      headers: { authorization: "Bearer fixture" },
    });
    expect([401, 403]).toContain(guest.status);
    const differentFirm = new URL(url);
    differentFirm.searchParams.set("org", "other");
    expect((await fetch(differentFirm, { headers })).status).toBe(403);
    expect(credentials).toEqual([]);
    const success = await fetch(url, { headers });
    expect(success.status).toBe(200);
    const page = await success.json();
    expect(page.origin).toBe(portal.url.origin);
    expect(page.requests[0].subject).toBe("Lease review");
    expect(page).not.toHaveProperty("token");
    expect(credentials).toEqual(["Bearer desktop", "Bearer limited"]);
    const managedConfig = async (id: string) =>
      JSON.parse(await buildLegalworkRuntimeConfig(config, id)).mcp.servers[
        firmMcpName
      ];
    expect(await managedConfig("one")).toBeUndefined();
    const account = {
      userId: "lawyer",
      orgId: "firm",
      orgName: "Firm",
      userName: "Lawyer",
      userEmail: null,
    };
    await writeEigenweltConnection(config, {
      account,
      platformToken: "desktop",
      platformURL: platform.url.origin,
      entitlements: parseEigenweltEntitlements({ features: ["client_mcp"] }),
    });
    const first = await managedConfig("one");
    expect(first).toEqual(await managedConfig("two"));
    expect(first.url).toBe(
      "http://127.0.0.1:" + server.port + "/firm-client-mcp",
    );
    expect(first.headers.Authorization).not.toBe("Bearer desktop");
    const display = (await listMcpDisplay(config, workspaces[0]!)).find(
      (item) => item.name === firmMcpName,
    );
    expect(display?.editable).toBe(false);
    expect(JSON.stringify(display)).not.toContain(first.headers.Authorization);
    await expect(
      setMcpEnabled(config, "one", firmMcpName, false),
    ).rejects.toThrow("Your firm manages");
    const discover = (authorization: string) =>
      fetch(first.url, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await discover("Bearer fixture")).status).toBe(403);
    expect(credentials).toEqual(["Bearer desktop", "Bearer limited"]);
    const tools = await discover(first.headers.Authorization);
    expect(tools.status).toBe(200);
    expect((await tools.json()).result.tools).toEqual([]);
    expect(credentials.slice(-2)).toEqual([
      "Bearer desktop",
      "Bearer tools-only",
    ]);
    const requestUrl = new URL("/client-requests/firm/" + page.requests[0].id + "?org=firm&user=lawyer", url);
    const patch = (body: object) => fetch(requestUrl, {
      method: "PATCH", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await patch({ assignee: "colleague" })).status).toBe(200);
    expect((await patch({ assignee: null })).status).toBe(200);
    expect((await patch({ assignee: "" })).status).toBe(400);
    expect(assignmentWrites).toEqual([{ assignee: "colleague" }, { assignee: null }]);
    enabled = false;
    expect((await discover(first.headers.Authorization)).status).toBe(403);
    expect((await fetch(url, { headers })).status).toBe(403);
    expect(credentials.slice(-2)).toEqual(["Bearer desktop", "Bearer desktop"]);
    await writeEigenweltConnection(config, {
      account,
      entitlements: parseEigenweltEntitlements({ features: [] }),
    });
    expect(await managedConfig("two")).toBeUndefined();
    expect((await discover(first.headers.Authorization)).status).toBe(403);
  } finally {
    await server?.stop();
    await closeEigenweltConnectionForTests(config);
    portal.stop(true);
    platform.stop(true);
    if (previous === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
    else process.env.EIGENWELT_PLATFORM_URL = previous;
    await rm(root, { recursive: true, force: true });
  }
});
