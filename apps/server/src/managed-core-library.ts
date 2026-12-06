import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { coreSkillContents } from "./core-skills-lazy.js";
import { runtimeStorageDir } from "./runtime-opencode-config-store.js";
import { parseFrontmatter } from "./frontmatter.js";
import { Config } from "@opencode/schema/config";
import { Schema } from "effect";
import { ensureCoreOpencodeFiles } from "./workspace-init.js";
import type { ServerConfig } from "./types.js";
import { rememberCoreManifest } from "./core-bundle.js";
import { CORE_LIBRARY_FOLDER } from "./skill-index.js";

export function managedCoreLibraryRoot(config: ServerConfig) {
  // A project shared by the desktop and CLI must reference the same skill files.
  return join(runtimeStorageDir(config), CORE_LIBRARY_FOLDER);
}

/** App-owned bundled files have one private home. Project and personal files
 * remain untouched; ordinary native schemas retain agent and command semantics. */
export async function prepareManagedCoreLibrary(config: ServerConfig) {
  const root = managedCoreLibraryRoot(config);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await rememberCoreManifest(root);
  await ensureCoreOpencodeFiles(root);
}

export async function managedCoreConfiguration() {
  const agents: Record<string, unknown> = {}, commands: Record<string, unknown> = {};
  for (const file of (await coreSkillContents()).CORE_OPENCODE_FILES) {
    const match = /^\.opencode\/(agents|commands)\/(.+)\.md$/.exec(file.path);
    if (!match) continue;
    const parsed = parseFrontmatter(file.content);
    const value = match[1] === "agents" ? { ...parsed.data, system: parsed.body.trim() }
      : { ...parsed.data, template: parsed.body.trim() };
    (match[1] === "agents" ? agents : commands)[match[2]!] = value;
  }
  return { config: Schema.decodeUnknownSync(Config.Info)({ agents, commands }, { onExcessProperty: "error" }) };
}
