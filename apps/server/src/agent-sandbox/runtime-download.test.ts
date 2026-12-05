import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateRuntimeFiles, RUNTIME_DOWNLOAD_FILE, runtimeDownloadUrlAllowed } from "./runtime-download.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

const content: Record<string, Buffer> = {
  "qemu-system-x86_64.exe": Buffer.from("qemu executable"),
  kernel: Buffer.from("guest kernel"),
  "initrd.gz": Buffer.alloc(4096, 7),
};
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const files = Object.fromEntries(Object.entries(content).map(([name, bytes]) => [name, sha(bytes)]));
const manifestRaw = JSON.stringify({ version: 1, architecture: "x86_64", files });

async function bundle(plan: object | null) {
  const root = await mkdtemp(join(tmpdir(), "sandbox-download-"));
  roots.push(root);
  const bundled = join(root, "agent-sandbox");
  await mkdir(bundled);
  await writeFile(join(bundled, "manifest.json"), manifestRaw);
  if (plan) await writeFile(join(bundled, RUNTIME_DOWNLOAD_FILE), JSON.stringify(plan));
  return { root, bundled, data: join(root, "data") };
}

const plan = { version: 1, baseUrl: "https://downloads.example.test/sandbox/abc", bytes: Object.fromEntries(Object.entries(content).map(([name, bytes]) => [name, bytes.length])) };

function server(overrides: Record<string, Buffer> = {}) {
  const requested: string[] = [];
  const download = async (url: string) => {
    requested.push(url);
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    const body = overrides[name] ?? content[name];
    return body ? new Response(new Uint8Array(body), { headers: { "content-length": String(body.length) } }) : new Response("missing", { status: 404 });
  };
  return { requested, download };
}

describe("protected runtime fetched on first use", () => {
  test("a shipped runtime is used in place without any download", async () => {
    const { bundled, data } = await bundle(plan);
    for (const [name, bytes] of Object.entries(content)) await writeFile(join(bundled, name), bytes);
    const { requested, download } = server();
    expect(await locateRuntimeFiles(bundled, manifestRaw, files, { dataDirectory: data, download })).toBe(bundled);
    expect(requested).toEqual([]);
  });

  test("a missing runtime is downloaded once, verified, and reused", async () => {
    const { bundled, data } = await bundle(plan);
    const first = server();
    const directory = await locateRuntimeFiles(bundled, manifestRaw, files, { dataDirectory: data, download: first.download });
    expect(directory).toBe(join(data, "agent-sandbox", sha(Buffer.from(manifestRaw)).slice(0, 16)));
    expect(first.requested.sort()).toEqual(Object.keys(content).map((name) => `https://downloads.example.test/sandbox/abc/${name}`).sort());
    for (const [name, bytes] of Object.entries(content)) expect((await readFile(join(directory, name))).equals(bytes)).toBe(true);
    const second = server();
    expect(await locateRuntimeFiles(bundled, manifestRaw, files, { dataDirectory: data, download: second.download })).toBe(directory);
    expect(second.requested).toEqual([]);
  });

  test("a file that does not match its pinned hash is never published", async () => {
    const { bundled, data } = await bundle(plan);
    const { download } = server({ kernel: Buffer.from("guest kernal") });
    await expect(locateRuntimeFiles(bundled, manifestRaw, files, { dataDirectory: data, download })).rejects.toThrow("protected runtime file checksum mismatch");
    const directory = join(data, "agent-sandbox", sha(Buffer.from(manifestRaw)).slice(0, 16));
    expect((await readdir(directory)).filter((name) => name.startsWith("kernel"))).toEqual([]);
  });

  test("an installation without the runtime or a download plan stays blocked", async () => {
    const { bundled, data } = await bundle(null);
    await expect(locateRuntimeFiles(bundled, manifestRaw, files, { dataDirectory: data, download: server().download })).rejects.toThrow("The bundled protected runtime is missing");
  });

  test("only HTTPS, or HTTP to this computer, may serve the runtime", async () => {
    expect(runtimeDownloadUrlAllowed(new URL("https://downloads.example.test/x/"))).toBe(true);
    expect(runtimeDownloadUrlAllowed(new URL("http://127.0.0.1:8765/x/"))).toBe(true);
    expect(runtimeDownloadUrlAllowed(new URL("http://downloads.example.test/x/"))).toBe(false);
    const { bundled, data } = await bundle({ ...plan, baseUrl: "http://downloads.example.test/sandbox/abc" });
    await expect(locateRuntimeFiles(bundled, manifestRaw, files, { dataDirectory: data, download: server().download })).rejects.toThrow("not allowed");
  });
});
