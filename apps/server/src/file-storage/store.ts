import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import type { StorageConnection, StorageInput, StorageSecretKey } from "@legalwork/types/file-storage";
import { storageInputSchema, storageSecretKeys } from "./schema.js";
import { isLegalStorageDrive } from "../legal-storage/native/mount.js";
import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";

const storedSchema = storageInputSchema.extend({
  id: z.string().uuid(),
  // The project where the connection was added. Connections are global; this
  // only keys its sign-in grant.
  workspaceId: z.string(),
  updatedAt: z.number(),
});
export type StoredStorage = z.infer<typeof storedSchema> & {
  team?: { orgId: string; version: number; installed: boolean };
  configuredSecrets?: StorageSecretKey[];
};
const pending = new Map<string, Promise<unknown>>();
const removedLocalConnection = z.object({ config: z.object({ kind: z.literal("local") }) });

export class StorageStore {
  readonly path: string;
  constructor(config: Pick<ServerConfig, "configPath">) {
    this.path =
      process.env.LEGALWORK_STORAGE_STORE ||
      join(
        config.configPath ? dirname(resolve(config.configPath)) : join(homedir(), ".config", "legalwork"),
        "file-storage.json",
      );
  }
  private async all(): Promise<StoredStorage[]> {
    try {
      const entries = z.array(z.unknown()).parse(JSON.parse(await readFile(this.path, "utf8")));
      // Ignore the removed provider when reading older configuration. The next
      // settings write removes its record without touching the source folder.
      const items = z.array(storedSchema).parse(entries.filter((item) => !removedLocalConnection.safeParse(item).success));
      // Records were once saved per project. Copies with the same id are one
      // connection: the newest wins and the next write drops the others.
      const byId = new Map<string, StoredStorage>();
      for (const item of items) {
        const seen = byId.get(item.id);
        if (!seen || item.updatedAt >= seen.updatedAt) byId.set(item.id, item);
      }
      return [...byId.values()];
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw new ApiError(500, "storage_configuration_unreadable", "The saved storage configuration could not be read.");
    }
  }
  /** Every saved connection, whichever project it was added in. */
  async list() {
    // Projects could each have a connection with the same name. Number later
    // ones so every project's sidebar and the agent can tell them apart.
    const names = new Set<string>();
    // Hide historical self-connections without changing the saved configuration.
    const visible = (await this.all()).filter(({ config }) => config.kind !== "drive" || !isLegalStorageDrive(config.place));
    return visible.map((item) => {
      let name = item.name;
      for (let count = 2; names.has(name.toLocaleLowerCase()); count++)
        name = `${item.name.slice(0, 100 - ` (${count})`.length)} (${count})`;
      names.add(name.toLocaleLowerCase());
      return name === item.name ? item : { ...item, name };
    });
  }
  async get(id: string) {
    const item = (await this.list()).find((item) => item.id === id);
    if (!item) throw new ApiError(404, "storage_not_found", "This storage connection was removed.");
    return item;
  }
  private async mutate(fn: (items: StoredStorage[]) => StoredStorage[]) {
    const operation = (pending.get(this.path) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const items = fn(await this.all());
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const tmp = `${this.path}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(items), { mode: 0o600 });
        await rename(tmp, this.path);
        await chmod(this.path, 0o600);
      });
    pending.set(this.path, operation);
    try {
      await operation;
    } finally {
      if (pending.get(this.path) === operation) pending.delete(this.path);
    }
  }
  /** `workspaceId` is the current project; an edited connection keeps the project it was added in. */
  async save(workspaceId: string, input: StorageInput, id?: string) {
    const connection = { ...input, workspaceId, id: id ?? randomUUID(), updatedAt: Date.now() };
    await this.mutate((items) => {
      const previous = id && items.find((item) => item.id === id);
      if (id && !previous) throw new ApiError(404, "storage_not_found", "Storage connection was removed.");
      if (previous) connection.workspaceId = previous.workspaceId;
      return id ? items.map((item) => (item.id === id ? connection : item)) : [...items, connection];
    });
    return publicConnection(connection);
  }
  async remove(id: string) {
    await this.get(id);
    await this.mutate((items) => items.filter((item) => item.id !== id));
  }
}

export function publicConnection(item: StoredStorage): StorageConnection {
  const { secrets, workspaceId: _workspaceId, ...publicFields } = item;
  const configuredSecrets: StorageSecretKey[] =
    item.configuredSecrets ?? storageSecretKeys.filter((key) => Boolean(secrets[key]));
  return { ...publicFields, configuredSecrets };
}

export function mergeStorageSecrets(input: StorageInput, previous?: StoredStorage): StorageInput {
  const secrets =
    previous?.config.kind === input.config.kind ? { ...previous.secrets, ...input.secrets } : input.secrets;
  return { ...input, secrets };
}
