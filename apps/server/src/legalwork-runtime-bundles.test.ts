import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { COMBINED_PLUGIN_IMPLEMENTATION, COMBINED_PLUGIN_PREFIX } from "./combined-plugin-layout.js";
import { writeLegalworkRuntimeConfigFile } from "./legalwork-runtime-config.js";
import { closeRuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import type { ServerConfig } from "./types.js";

test("rebuilding settings never rewrites immutable plugin entries or publishes partial concurrent bundles", async () => {
  const root = await mkdtemp(join(import.meta.dir, "../../../.legalwork/scratch/native-bundle-identity-"));
  const previousDb = process.env.LEGALWORK_RUNTIME_DB;
  process.env.LEGALWORK_RUNTIME_DB = join(root, "private", "runtime.sqlite");
  const directory = join(root, "matter"); await mkdir(directory);
  const config: ServerConfig = { host: "127.0.0.1", port: 0, configPath: join(root, "private", "server.json"), token: "fixture", hostToken: "fixture-host", workspaces: [{ id: "matter", name: "Matter", path: directory, preset: "starter", workspaceType: "local" }], authorizedRoots: [directory], approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
  try {
    await writeLegalworkRuntimeConfigFile(config, "matter");
    const bundles = join(root, "private", "bundled-plugins");
    // Every staged plugin module: the combined plugins' entry modules and shared implementation (combined-plugin-layout.ts) and any separate bundle.
    const entries = (await readdir(bundles, { recursive: true })).filter(name => name.endsWith(".js")).map(name => join(bundles, name));
    expect(entries.filter(path => path.endsWith("index.js")).length).toBeGreaterThanOrEqual(6);
    // The combined tree is content-addressed over every file, the implementation and its chunks included: the entry
    // modules import the implementation through a computed URL the engine does not watch, so changed code needs a new path.
    const implementation = entries.find(path => basename(dirname(path)) === COMBINED_PLUGIN_IMPLEMENTATION);
    if (!implementation) throw new Error("Missing combined implementation");
    const tree = dirname(dirname(implementation));
    const names = (await readdir(tree)).filter(name => name.startsWith(COMBINED_PLUGIN_PREFIX)).sort();
    const hash = createHash("sha256");
    for (const name of names) hash.update(name).update("\0").update(createHash("sha256").update(await readFile(join(tree, name, "index.js"))).digest("hex")).update("\0");
    expect(basename(tree)).toBe(hash.digest("hex"));
    const before = await Promise.all(entries.map(path => stat(path)));
    await Promise.all([writeLegalworkRuntimeConfigFile(config, "matter"), writeLegalworkRuntimeConfigFile(config, "matter")]);
    const after = await Promise.all(entries.map(path => stat(path)));
    expect(after.map(file => ({ ino: file.ino, mtime: file.mtimeMs, size: file.size }))).toEqual(before.map(file => ({ ino: file.ino, mtime: file.mtimeMs, size: file.size })));
    const first = entries[0]; if (!first) throw new Error("Missing native bundle fixture");
    await writeFile(first, "Corrupted immutable plugin");
    await expect(writeLegalworkRuntimeConfigFile(config, "matter")).rejects.toThrow("immutable LegalWork plugin bundle");
  } finally {
    await closeRuntimeOpencodeConfig(config);
    if (previousDb === undefined) delete process.env.LEGALWORK_RUNTIME_DB; else process.env.LEGALWORK_RUNTIME_DB = previousDb;
    await rm(root, { recursive: true, force: true });
  }
});
