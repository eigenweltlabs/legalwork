import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { StorageEntry } from "@legalwork/types/file-storage";

import type { IntakeClient } from "./eigenwelt-intake.js";
import { deleteRemoteProjectItem, listRemoteProjectItems, putRemoteProjectItem, type ProjectItemKind } from "./eigenwelt-projects.js";
import { ApiError } from "./errors.js";
import { entry, pageEntries, type StorageAdapter, type WriteCondition } from "./file-storage/common.js";
import { REVIEW_SYNC_PREFIX } from "./project-review-sync.js";

type Item = { path: string; kind: ProjectItemKind; key: string; body: string; sha256: string };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * A layout 2 project's notes and Tabular Reviews at the firm (`project_items`),
 * behind the StorageAdapter the notes and review sync already talk to. A note
 * is at its file name (the sync runs over `<home>/Notes`), a review at
 * `.legalwork/reviews/<key>` as review sync expects. An item's version is
 * the sha256 of its body; writes name the body they replace.
 */
export function projectItemsStorage(client: IntakeClient, projectId: string): StorageAdapter {
  const locate = (path: string): { kind: ProjectItemKind; key: string } =>
    path.startsWith(`${REVIEW_SYNC_PREFIX}/`) ? { kind: "review", key: path.slice(REVIEW_SYNC_PREFIX.length + 1) } : { kind: "note", key: path };
  const pathOf = (kind: ProjectItemKind, key: string) => kind === "review" ? `${REVIEW_SYNC_PREFIX}/${key}` : key;
  // One listing per round, kept up to date with this round's own writes.
  let listing: Promise<Map<string, Item>> | null = null;
  // Pages come in change order: an item changed while they were read comes again later, and the later one holds.
  const items = () => listing ??= listRemoteProjectItems(client, projectId).then((list) => {
    const live = new Map<string, Item>();
    for (const item of list) {
      const path = pathOf(item.kind, item.key);
      if (item.deletedAt || item.body === null) live.delete(path.toLowerCase());
      else live.set(path.toLowerCase(), { path, kind: item.kind, key: item.key, body: item.body, sha256: sha256(item.body) });
    }
    return live;
  });
  const find = async (path: string) => (await items()).get(path.toLowerCase()) ?? null;
  const missing = () => new ApiError(404, "storage_not_found", "The item was not found.");
  const toEntry = (item: Item): StorageEntry => ({ ...entry(item.path, "file", Buffer.byteLength(item.body), null), version: item.sha256 });
  const put = async (path: string, body: string, condition: WriteCondition) => {
    const current = await find(path);
    const ifSha256 = condition.version ?? (condition.createOnly ? null : current?.sha256 ?? null);
    const { kind, key } = locate(path);
    await putRemoteProjectItem(client, projectId, { kind, key, body, ifSha256 });
    (await items()).set(path.toLowerCase(), { path, kind, key, body, sha256: sha256(body) });
  };

  return {
    async list(path, cursor) {
      const prefix = path ? `${path}/` : "";
      return pageEntries([...(await items()).values()].filter((item) => item.path.startsWith(prefix) && !item.path.slice(prefix.length).includes("/")).map(toEntry), cursor);
    },
    async listFiles(path) {
      const prefix = path ? `${path}/` : "";
      return { entries: [...(await items()).values()].filter((item) => item.path.startsWith(prefix)).map(toEntry) };
    },
    async stat(path) {
      const item = await find(path);
      return item && { size: Buffer.byteLength(item.body), version: item.sha256 };
    },
    async read(path) {
      const item = await find(path);
      if (!item) throw missing();
      const data = Buffer.from(item.body);
      return { size: data.byteLength, version: item.sha256, data };
    },
    async download(path, destination) {
      const item = await find(path);
      if (!item) throw missing();
      if (destination === undefined) throw new ApiError(400, "storage_destination_required", "Download needs a destination.");
      await writeFile(destination, item.body, { flag: "wx" });
      return { size: Buffer.byteLength(item.body), version: item.sha256, sha256: item.sha256 };
    },
    async write(path, data, _contentType, condition) {
      await put(path, data.toString("utf8"), condition);
    },
    async upload(path, source, _contentType, condition) {
      await put(path, await readFile(source, "utf8"), condition);
    },
    async mkdir() {
      // Items have no folders.
    },
    async deleteFile(path, condition) {
      const version = condition?.version ?? (await find(path))?.sha256;
      if (version === undefined) return;
      const { kind, key } = locate(path);
      await deleteRemoteProjectItem(client, projectId, kind, key, version);
      (await items()).delete(path.toLowerCase());
    },
  };
}
