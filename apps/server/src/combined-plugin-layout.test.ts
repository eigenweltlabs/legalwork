import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { COMBINED_PLUGIN_ENTRIES, COMBINED_PLUGIN_IMPLEMENTATION, combinedPluginEntrySource, type CombinedPluginEntry } from "./combined-plugin-layout.js";

const COUNTER = "__legalworkImplementationFixtureEvaluations";

async function tree(root: string, hash: string) {
  await mkdir(join(root, COMBINED_PLUGIN_IMPLEMENTATION), { recursive: true });
  const exports = Object.values(COMBINED_PLUGIN_ENTRIES).map(name => `export const ${name} = { id: "fixture.${name}", setup() {} };`).join("\n");
  await writeFile(join(root, COMBINED_PLUGIN_IMPLEMENTATION, "index.js"), `globalThis.${COUNTER} = (globalThis.${COUNTER} ?? 0) + 1;\n${exports}\n`);
  for (const entry of Object.keys(COMBINED_PLUGIN_ENTRIES) as CombinedPluginEntry[]) {
    await mkdir(join(root, entry), { recursive: true });
    await writeFile(join(root, entry, "index.js"), combinedPluginEntrySource(entry, hash));
  }
}

test("each project's import of the entry modules reuses one evaluation of the implementation per engine process", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-plugin-implementation-"));
  const hash = `fixture${Date.now()}`;
  try {
    // A second copy at another path stands in for the engine importing the
    // modules again for another project without keeping the earlier ones.
    await tree(join(root, "first"), hash);
    await tree(join(root, "second"), hash);
    const plugins = new Map<string, { id: string }>();
    for (const [copy, project] of [["first", 1], ["first", 2], ["second", 3]] as const) {
      for (const [entry, name] of Object.entries(COMBINED_PLUGIN_ENTRIES)) {
        const module: { default: { id: string } } = await import(`${pathToFileURL(join(root, copy, entry, "index.js")).href}?project=${project}`);
        expect(module.default.id).toBe(`fixture.${name}`);
        const first = plugins.get(entry) ?? module.default;
        plugins.set(entry, first);
        expect(module.default).toBe(first);
      }
    }
    expect(Reflect.get(globalThis, COUNTER)).toBe(1);
    // Another build (another hash) is evaluated on its own.
    await tree(join(root, "next"), `${hash}-next`);
    await import(pathToFileURL(join(root, "next", "legalwork-plugins-common", "index.js")).href);
    expect(Reflect.get(globalThis, COUNTER)).toBe(2);
  } finally {
    Reflect.deleteProperty(globalThis, COUNTER);
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed implementation import is retried by the next project instead of being cached", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-plugin-implementation-failure-"));
  const hash = `failure${Date.now()}`;
  try {
    await mkdir(join(root, "broken", "legalwork-plugins-common"), { recursive: true });
    await writeFile(join(root, "broken", "legalwork-plugins-common", "index.js"), combinedPluginEntrySource("legalwork-plugins-common", hash));
    await expect(import(pathToFileURL(join(root, "broken", "legalwork-plugins-common", "index.js")).href)).rejects.toThrow();
    await tree(join(root, "fixed"), hash);
    const module: { default: { id: string } } = await import(pathToFileURL(join(root, "fixed", "legalwork-plugins-common", "index.js")).href);
    expect(module.default.id).toBe("fixture.common");
  } finally {
    Reflect.deleteProperty(globalThis, COUNTER);
    await rm(root, { recursive: true, force: true });
  }
});
