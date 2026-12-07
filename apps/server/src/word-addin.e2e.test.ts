import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { connect, type ClientHttp2Session } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "./server.js";
import { serve } from "./serve-node.js";
import { loopbackPortCandidates } from "./loopback-ports.js";
import { buildWordAddinManifest, loadOfficeConnectionToken, WORD_ADDIN_MANIFEST_IDS } from "./word-addin.js";
import { WORD_ADDIN_SHELL_VERSION } from "./word-addin-shell.js";
import type { ServerConfig, WordAddinConfig } from "./types.js";

const stops: Array<() => void | Promise<void>> = [];
const roots: string[] = [];

afterEach(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

async function createTempRoot() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-word-addin-"));
  roots.push(root);
  return root;
}

async function createDistBundle(root: string) {
  const dist = join(root, "dist-word-addin");
  await mkdir(join(dist, "assets"), { recursive: true });
  await writeFile(join(dist, "taskpane.html"), "<!doctype html><html><body>LegalWork Word Pane</body></html>");
  await writeFile(join(dist, "assets", "taskpane-abc123.js"), "console.log('legalwork word addin');");
  // A secret OUTSIDE the dist dir that must never be reachable.
  await writeFile(join(root, "secret.txt"), "top-secret");
  return dist;
}

function baseConfig(root: string, wordAddin?: WordAddinConfig): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    token: "owt_test_client_token",
    hostToken: "host_test_token",
    configPath: join(root, "server.json"),
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [],
    authorizedRoots: [],
    readOnly: true,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "json",
    logRequests: false,
    wordAddin,
  };
}

async function startTestServer(config: ServerConfig) {
  const server = await startServer(config);
  stops.push(() => server.stop());
  return { server, baseUrl: `http://127.0.0.1:${server.port}` };
}

describe("word add-in hosting", () => {
  test("returns 404 when disabled", async () => {
    const root = await createTempRoot();
    const { baseUrl } = await startTestServer(baseConfig(root));

    const response = await fetch(`${baseUrl}/word-addin/bootstrap`);
    expect(response.status).toBe(404);
  });

  test("workspace sharing endpoints are retired even for the host", async () => {
    const root = await createTempRoot();
    const config = baseConfig(root);
    const { baseUrl } = await startTestServer(config);
    const headers = { "X-LegalWork-Host-Token": config.hostToken, "Content-Type": "application/json" };
    for (const method of ["GET", "POST", "DELETE"]) {
      const path = method === "DELETE" ? "/tokens/legacy" : "/tokens";
      expect((await fetch(`${baseUrl}${path}`, { method, headers,
        ...(method === "POST" ? { body: JSON.stringify({ scope: "viewer" }) } : {}),
      })).status).toBe(404);
    }
    const capabilities = await (await fetch(`${baseUrl}/capabilities`, { headers: { Authorization: `Bearer ${config.token}` } })).json();
    expect(capabilities.tokens).toEqual({ scoped: false, scopes: [] });
    expect((await fetch(`${baseUrl}/workspaces`, { headers: { Authorization: "Bearer owt_retired_viewer" } })).status).toBe(401);
    expect((await fetch(`${baseUrl}/workspaces`, { headers: { Authorization: `Bearer ${config.token}` } })).status).toBe(200);
  });

  test("retired messaging endpoints cannot be used even with host credentials", async () => {
    const root = await createTempRoot();
    const config = baseConfig(root);
    const { baseUrl } = await startTestServer(config);
    const headers = { "X-LegalWork-Host-Token": config.hostToken, Authorization: `Bearer ${config.token}` };
    for (const path of ["/opencode-router/health", "/opencode-router/identities/telegram", "/w/legacy/opencode-router/health"]) {
      expect((await fetch(`${baseUrl}${path}`, { headers })).status).toBe(404);
    }
    for (const path of ["/opencode-router/config/groups", "/opencode-router/identities/slack", "/opencode-router/send"]) {
      expect((await fetch(`${baseUrl}${path}`, { method: "POST", headers })).status).toBe(404);
    }
  });

  test("anonymous bootstrap contains no reusable credentials", async () => {
    const root = await createTempRoot();
    const dist = await createDistBundle(root);
    const { baseUrl } = await startTestServer(
      baseConfig(root, {
        enabled: true,
        port: 45999,
        distPath: dist,
        certPath: join(root, "missing.crt"),
        keyPath: join(root, "missing.key"),
      }),
    );

    const response = await fetch(`${baseUrl}/word-addin/bootstrap`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.token).toBeUndefined();
    expect(body.hostToken).toBeUndefined();
    expect(body.connectionToken).toBeUndefined();
    expect(response.headers.get("access-control-allow-origin")).toBeNull();

    // Regular API responses keep their CORS behavior.
    const api = await fetch(`${baseUrl}/capabilities`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(api.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("serves shell, redirector, bundle, and assets with the right cache headers", async () => {
    const root = await createTempRoot();
    const dist = await createDistBundle(root);
    const { baseUrl } = await startTestServer(
      baseConfig(root, {
        enabled: true,
        port: 45999,
        distPath: dist,
        certPath: join(root, "missing.crt"),
        keyPath: join(root, "missing.key"),
      }),
    );

    // The manifest URL serves the long-cached frozen redirector, not the
    // bundle: it must render from the webview cache while the server is
    // down (see word-addin-shell.ts).
    const entry = await fetch(`${baseUrl}/word-addin/taskpane.html`);
    expect(entry.status).toBe(200);
    expect(entry.headers.get("content-type")).toContain("text/html");
    expect(entry.headers.get("cache-control")).toBe("public, max-age=2592000");
    expect(await entry.text()).toContain("shell-v");

    // The versioned shell is immutable; older versions redirect to current.
    const shell = await fetch(`${baseUrl}/word-addin/shell-v${WORD_ADDIN_SHELL_VERSION}.html`);
    expect(shell.status).toBe(200);
    expect(shell.headers.get("cache-control")).toContain("immutable");
    expect(await shell.text()).toContain("Open LegalWork");
    const oldShell = await fetch(`${baseUrl}/word-addin/shell-v0.html`, { redirect: "manual" });
    expect(oldShell.status).toBe(302);
    expect(oldShell.headers.get("location")).toBe(`shell-v${WORD_ADDIN_SHELL_VERSION}.html`);

    // The real pane page stays no-store so app updates apply on every load.
    const app = await fetch(`${baseUrl}/word-addin/app.html`);
    expect(app.status).toBe(200);
    expect(app.headers.get("cache-control")).toBe("no-store");
    expect(await app.text()).toContain("LegalWork Word Pane");

    const asset = await fetch(`${baseUrl}/word-addin/assets/taskpane-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    const spaFallback = await fetch(`${baseUrl}/word-addin/some/deep/route`);
    expect(spaFallback.status).toBe(200);
    expect(await spaFallback.text()).toContain("LegalWork Word Pane");

    const missingAsset = await fetch(`${baseUrl}/word-addin/assets/nope.js`);
    expect(missingAsset.status).toBe(404);
  });

  test("connects the installed add-in without approval and limits its authority", async () => {
    const root = await createTempRoot();
    const config = baseConfig(root, { enabled: true, port: 0, certPath: join(root, "missing.crt"), keyPath: join(root, "missing.key") });
    config.approval.mode = "manual";
    let approvals = 0;
    config.requestHostApproval = async () => { approvals++; return "deny"; };
    config.pickDirectory = async () => "/test/office-folder";
    const launch = await loadOfficeConnectionToken(config.wordAddin?.keyPath);
    const { baseUrl } = await startTestServer(config);
    expect((await fetch(`${baseUrl}/word-addin/session`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${baseUrl}/word-addin/session`, { method: "POST", headers: { Authorization: "Bearer owt_retired_viewer" } })).status).toBe(401);
    const migrated = await fetch(`${baseUrl}/word-addin/session`, { method: "POST", headers: { Origin: baseUrl, Authorization: `Bearer ${config.token}` } });
    expect(migrated.status).toBe(200);
    const migratedSession = await migrated.json();
    const response = await fetch(`${baseUrl}/word-addin/session`, { method: "POST", headers: { Origin: baseUrl, "X-Legalwork-Office-Launch": launch } });
    expect(response.status).toBe(200);
    const session = await response.json();
    expect(session.token).toBe(migratedSession.token);
    expect(session.token).not.toBe(config.token);
    expect(session.token).not.toBe(config.hostToken);
    expect(session.token).not.toBe(launch);
    expect(approvals).toBe(0);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    const headers = { Authorization: `Bearer ${session.token}`, Origin: baseUrl };
    const who = await fetch(`${baseUrl}/whoami`, { headers });
    expect(who.status).toBe(200);
    expect((await who.json()).actor.scope).toBe("collaborator");
    expect((await fetch(`${baseUrl}/tokens`, { headers })).status).toBe(404);
    expect((await fetch(`${baseUrl}/env`, { headers })).status).toBe(401);
    const folder = await fetch(`${baseUrl}/workspaces/pick-folder`, { method: "POST", headers });
    expect(folder.status).toBe(200);
    expect(await folder.json()).toMatchObject({ path: "/test/office-folder" });
    expect((await fetch(`${baseUrl}/word-addin/pair`, { method: "POST" })).status).toBe(404);
  });

  test("rejects untrusted origins even with the installed credential", async () => {
    const root = await createTempRoot();
    const config = baseConfig(root, { enabled: true, port: 0, certPath: join(root, "missing.crt"), keyPath: join(root, "missing.key") });
    const launch = await loadOfficeConnectionToken(config.wordAddin?.keyPath);
    const { baseUrl } = await startTestServer(config);
    const response = await fetch(`${baseUrl}/word-addin/session`, { method: "POST", headers: { Origin: "https://evil.example", "X-Legalwork-Office-Launch": launch } });
    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("blocks path traversal out of the bundle directory", async () => {
    const root = await createTempRoot();
    const dist = await createDistBundle(root);
    const { baseUrl } = await startTestServer(
      baseConfig(root, {
        enabled: true,
        port: 45999,
        distPath: dist,
        certPath: join(root, "missing.crt"),
        keyPath: join(root, "missing.key"),
      }),
    );

    const encoded = await fetch(`${baseUrl}/word-addin/..%2Fsecret.txt`);
    expect(encoded.status).toBe(404);
    const doubleEncoded = await fetch(`${baseUrl}/word-addin/%2e%2e%2fsecret.txt`);
    expect(doubleEncoded.status).toBe(404);
  });

  test("serves files shared with the app renderer from app-dist, and only those", async () => {
    const root = await createTempRoot();
    const dist = await createDistBundle(root);
    const appDist = join(root, "app-dist");
    await mkdir(join(appDist, "assets"), { recursive: true });
    await writeFile(join(appDist, "assets", "chunk-shared.js"), "export const shared = 1;");
    await writeFile(join(appDist, "assets", "app-only.js"), "export const appOnly = 1;");
    await writeFile(join(dist, "app-dist-shared.json"), JSON.stringify({ version: 1, files: ["assets/chunk-shared.js", "../secret.txt"] }));
    const { baseUrl } = await startTestServer(
      baseConfig(root, {
        enabled: true,
        port: 45999,
        distPath: dist,
        certPath: join(root, "missing.crt"),
        keyPath: join(root, "missing.key"),
      }),
    );

    const shared = await fetch(`${baseUrl}/word-addin/assets/chunk-shared.js`);
    expect(shared.status).toBe(200);
    expect(shared.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await shared.text()).toBe("export const shared = 1;");
    // The add-in's own files still come from its bundle.
    expect(await (await fetch(`${baseUrl}/word-addin/assets/taskpane-abc123.js`)).text()).toBe("console.log('legalwork word addin');");
    // Not listed: never served from the app renderer.
    expect((await fetch(`${baseUrl}/word-addin/assets/app-only.js`)).status).toBe(404);
    // A listed path that escapes app-dist is still refused.
    expect((await fetch(`${baseUrl}/word-addin/..%2Fsecret.txt`)).status).toBe(404);
  });

  test("an installation without the pane fetches it once from its pinned plan, then serves it", async () => {
    const root = await createTempRoot();
    const dist = join(root, "word-addin-dist");
    await mkdir(dist, { recursive: true });
    const pane = "<!doctype html><html><body>Fetched pane</body></html>";
    const { createHash } = await import("node:crypto");
    const requests: string[] = [];
    const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      requests.push(new URL(request.url).pathname);
      return new URL(request.url).pathname === "/addin/k1/taskpane.html" ? new Response(pane) : new Response(null, { status: 404 });
    } });
    stops.push(() => host.stop(true));
    await writeFile(join(dist, "download.json"), JSON.stringify({ version: 1, baseUrl: `${host.url.origin}/addin/k1/`,
      files: { "taskpane.html": { sha256: createHash("sha256").update(pane).digest("hex"), bytes: Buffer.byteLength(pane) } } }));
    const previous = process.env.LEGALWORK_DATA_DIR;
    process.env.LEGALWORK_DATA_DIR = join(root, "data");
    stops.push(() => { if (previous === undefined) delete process.env.LEGALWORK_DATA_DIR; else process.env.LEGALWORK_DATA_DIR = previous; });
    const { baseUrl } = await startTestServer(baseConfig(root, { enabled: true, port: 45999, distPath: dist,
      certPath: join(root, "missing.crt"), keyPath: join(root, "missing.key") }));
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${baseUrl}/word-addin/app.html`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(pane);
    }
    expect(requests).toEqual(["/addin/k1/taskpane.html"]);
  });

  test("serves a manifest pointing at the HTTPS add-in origin", async () => {
    const root = await createTempRoot();
    const dist = await createDistBundle(root);
    const { baseUrl } = await startTestServer(
      baseConfig(root, {
        enabled: true,
        port: 45999,
        distPath: dist,
        certPath: join(root, "missing.crt"),
        keyPath: join(root, "missing.key"),
      }),
    );

    expect((await fetch(`${baseUrl}/word-addin/manifest.xml`)).status).toBe(401);
    const response = await fetch(`${baseUrl}/word-addin/manifest.xml`, { headers: { "X-Legalwork-Host-Token": "host_test_token" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    const xml = await response.text();
    expect(xml).toContain(`https://localhost:45999/word-addin/shell-v${WORD_ADDIN_SHELL_VERSION}.html#office_launch=`);
    expect(xml).toContain('xsi:type="TaskPaneApp"');
    expect(xml).toContain("<Host Name=\"Document\"/>");
  });

  test("reports a helpful error when the bundle is missing", async () => {
    const root = await createTempRoot();
    const { baseUrl } = await startTestServer(
      baseConfig(root, {
        enabled: true,
        port: 45999,
        distPath: join(root, "does-not-exist"),
        certPath: join(root, "missing.crt"),
        keyPath: join(root, "missing.key"),
      }),
    );

    // The shell chain works without the bundle (that is its whole point);
    // the bundle-backed page reports the actionable error.
    const shell = await fetch(`${baseUrl}/word-addin/taskpane.html`);
    expect(shell.status).toBe(200);

    const response = await fetch(`${baseUrl}/word-addin/app.html`);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe("word_addin_bundle_missing");
  });
});

describe("buildWordAddinManifest", () => {
  test("escapes the base URL and falls back to a valid version", () => {
    const xml = buildWordAddinManifest({ baseUrl: "https://localhost:47443/", version: "not-a-version" });
    expect(xml).toContain("<Version>1.0.0.0</Version>");
    expect(xml).toContain('SourceLocation DefaultValue="https://localhost:47443/word-addin/taskpane.html"');
    expect(xml).not.toContain("47443//word-addin");
  });

  test("declares all hosts under the multi-host id by default", () => {
    const xml = buildWordAddinManifest({ baseUrl: "https://localhost:47443" });
    expect(xml).toContain(`<Id>${WORD_ADDIN_MANIFEST_IDS.all}</Id>`);
    expect(xml).toContain('<Host Name="Document"/>');
    expect(xml).toContain('<Host Name="Workbook"/>');
    expect(xml).toContain('<Host Name="Presentation"/>');
  });

  test("single-host manifests carry only their host and a per-host id", () => {
    const cases = [
      { host: "word", name: "Document", xsiType: 'xsi:type="Document"' },
      { host: "excel", name: "Workbook", xsiType: 'xsi:type="Workbook"' },
      { host: "powerpoint", name: "Presentation", xsiType: 'xsi:type="Presentation"' },
    ] as const;
    for (const { host, name, xsiType } of cases) {
      const xml = buildWordAddinManifest({ baseUrl: "https://localhost:47443", host });
      expect(xml).toContain(`<Id>${WORD_ADDIN_MANIFEST_IDS[host]}</Id>`);
      expect(xml).toContain(`<Host Name="${name}"/>`);
      expect(xml).toContain(`<Host ${xsiType}>`);
      for (const other of cases) {
        if (other.host === host) continue;
        expect(xml).not.toContain(`<Host Name="${other.name}"/>`);
        expect(xml).not.toContain(`<Host ${other.xsiType}>`);
      }
    }
    // Office treats the manifest id as the add-in's identity — the per-host
    // ids must be distinct from each other and from the multi-host id.
    const ids = Object.values(WORD_ADDIN_MANIFEST_IDS);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("word add-in listener port", () => {
  test("moves along the user's own port sequence when another user's LegalWork holds the port", async () => {
    const root = await createTempRoot();
    const certPath = join(root, "localhost.crt"), keyPath = join(root, "localhost.key");
    const generated = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"]);
    expect(generated.exitCode).toBe(0);
    // Stands in for the first user's add-in listener on the shared loopback.
    const other = await serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("another user's LegalWork") });
    stops.push(() => other.stop());

    const config = baseConfig(root, { enabled: true, port: other.port, certPath, keyPath, distPath: await createDistBundle(root) });
    const { server } = await startTestServer(config);

    const candidates = loopbackPortCandidates("officeAddin", { current: other.port });
    expect(server.wordAddinPort).not.toBe(other.port);
    expect(candidates.slice(1)).toContain(server.wordAddinPort!);
    expect(config.wordAddin?.port).toBe(server.wordAddinPort!);
    const bootstrap = await fetch(`https://localhost:${server.wordAddinPort}/word-addin/bootstrap`, { tls: { rejectUnauthorized: false } });
    expect((await bootstrap.json()).wordAddinPort).toBe(server.wordAddinPort!);
  }, 15000);

  test("turns on and off in the running server without a restart", async () => {
    const root = await createTempRoot();
    const certPath = join(root, "localhost.crt"), keyPath = join(root, "localhost.key");
    expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"]).exitCode).toBe(0);
    const config = baseConfig(root);
    const { server, baseUrl } = await startTestServer(config);
    expect(server.wordAddinPort).toBeNull();
    const wordAddin = { enabled: true, port: loopbackPortCandidates("officeAddin")[0]!, certPath, keyPath, distPath: await createDistBundle(root) };
    const port = await server.setWordAddin(wordAddin);
    expect(port).toBe(config.wordAddin!.port);
    const bootstrap = await fetch(`https://localhost:${port}/word-addin/bootstrap`, { tls: { rejectUnauthorized: false } });
    expect((await bootstrap.json()).wordAddinPort).toBe(port!);
    const launch = await loadOfficeConnectionToken(keyPath);
    const session = await fetch(`${baseUrl}/word-addin/session`, { method: "POST", headers: { Origin: baseUrl, "X-Legalwork-Office-Launch": launch } });
    expect(session.status).toBe(200);

    expect(await server.setWordAddin({ ...wordAddin, enabled: false })).toBeNull();
    await expect(fetch(`https://localhost:${port}/word-addin/bootstrap`, { tls: { rejectUnauthorized: false } })).rejects.toThrow();
    expect((await fetch(`${baseUrl}/word-addin/session`, { method: "POST", headers: { Origin: baseUrl, "X-Legalwork-Office-Launch": launch } })).status).toBe(404);
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  }, 15000);

  test("the pane's connection is HTTP/2 and its credential and origin checks are unchanged", async () => {
    const root = await createTempRoot();
    const certPath = join(root, "localhost.crt"), keyPath = join(root, "localhost.key");
    const generated = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"]);
    expect(generated.exitCode).toBe(0);
    const config = baseConfig(root, { enabled: true, port: 0, certPath, keyPath, distPath: await createDistBundle(root) });
    const launch = await loadOfficeConnectionToken(keyPath);
    const { server } = await startTestServer(config);
    const origin = `https://localhost:${server.wordAddinPort}`;
    const session: ClientHttp2Session = connect(origin, { rejectUnauthorized: false });
    stops.push(() => { session.destroy(); });
    const h2 = (path: string, headers: Record<string, string>, method = "GET") => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const stream = session.request({ ":path": path, ":method": method, ...headers });
      let status = 0, body = "";
      stream.setEncoding("utf8");
      stream.on("response", (received) => { status = Number(received[":status"]); });
      stream.on("data", (chunk: string) => { body += chunk; });
      stream.on("end", () => resolve({ status, body }));
      stream.on("error", reject);
      stream.end();
    });

    const paired = await h2("/word-addin/session", { origin, "x-legalwork-office-launch": launch }, "POST");
    expect(paired.status).toBe(200);
    expect(session.alpnProtocol).toBe("h2");
    const { token } = JSON.parse(paired.body);
    // Same origin-bound credential as over HTTP/1.1.
    const http1 = await fetch(`${origin}/word-addin/session`, { method: "POST", headers: { Origin: origin, "X-Legalwork-Office-Launch": launch }, tls: { rejectUnauthorized: false } });
    expect((await http1.json()).token).toBe(token);
    expect((await h2("/whoami", { authorization: `Bearer ${token}`, origin })).status).toBe(200);
    // Foreign origins, a foreign authority and a missing credential stay refused.
    expect((await h2("/word-addin/session", { origin: "https://evil.example", "x-legalwork-office-launch": launch }, "POST")).status).toBe(403);
    expect((await h2("/whoami", { ":authority": "evil.example", authorization: `Bearer ${token}` })).status).toBe(403);
    expect((await h2("/whoami", { authorization: `Bearer ${token}`, origin: "https://evil.example" })).status).toBe(403);
    expect((await h2("/word-addin/session", { origin }, "POST")).status).toBe(401);
  }, 15000);
});
