import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { hashInWorker } from "./file-hash-worker.js";
import { LocalTree } from "./project-local-tree.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await rm(roots.pop() ?? "", { recursive: true, force: true });
});

async function folder() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-tree-"));
  roots.push(root);
  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  return { root, write };
}

const paths = async (tree: LocalTree, walk = false) => (await tree.entries(walk)).map((entry) => entry.path).sort();

describe("LocalTree", () => {
  test("walks once, then only looks at what the watcher reported", async () => {
    const { root, write } = await folder();
    await write("a.txt", "a");
    await write("Akte/b.txt", "b");
    await write(".legalwork/state.json", "{}");
    const tree = new LocalTree(root);
    expect(await paths(tree)).toEqual(["Akte/b.txt", "a.txt"]);

    // Not reported: not seen (until a walk).
    await write("unreported.txt", "u");
    await write("Akte/c.txt", "c");
    tree.changed("Akte/c.txt");
    expect(await paths(tree)).toEqual(["Akte/b.txt", "Akte/c.txt", "a.txt"]);
    expect(await paths(tree, true)).toEqual(["Akte/b.txt", "Akte/c.txt", "a.txt", "unreported.txt"]);
  });

  test("a folder renamed or removed takes everything below it along", async () => {
    const { root, write } = await folder();
    await write("Alt/1.txt", "1");
    await write("Alt/Sub/2.txt", "2");
    const tree = new LocalTree(root);
    await tree.entries();
    await rename(join(root, "Alt"), join(root, "Neu"));
    tree.changed("Alt");
    tree.changed("Neu");
    expect(await paths(tree)).toEqual(["Neu/1.txt", "Neu/Sub/2.txt"]);
    await rm(join(root, "Neu", "Sub"), { recursive: true });
    tree.changed("Neu\\Sub");
    expect(await paths(tree)).toEqual(["Neu/1.txt"]);
  });

  test("an event without a name, or a lost watcher, means a walk", async () => {
    const { root, write } = await folder();
    const tree = new LocalTree(root);
    await tree.entries();
    await write("x.txt", "x");
    tree.changed(null);
    expect(await paths(tree)).toEqual(["x.txt"]);
    await write("y.txt", "y");
    tree.lost();
    expect(await paths(tree)).toEqual(["x.txt", "y.txt"]);
  });

  test("keeps a file's hash while its size and time stay the same", async () => {
    const { root, write } = await folder();
    await write("a.txt", "a");
    const tree = new LocalTree(root);
    const [entry] = await tree.entries();
    tree.rememberHash(entry, "hash-a");
    expect(tree.knownHash(entry)).toBe("hash-a");
    expect(tree.knownHash({ ...entry, mtimeMs: entry.mtimeMs + 1 })).toBeUndefined();
  });

  test("recognises sync's own writes, and only while the file is as sync left it", async () => {
    const { root, write } = await folder();
    const tree = new LocalTree(root);
    await write("Neu/arrived.txt", "from the firm");
    tree.wrote("Neu/arrived.txt", await stat(join(root, "Neu/arrived.txt")));
    expect(await tree.ownWrite("Neu/arrived.txt")).toBe(true);
    // The folder sync made for it.
    expect(await tree.ownWrite("Neu")).toBe(true);
    await write("Neu/arrived.txt", "edited right after");
    expect(await tree.ownWrite("Neu/arrived.txt")).toBe(false);
    tree.wrote("gone.txt", null);
    expect(await tree.ownWrite("gone.txt")).toBe(true);
    await write("gone.txt", "back");
    expect(await tree.ownWrite("gone.txt")).toBe(false);
    expect(await tree.ownWrite("other.txt")).toBe(false);
  });
});

describe("hashInWorker", () => {
  test("hashes like the server does, in a worker, also many files at once", async () => {
    const { root, write } = await folder();
    const texts = Array.from({ length: 12 }, (_, i) => `file ${i} `.repeat(1000 * (i + 1)));
    await Promise.all(texts.map((text, i) => write(`${i}.txt`, text)));
    const hashes = await Promise.all(texts.map((_, i) => hashInWorker(join(root, `${i}.txt`))));
    expect(hashes).toEqual(texts.map((text) => createHash("sha256").update(text).digest("hex")));
    await expect(hashInWorker(join(root, "missing.txt"))).rejects.toThrow();
  });
});
