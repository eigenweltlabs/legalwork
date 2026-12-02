import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { StorageOAuth, tokenBindings } from "./session.js";
import { oauthProviders, type OAuthProvider } from "./providers.js";
import { OAuthVault } from "./vault.js";
import { storageInputSchema } from "../schema.js";
import { createServer } from "node:net";
import { listenOnLoopback, loopbackPortCandidates } from "../../loopback-ports.js";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function setup() { const directory = await mkdtemp(join(tmpdir(), "storage-oauth-test-")); directories.push(directory); return join(directory, "oauth.vault"); }
test("vault encrypts tokens, rejects tampering and serializes updates", async () => {
  const path = await setup(); const vault = new OAuthVault(path);
  await Promise.all([vault.set("a", { accessToken: "private-access", refreshToken: "private-refresh", expiresAt: 123 }), vault.set("b", { accessToken: "b", refreshToken: "b", expiresAt: 123 })]);
  expect((await readFile(path)).includes(Buffer.from("private-access"))).toBe(false);
  // Windows reports synthetic mode bits; Unix permissions apply on POSIX hosts.
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await vault.get("a"))?.refreshToken).toBe("private-refresh");
  expect((await vault.get("b"))?.accessToken).toBe("b");
  await vault.set("a"); expect(await vault.get("a")).toBeUndefined();
  const tampered = await readFile(path);
  tampered[tampered.length - 1] = tampered.at(-1)! ^ 1;
  await writeFile(path, tampered);
  await expect(vault.get("b")).rejects.toThrow("Saved sign-ins could not be opened");
});
test("existing OAuth vault format remains readable when Nango entries are added", async () => {
  const path = await setup();
  const grant = { accessToken: "existing-access", refreshToken: "existing-refresh", expiresAt: 123 };
  const key = process.env.LEGALWORK_ENCRYPTION_KEY
    ? createHash("sha256").update(process.env.LEGALWORK_ENCRYPTION_KEY).digest() : randomBytes(32);
  if (!process.env.LEGALWORK_ENCRYPTION_KEY) await writeFile(`${path}.key`, key, { mode: 0o600 });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("legalwork-storage-oauth-v1"));
  const data = Buffer.concat([cipher.update(JSON.stringify({ existing: grant })), cipher.final()]);
  await writeFile(path, Buffer.concat([iv, cipher.getAuthTag(), data]));
  const vault = new OAuthVault(path);
  expect(await vault.get("existing")).toEqual(grant);
  await vault.setEntry("nango", z.array(z.string()), ["private-connection"]);
  expect(await vault.get("existing")).toEqual(grant);
  expect(await vault.getEntry("nango", z.array(z.string()))).toEqual(["private-connection"]);
});

test("configured encryption keys work before the storage directory exists", async () => {
  const path = join(await setup(), "nested", "oauth.vault");
  const priorKey = process.env.LEGALWORK_ENCRYPTION_KEY;
  process.env.LEGALWORK_ENCRYPTION_KEY = "test-only-encryption-key";
  try {
    const vault = new OAuthVault(path);
    await vault.ready();
    await vault.set("grant", { accessToken: "a", refreshToken: "r", expiresAt: 123 });
    expect((await vault.get("grant"))?.accessToken).toBe("a");
    await expect(stat(`${path}.key`)).rejects.toMatchObject({ code: "ENOENT" });
    process.env.LEGALWORK_ENCRYPTION_KEY = "wrong-key";
    await expect(vault.get("grant")).rejects.toMatchObject({ code: "storage_signin_unreadable" });
  } finally {
    if (priorKey === undefined) delete process.env.LEGALWORK_ENCRYPTION_KEY;
    else process.env.LEGALWORK_ENCRYPTION_KEY = priorKey;
  }
});
test("PKCE callback validates state, persists locally, and disconnect closes access", async () => {
  let exchanges = 0;
  const tokenServer = Bun.serve({ port: 0, fetch: async (request) => {
    exchanges++; const fields = await request.formData();
    expect(fields.get("code_verifier")?.toString().length).toBeGreaterThan(42);
    expect(fields.get("client_secret")).toBeNull();
    return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  } });
  const provider: OAuthProvider = { id: "test-oauth", name: "Test", rootHint: "", clientId: "public", authorizeUrl: "https://example.com/authorize", tokenUrl: `http://localhost:${tokenServer.port}/token`, scopes: () => ["files.read"], adapter: () => { throw new Error("unused"); } };
  oauthProviders.push(provider);
  const oauth = new StorageOAuth(await setup());
  const input = storageInputSchema.parse({ name: "Test", config: { kind: "oauth", provider: provider.id } });
  const key = oauth.key("workspace", "connection", input);
  try {
    const start = await oauth.start(key, input, async () => true);
    const auth = new URL(start.authUrl);
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: "wrong", code: "code" }).toString();
    expect((await fetch(callback)).status).toBe(400); expect(exchanges).toBe(0);
    callback.searchParams.set("state", auth.searchParams.get("state")!);
    expect((await fetch(callback)).status).toBe(200);
    expect(await oauth.status(key)).toEqual({ connected: true, pending: false });
    oauth.bind("workspace", "connection", input);
    expect(await tokenBindings.get(input)!()).toBe("access");
    await oauth.disconnect(key);
    await expect(tokenBindings.get(input)!()).rejects.toThrow("Sign in");
  } finally { await oauth.disconnect(key); tokenServer.stop(true); oauthProviders.splice(oauthProviders.indexOf(provider), 1); }
});
test("removed connection cannot accept an otherwise valid callback", async () => {
  const tokenServer = Bun.serve({ port: 0, fetch: () => Response.json({ access_token: "a", refresh_token: "r" }) });
  const provider: OAuthProvider = { id: "test-removed", name: "Test", rootHint: "", clientId: "public", authorizeUrl: "https://example.com/authorize", tokenUrl: `http://localhost:${tokenServer.port}`, scopes: () => [], adapter: () => { throw new Error("unused"); } };
  oauthProviders.push(provider); const oauth = new StorageOAuth(await setup());
  const input = storageInputSchema.parse({ name: "Test", config: { kind: "oauth", provider: provider.id } });
  const key = oauth.key("w", "c", input);
  try {
    const url = new URL((await oauth.start(key, input, async () => false)).authUrl);
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ code: "x", state: url.searchParams.get("state")! }).toString();
    expect((await fetch(callback)).status).toBe(400);
    expect((await oauth.status(key)).connected).toBe(false);
  } finally { await oauth.disconnect(key); tokenServer.stop(true); oauthProviders.splice(oauthProviders.indexOf(provider), 1); }
});

test("disconnect waits for an in-flight refresh and prevents grant resurrection", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tokenServer = Bun.serve({ port: 0, fetch: async () => {
    started.resolve(); await release.promise;
    return Response.json({ access_token: "refreshed", refresh_token: "rotated", expires_in: 3600 });
  } });
  const provider: OAuthProvider = { id: "test-refresh", name: "Test", rootHint: "", clientId: "public", authorizeUrl: "https://example.com/authorize", tokenUrl: `http://localhost:${tokenServer.port}`, scopes: () => [], adapter: () => { throw new Error("unused"); } };
  oauthProviders.push(provider);
  const oauth = new StorageOAuth(await setup());
  const input = storageInputSchema.parse({ name: "Test", config: { kind: "oauth", provider: provider.id } });
  const key = oauth.key("workspace", "connection", input);
  try {
    await oauth.vault.set(key, { accessToken: "expired", refreshToken: "old-refresh", expiresAt: 0 });
    oauth.bind("workspace", "connection", input);
    const refreshing = tokenBindings.get(input)!();
    await started.promise;
    const disconnecting = oauth.disconnect(key);
    release.resolve();
    await Promise.all([refreshing, disconnecting]);
    expect(await oauth.vault.get(key)).toBeUndefined();
    await expect(tokenBindings.get(input)!()).rejects.toThrow("Sign in");
  } finally { release.resolve(); await oauth.disconnect(key); tokenServer.stop(true); oauthProviders.splice(oauthProviders.indexOf(provider), 1); }
});
test("on a shared computer a sign-in moves past registered ports other people hold", async () => {
  const provider: OAuthProvider = { id: "test-registered-ports", name: "Test", rootHint: "", clientId: "public", authorizeUrl: "https://example.com/authorize", tokenUrl: "http://localhost:9/token", scopes: () => [], callbackPool: "dropboxSignIn", adapter: () => { throw new Error("unused"); } };
  oauthProviders.push(provider);
  const ports = loopbackPortCandidates("dropboxSignIn");
  const others = createServer();
  await listenOnLoopback(others, [ports[0]!]);
  const oauth = new StorageOAuth(await setup());
  const input = storageInputSchema.parse({ name: "Test", config: { kind: "oauth", provider: provider.id } });
  const key = oauth.key("workspace", "connection", input);
  try {
    const start = await oauth.start(key, input, async () => true);
    expect(new URL(start.authUrl).searchParams.get("redirect_uri")).toBe(`http://localhost:${ports[1]}/callback`);
  } finally {
    oauth.cancel(key); others.close(); oauthProviders.splice(oauthProviders.indexOf(provider), 1);
  }
});
