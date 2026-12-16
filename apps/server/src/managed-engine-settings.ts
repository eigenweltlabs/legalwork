import { Config } from "@opencode/schema/config";
import { Schema } from "effect";
import { z } from "zod";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

const entry = z.object({ directory: z.string(), contentPath: z.string().optional(), previousPath: z.string().optional(), configuration: z.unknown(),
  providerActivation: z.record(z.string(), z.enum(["allow", "deny"])),
  providerModelSelection: z.record(z.string(), z.array(z.string())).optional(),
  projectPermissionApprovals: z.array(z.object({ id: z.string(), action: z.string(), resources: z.array(z.string()), createdAt: z.number(), updatedAt: z.number().optional() }).strict()),
});
export const managedSettingsFileSchema = z.object({ version: z.literal(2), workspaces: z.record(z.string(), entry), sharedConfiguration: z.unknown() });
export type ManagedSettingsFile = z.infer<typeof managedSettingsFileSchema>;
export class ManagedSettingsWorkspaceMissingError extends Error {}
export const managedSettingsRpc = {
  id: "legalwork.managed-settings",
  methods: { refresh: { input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", properties: { refreshed: { type: "boolean" } }, required: ["refreshed"], additionalProperties: false } },
    permissionScope: { input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", properties: { version: { type: "integer", const: 2 }, directory: { type: "string" }, remembered: { type: "string", const: "legalwork-project" } }, required: ["version", "directory", "remembered"], additionalProperties: false } },
  }, events: {},
} satisfies import("@opencode/schema/rpc").PortableDefinition;

type ParsedSettingsFile = {
  version: string;
  file: ManagedSettingsFile;
  /** Real paths of the registered project folders, resolved once per file version. */
  roots: Map<string, Promise<string>>;
  sharedConfiguration?: Config.Info;
};

const PARSED = Symbol.for("legalwork.managed-settings.parsed.v1");

function parsedFiles(): Map<string, ParsedSettingsFile> {
  const existing: unknown = Reflect.get(globalThis, PARSED);
  if (existing instanceof Map) return existing;
  const created = new Map<string, ParsedSettingsFile>();
  Reflect.set(globalThis, PARSED, created);
  return created;
}

/**
 * The settings file, parsed once per file version and shared by every project
 * of the engine process. The server replaces the file on every change (new
 * inode, size or modification time), so a changed file is read again.
 */
async function parsedSettingsFile(path: string): Promise<ParsedSettingsFile> {
  const info = await stat(path);
  const version = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const cached = parsedFiles().get(path);
  if (cached?.version === version) return cached;
  const file = managedSettingsFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const parsed: ParsedSettingsFile = { version, file, roots: new Map() };
  parsedFiles().set(path, parsed);
  return parsed;
}

export async function readManagedEngineSettings(path: string, directory: string) {
  const parsed = await parsedSettingsFile(path);
  const actual = await realpath(directory).catch(() => resolve(directory));
  const rootOf = (candidate: string) => {
    let root = parsed.roots.get(candidate);
    if (!root) { root = realpath(candidate).catch(() => resolve(candidate)); parsed.roots.set(candidate, root); }
    return root;
  };
  const candidates = Object.entries(parsed.file.workspaces);
  const roots = await Promise.all(candidates.map(([, candidate]) => rootOf(candidate.directory)));
  let selected: z.infer<typeof entry> | undefined, id = "", selectedLength = -1;
  for (const [index, [key, candidate]] of candidates.entries()) {
    const root = roots[index] ?? resolve(candidate.directory);
    const path = relative(root, actual);
    if (path === ".." || path.startsWith("../") || path.startsWith("..\\") || isAbsolute(path) || root.length <= selectedLength) continue;
    selected = candidate; id = key; selectedLength = root.length;
  }
  if (!selected) throw new ManagedSettingsWorkspaceMissingError("This engine location is not registered with LegalWork. Register the project before loading managed capabilities.");
  parsed.sharedConfiguration ??= Schema.decodeUnknownSync(Config.Info)(parsed.file.sharedConfiguration, { onExcessProperty: "error" });
  return { ...selected, id, configuration: Schema.decodeUnknownSync(Config.Info)(selected.configuration, { onExcessProperty: "error" }),
    sharedConfiguration: parsed.sharedConfiguration };
}
export type ManagedEngineSettings = Awaited<ReturnType<typeof readManagedEngineSettings>>;

/** The project an engine folder belongs to, or nothing when the engine was started without the file or does not list the folder. */
export async function managedSettingsProjectId(path: unknown, directory: string): Promise<string | undefined> {
  if (typeof path !== "string") return undefined;
  try { return (await readManagedEngineSettings(path, directory)).id; }
  catch (error) { if (error instanceof ManagedSettingsWorkspaceMissingError) return undefined; throw error; }
}
