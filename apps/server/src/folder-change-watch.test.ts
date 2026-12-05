import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { releaseWatchedFolders, watchListedFolder, watchedFolders } from "./folder-change-watch.js";

const roots: string[] = [];
afterEach(async () => {
  releaseWatchedFolders(roots);
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function folder() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-folder-watch-"));
  roots.push(root);
  return root;
}

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  return check();
};

test("a listed folder announces a new file once, however many writes it takes", async () => {
  const root = await folder();
  let changes = 0;
  watchListedFolder(root, () => { changes += 1; });
  await writeFile(join(root, "a.txt"), "one");
  await writeFile(join(root, "a.txt"), "two");
  await writeFile(join(root, "b.txt"), "three");
  expect(await until(() => changes > 0)).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(changes).toBe(1);
});

test("listing a folder again keeps one watcher, and only the most recent folders stay watched", async () => {
  const root = await folder();
  const paths = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
    const path = join(root, `f${index}`);
    await mkdir(path);
    return path;
  }));
  for (const path of paths) watchListedFolder(path, () => {});
  watchListedFolder(paths[2]!, () => {});
  const watched = watchedFolders().filter(path => path.startsWith(root));
  expect(watched).toHaveLength(8);
  expect(watched.at(-1)).toBe(paths[2]!);
  expect(watched).not.toContain(paths[0]!);
  expect(watched).not.toContain(paths[1]!);
});

test("a folder that is about to move or be deleted stops being watched, with everything below it", async () => {
  const root = await folder();
  const inner = join(root, "inner");
  await mkdir(inner);
  watchListedFolder(root, () => {});
  watchListedFolder(inner, () => {});
  releaseWatchedFolders([inner]);
  expect(watchedFolders()).toContain(root);
  expect(watchedFolders()).not.toContain(inner);
  releaseWatchedFolders([root]);
  expect(watchedFolders().filter(path => path.startsWith(root))).toEqual([]);
});

test("a folder that cannot be watched is skipped", () => {
  watchListedFolder(join(tmpdir(), "legalwork-folder-watch-missing", "nope"), () => {});
  expect(watchedFolders().some(path => path.includes("legalwork-folder-watch-missing"))).toBe(false);
});
