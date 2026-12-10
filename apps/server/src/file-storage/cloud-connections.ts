import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { StorageInput } from "@legalwork/types/file-storage";

import { ApiError } from "../errors.js";
import { hashFile, MAX_LOCAL_FILES, syncExcluded } from "../project-file-sync.js";
import { runtimeDbPath } from "../runtime-db.js";
import type { ServerConfig } from "../types.js";
import { withStorage } from "./service.js";

/**
 * A project's folder in connected storage (SharePoint, OneDrive, Google
 * Drive, WebDAV…) stays where it is: no copy of it is kept on this computer.
 * The agent reaches it through the connection, with the storage tools; a
 * computer that wants its files on disk uses the service's own sync app and
 * connects that folder instead (docs/projects-and-legal-storage.md §3).
 */
export type CloudFolderRef = { connectionId: string; path: string };
/** How this server reaches a connection's storage (routes/file-storage.ts registers it). */
export type CloudConnections = (connectionId: string) => Promise<StorageInput & { name: string; readOnly: boolean }>;

const openers = new Map<string, CloudConnections>();
export function registerCloudConnections(config: ServerConfig, open: CloudConnections): void {
  openers.set(runtimeDbPath(config), open);
}

/** The connection as this computer has it set up; refused when it has none of that id. */
export function openCloudConnection(config: ServerConfig, connectionId: string) {
  const open = openers.get(runtimeDbPath(config));
  if (!open) throw new ApiError(503, "cloud_connections_unavailable", "Connected storage is not available on this server.");
  return open(connectionId);
}

const clean = (path: string) => path.split("/").filter(Boolean).join("/").normalize("NFC");
const exists = (path: string) => stat(path).then(() => true, () => false);

/**
 * Copies what `target` lacks from a connected folder, by path, each file
 * through a hidden temporary one; a file already there with the same content
 * is skipped, one with other content is left as it is and counted. Hidden
 * and temporary files stay behind.
 */
export async function copyCloudFolder(config: ServerConfig, ref: CloudFolderRef, target: string): Promise<number> {
  const connection = await openCloudConnection(config, ref.connectionId);
  return withStorage(connection, async (adapter) => {
    let differing = 0, files = 0;
    const copy = async (from: string, to: string): Promise<void> => {
      let cursor: string | undefined;
      do {
        const page = await adapter.list(from, cursor);
        for (const item of page.entries) {
          const name = item.path.split("/").at(-1) ?? "";
          if (!name || name === "." || name === ".." || syncExcluded(name)) continue;
          const there = join(to, name);
          if (item.kind === "folder") {
            await copy(item.path, there);
            continue;
          }
          if (++files > MAX_LOCAL_FILES) throw new ApiError(413, "cloud_folder_too_large", `This folder holds more than ${MAX_LOCAL_FILES.toLocaleString("en")} files. Copy a folder inside it instead.`);
          await mkdir(to, { recursive: true });
          const temporary = join(to, `.${name}.${randomUUID()}.copying`);
          try {
            const received = await adapter.download(item.path, temporary);
            if (!await exists(there)) await rename(temporary, there);
            else if (await hashFile(there) !== received.sha256) differing += 1;
          } finally {
            await rm(temporary, { force: true });
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
    };
    await copy(clean(ref.path), target);
    return differing;
  });
}
