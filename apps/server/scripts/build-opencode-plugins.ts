import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMBINED_PLUGIN_CHUNK, COMBINED_PLUGIN_ENTRIES, COMBINED_PLUGIN_IMPLEMENTATION, COMBINED_PLUGIN_PREFIX, combinedPluginEntrySource, type CombinedPluginEntry } from "../src/opencode-plugins/plugin-implementation.js";

const server = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const pluginNames = [
  "legalwork-costs", "legalwork-managed-config", "legalwork-model-catalog", "legalwork-legalmemory", "legalwork-commands", "legalwork-project-admission", "legalwork-product-scope", "legalwork-sandbox", "legalwork-extensions-preview",
  "legalwork-capabilities-knowledge", "legalwork-legalmemory-knowledge", "legalwork-digest-tools", "legalwork-history-image-tools", "legalwork-tool-image-original-capture", "legalwork-tool-image-originals",
  "legalwork-anthropic-adaptive-thinking", "legalwork-anthropic-tool-schema", "legalwork-openai-tool-call-ids",
  "legalwork-word-tools", "legalwork-excel-tools", "legalwork-powerpoint-tools", "legalwork-benchmark-tools",
  "legalwork-skill-tools", "legalwork-storage-tools", "legalwork-task-tools", "legalwork-calendar-tools", "legalwork-support-tools",
  "legalwork-assistant-tools", "legalwork-draft-tools", "legalwork-scheduled-task-tools", "legalwork-project-tools", "legalwork-tool-output", "legalwork-tool-recovery",
  "legalwork-review-tools", "legalwork-org-policy-guard", "legalwork-wiki-tools",
];
const output = join(server, "dist", "opencode-plugins");
const external = ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"];
// tsc's loose modules and retired plugins must never survive an incremental build.
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const name of pluginNames) {
  const build = await Bun.build({
    entrypoints: [join(server, "src", "opencode-plugins", `${name}.ts`)],
    outdir: join(output, name), naming: "index.js", target: "node", format: "esm", external,
  });
  if (!build.success) throw new AggregateError(build.logs, `Could not build native plugin ${name}`);
}

// Combined engine plugins (plugin-implementation.ts): one shared implementation,
// minified because the engine parses it, its first-use chunks, and one small
// entry module per plugin; every file is <directory>/index.js.
const build = await Bun.build({
  entrypoints: [join(server, "src", "opencode-plugins", `${COMBINED_PLUGIN_IMPLEMENTATION}.ts`)],
  outdir: output, naming: { entry: `${COMBINED_PLUGIN_IMPLEMENTATION}/index.js`, chunk: `${COMBINED_PLUGIN_CHUNK}[hash]/index.js` },
  target: "node", format: "esm", splitting: true, minify: true, external,
});
if (!build.success) throw new AggregateError(build.logs, "Could not build the combined plugin implementation");
const hash = createHash("sha256");
const implementation = (await readdir(output)).filter(name => name === COMBINED_PLUGIN_IMPLEMENTATION || name.startsWith(COMBINED_PLUGIN_CHUNK)).sort();
for (const directory of implementation) hash.update(directory).update("\0").update(await readFile(join(output, directory, "index.js"))).update("\0");
const implementationHash = hash.digest("hex").slice(0, 32);
for (const entry of Object.keys(COMBINED_PLUGIN_ENTRIES) as CombinedPluginEntry[]) {
  if (!entry.startsWith(COMBINED_PLUGIN_PREFIX)) throw new Error(`Combined plugin ${entry} must start with ${COMBINED_PLUGIN_PREFIX}`);
  await mkdir(join(output, entry), { recursive: true });
  await writeFile(join(output, entry, "index.js"), combinedPluginEntrySource(entry, implementationHash));
}
console.log(`Built ${pluginNames.length} native plugin directories and ${Object.keys(COMBINED_PLUGIN_ENTRIES).length} combined plugins; the released engine supplies @opencode/plugin and effect.`);
