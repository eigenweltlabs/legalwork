import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWordAddinFiles, WORD_ADDIN_DOWNLOAD_FILE } from "./word-addin-download.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

const content: Record<string, Buffer> = { "taskpane.html": Buffer.from("<html>pane</html>"), "assets/taskpane-abc.js": Buffer.from("console.log('pane')") };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const plan = (files = content, baseUrl = "https://downloads.example.test/addin/k1") => ({ version: 1, baseUrl,
  files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length }])) });

async function bundle(value: object) {
  const root = await mkdtemp(join(tmpdir(), "word-addin-download-"));
  roots.push(root);
  const bundled = join(root, "word-addin-dist");
  await mkdir(bundled);
  await writeFile(join(bundled, WORD_ADDIN_DOWNLOAD_FILE), JSON.stringify(value));
  return { bundled, data: join(root, "data") };
}

function server(overrides: Record<string, Buffer> = {}) {
  const requested: string[] = [];
  const download = async (url: string) => {
    requested.push(url);
    const name = decodeURIComponent(new URL(url).pathname.replace("/addin/k1/", ""));
    const body = overrides[name] ?? content[name];
    return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
  };
  return { requested, download };
}

describe("Word add-in fetched the first time Word opens it", () => {
  test("downloads every file once into a per-plan folder and reuses it", async () => {
    const { bundled, data } = await bundle(plan());
    const first = server();
    const directory = await ensureWordAddinFiles(bundled, { dataDirectory: data, download: first.download });
    expect(first.requested.sort()).toEqual(["https://downloads.example.test/addin/k1/assets/taskpane-abc.js", "https://downloads.example.test/addin/k1/taskpane.html"]);
    expect(await readFile(join(directory, "assets", "taskpane-abc.js"), "utf8")).toBe("console.log('pane')");
    const second = server();
    expect(await ensureWordAddinFiles(bundled, { dataDirectory: data, download: second.download })).toBe(directory);
    expect(second.requested).toEqual([]);
  });

  test("a file that does not match its pin is never published", async () => {
    const { bundled, data } = await bundle(plan());
    await expect(ensureWordAddinFiles(bundled, { dataDirectory: data, download: server({ "taskpane.html": Buffer.from("<html>evil</html>") }).download }))
      .rejects.toThrow("Word add-in file");
  });

  test("names that leave the folder and plain HTTP hosts are refused", async () => {
    for (const value of [
      plan({ "../escape.js": Buffer.from("x") }),
      plan(content, "http://downloads.example.test/addin/k1"),
    ]) {
      const { bundled, data } = await bundle(value);
      await expect(ensureWordAddinFiles(bundled, { dataDirectory: data, download: server().download })).rejects.toThrow();
    }
  });
});
