import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { StorageEntry } from "@legalwork/types/file-storage";

import type { IntakeClient } from "./eigenwelt-intake.js";
import { deleteRemoteProjectItem, listRemoteProjectItems, putRemoteProjectItem, type ProjectItemKind, type RemoteProjectItem } from "./eigenwelt-projects.js";
import { ApiError } from "./errors.js";
import { entry, pageEntries, type StorageAdapter, type WriteCondition } from "./file-storage/common.js";
import { REVIEW_SYNC_PREFIX } from "./project-review-sync.js";

/**
 * A note or review as this computer last listed it; its body (as the firm
 * keeps it) only when this round brought it. `sha256` is the firm's body,
 * `version` this computer's form of it: a review's documents are where
 * this computer has them.
 */
type Item = { path: string; kind: ProjectItemKind; key: string; body: string | null; sha256: string; version: string; size: number };

/** A review's document references between this computer's paths and the firm's portable ones (project-connections.ts). */
export type ReviewPaths = { toFirm(json: string): string; fromFirm(json: string): string };

/** The project's items as last listed, and the change number they are as of: a round asks only what changed since. */
export type ProjectItemsIndex = {
  read(): { seq: number; items: Omit<Item, "body">[] } | null;
  save(seq: number, items: Omit<Item, "body">[]): void;
  clear(): void;
  /** Told when the firm is behind the kept listing (an older backup restored): what was agreed no longer holds there. */
  rewound?(): void;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * A layout 2 project's notes and Tabular Reviews at the firm (`project_items`),
 * behind the StorageAdapter the notes and review sync already talk to. A note
 * is at its file name (the sync runs over `<home>/Notes`), a review at
 * `.legalwork/reviews/<key>` as review sync expects. An item's version is
 * the sha256 of its body; writes name the body they replace. With an
 * `index`, a round lists only what changed since the last one.
 */
export function projectItemsStorage(client: IntakeClient, projectId: string, index?: ProjectItemsIndex, reviewPaths?: () => Promise<ReviewPaths>): StorageAdapter {
  // Asked when the items are first listed: by then the round has the project's connections.
  let reviews: ReviewPaths | undefined;
  const here = (kind: ProjectItemKind, body: string) => kind === "review" && reviews ? reviews.fromFirm(body) : body;
  const atFirm = (kind: ProjectItemKind, body: string) => kind === "review" && reviews ? reviews.toFirm(body) : body;
  const locate = (path: string): { kind: ProjectItemKind; key: string } =>
    path.startsWith(`${REVIEW_SYNC_PREFIX}/`) ? { kind: "review", key: path.slice(REVIEW_SYNC_PREFIX.length + 1) } : { kind: "note", key: path };
  const pathOf = (kind: ProjectItemKind, key: string) => kind === "review" ? `${REVIEW_SYNC_PREFIX}/${key}` : key;
  /** Pages come in change order: an item changed while they were read comes again later, and the later one holds. */
  const apply = (live: Map<string, Item>, list: RemoteProjectItem[]) => {
    for (const item of list) {
      const path = pathOf(item.kind, item.key);
      if (item.deletedAt || item.body === null) live.delete(path.toLowerCase());
      else live.set(path.toLowerCase(), { path, kind: item.kind, key: item.key, body: item.body, sha256: sha256(item.body), version: sha256(here(item.kind, item.body)), size: Buffer.byteLength(item.body) });
    }
    return live;
  };
  const load = async () => {
    reviews = await reviewPaths?.();
    const kept = index?.read() ?? null;
    const changed = await listRemoteProjectItems(client, projectId, kept?.seq ?? 0);
    if (changed.reset && kept) index?.rewound?.();
    const live = new Map<string, Item>(kept && !changed.reset ? kept.items.map((item) => [item.path.toLowerCase(), { ...item, body: null }]) : []);
    apply(live, changed.items);
    index?.save(changed.seq, [...live.values()].map(({ body: _body, ...item }) => item));
    return live;
  };
  let listing: Promise<Map<string, Item>> | null = null;
  const items = () => listing ??= load();
  // The bodies of items unchanged since the last round are not here: listed whole once, when one is needed.
  let whole: Promise<Map<string, Item>> | null = null;
  const bodyOf = async (item: Item): Promise<string> => {
    const body = item.body ?? (await (whole ??= listRemoteProjectItems(client, projectId).then((list) => apply(new Map(), list.items)))).get(item.path.toLowerCase())?.body;
    if (typeof body !== "string") throw missing();
    return body;
  };
  const find = async (path: string) => (await items()).get(path.toLowerCase()) ?? null;
  const missing = () => new ApiError(404, "storage_not_found", "The item was not found.");
  const toEntry = (item: Item): StorageEntry => ({ ...entry(item.path, "file", item.size, null), version: item.version });
  /** The firm's sha256 of the body a version here names; one it never had stays as it is, and the firm refuses it as stale. */
  const firmSha = async (path: string, version: string) => {
    const current = await find(path);
    return current?.version === version ? current.sha256 : version;
  };
  const put = async (path: string, local: string, condition: WriteCondition) => {
    const current = await find(path);
    const ifSha256 = condition.version !== undefined ? await firmSha(path, condition.version) : condition.createOnly ? null : current?.sha256 ?? null;
    const { kind, key } = locate(path);
    const body = atFirm(kind, local);
    await putRemoteProjectItem(client, projectId, { kind, key, body, ifSha256 });
    (await items()).set(path.toLowerCase(), { path, kind, key, body, sha256: sha256(body), version: sha256(local), size: Buffer.byteLength(body) });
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
      return item && { size: item.size, version: item.version };
    },
    async read(path) {
      const item = await find(path);
      if (!item) throw missing();
      const data = Buffer.from(here(item.kind, await bodyOf(item)));
      return { size: data.byteLength, version: sha256(data.toString("utf8")), data };
    },
    async download(path, destination) {
      const item = await find(path);
      if (!item) throw missing();
      if (destination === undefined) throw new ApiError(400, "storage_destination_required", "Download needs a destination.");
      const body = here(item.kind, await bodyOf(item));
      await writeFile(destination, body, { flag: "wx" });
      return { size: Buffer.byteLength(body), version: sha256(body), sha256: sha256(body) };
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
      const version = condition?.version !== undefined ? await firmSha(path, condition.version) : (await find(path))?.sha256;
      if (version === undefined) return;
      const { kind, key } = locate(path);
      await deleteRemoteProjectItem(client, projectId, kind, key, version);
      (await items()).delete(path.toLowerCase());
    },
  };
}
