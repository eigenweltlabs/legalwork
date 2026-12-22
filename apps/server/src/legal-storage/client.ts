import { LEGALWORK_CLIENT_HEADERS } from "../eigenwelt-endpoints.js";
import { open } from "node:fs/promises";
import type {
  DmsAccess, DmsAuditEntry, DmsFile, DmsFileInfo, DmsFolder, DmsFolderInfo, DmsInherited, DmsLimitedFolder, DmsListing, DmsRecord, DmsRecordFolders, DmsRevision, DmsSharingInput, DmsTrashItem, DmsTree,
} from "@legalwork/types/legal-storage";
import { z } from "zod";

import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { intakeRequest, requireIntakeClient, type IntakeClient } from "../eigenwelt-intake.js";
import { hashSource, parsed, PROJECT_CHUNK_BYTES, PROJECT_MAX_FILE_BYTES } from "../eigenwelt-projects.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { ApiError } from "../errors.js";
import { receiveFile } from "../file-storage/common.js";
import { contentTypeOf } from "../file-storage/disk-drive.js";
import type { ServerConfig } from "../types.js";

/**
 * Legal storage, the firm's document management system, at the data service
 * under `/api/dms` (docs/projects-and-legal-storage.md §1, §6). Bytes move
 * as in projects: 8 MiB chunks keyed by the file's sha256, straight to and
 * from the firm's object store over links the service signs.
 */
export type LegalStorage = {
  list(parentId: string | null): Promise<DmsListing>;
  folder(id: string): Promise<DmsFolderInfo>;
  /** The live folders that name a client or matter, of those the caller may open. Stand-ins in tests may leave it out. */
  recordFolders?(record: DmsRecord): Promise<DmsRecordFolders>;
  /** `unique`: on a name conflict try "Name (2)", "Name (3)"… */
  createFolder(input: { parentId: string | null; name: string; unique?: boolean }): Promise<DmsFolder>;
  patchFolder(id: string, patch: { name?: string; parentId?: string | null; record?: DmsRecord | null }): Promise<DmsFolder>;
  /** Null when the caller no longer sees the folder after the change. */
  share(id: string, input: DmsSharingInput): Promise<DmsFolder | null>;
  deleteFolder(id: string): Promise<void>;
  restoreFolder(id: string): Promise<void>;
  tree(id: string): Promise<DmsTree>;
  access(id: string, userIds: string[]): Promise<DmsAccess>;
  file(id: string): Promise<DmsFileInfo>;
  /** A new file, or with `ifSha256` (the current revision's) a new revision of it. A conflict is a 409 `storage_conflict`. */
  upload(input: { folderId: string; name: string; source: string; ifSha256?: string }): Promise<DmsFile>;
  /** Into `target` (a new file); answers what arrived, for the caller to check. */
  download(fileId: string, target: string, revision?: number): Promise<{ size: number; sha256: string }>;
  patchFile(id: string, patch: { name?: string; folderId?: string }): Promise<DmsFile>;
  deleteFile(id: string, ifSha256?: string): Promise<void>;
  restoreFile(id: string): Promise<void>;
  restoreRevision(id: string, n: number): Promise<DmsRevision>;
  trash(): Promise<DmsTrashItem[]>;
  /** Who did what in a folder and everything in it, newest first, a page at a time (managers). Stand-ins in tests may leave it out. */
  audit?(id: string, cursor?: string): Promise<{ entries: DmsAuditEntry[]; nextCursor: string | null }>;
};

const role = z.enum(["viewer", "editor", "manager"]);
const members = z.array(z.object({ userId: z.string(), role }));
const folderSchema: z.ZodType<DmsFolder> = z.object({
  id: z.string(), parentId: z.string().nullable(), name: z.string(), ownerUserId: z.string(), permission: role,
  access: z.enum(["org", "members"]), orgRole: role, members,
  record: z.object({ kind: z.enum(["client", "matter"]), id: z.string() }).nullable(),
  shared: z.boolean(), createdAt: z.string(), updatedAt: z.string(),
});
const limitedSchema: z.ZodType<DmsLimitedFolder> = z.object({ id: z.string(), parentId: z.string().nullable(), name: z.string(), permission: z.literal("limited") });
const anyFolder = z.union([limitedSchema, folderSchema]);
const crumbs = z.array(z.object({ id: z.string(), name: z.string(), limited: z.boolean() }));
const fileSchema: z.ZodType<DmsFile> = z.object({
  id: z.string(), folderId: z.string(), name: z.string(), revision: z.number(), sha256: z.string(), size: z.number(),
  contentType: z.string(), updatedAt: z.string(), updatedByUserId: z.string(),
});
const revisionSchema: z.ZodType<DmsRevision> = z.object({
  number: z.number(), sha256: z.string(), size: z.number(), contentType: z.string(), createdAt: z.string(), createdByUserId: z.string(), restoredFrom: z.number().nullable(),
});
const inheritedSchema: z.ZodType<DmsInherited> = z.object({ id: z.string(), name: z.string(), ownerUserId: z.string(), access: z.enum(["org", "members"]), orgRole: role, members });
const auditSchema: z.ZodType<DmsAuditEntry> = z.object({
  id: z.string(), at: z.string(), userId: z.string(), action: z.string(), folderId: z.string().nullable(), fileId: z.string().nullable(),
  revision: z.number().nullable(), details: z.record(z.string(), z.unknown()),
});
const trashSchema: z.ZodType<DmsTrashItem> = z.object({
  kind: z.enum(["folder", "file"]), id: z.string(), name: z.string(), path: z.array(z.string()), deletedAt: z.string(), deletedByUserId: z.string(),
});
const treeSchema: z.ZodType<DmsTree> = z.object({
  folders: z.array(z.object({ id: z.string(), path: z.string() })),
  files: z.array(z.object({ id: z.string(), path: z.string(), revision: z.number(), sha256: z.string(), size: z.number(), updatedAt: z.string() })),
});
const folderBody = z.object({ folder: folderSchema });
const fileBody = z.object({ file: fileSchema });

const isConflict = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 409;
const conflict = (details: unknown) =>
  new ApiError(409, "storage_conflict", "This file changed in LegalStorage, or one of that name is there already. Reload and try again.", details);
const failureBody = z.object({ message: z.string().optional(), reason: z.string().optional() });
/** The content changed underneath (here, or chunks at the firm): this file is uploaded again. */
const RETRY = "legal_storage_retry";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A request to the firm's object store over a signed link: the link is the permission. */
async function storageFetch(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: "error" }).catch(() => {
    throw new ApiError(502, "legal_storage_unreachable", "Could not reach the firm's file storage.");
  });
  if (!response.ok) throw new ApiError(502, "legal_storage_failed", `The firm's file storage answered ${response.status}.`);
  return response;
}

async function* chunks(links: string[], signal: (ms: number) => AbortSignal): AsyncGenerator<Uint8Array> {
  for (const link of links) {
    const body = (await storageFetch(link, { method: "GET", signal: signal(120_000) })).body;
    if (!body) throw new ApiError(502, "legal_storage_failed", "A chunk of the file arrived without content.");
    const reader = body.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) yield read.value;
  }
}

async function readRange(path: string, offset: number): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(path, "r");
  try {
    const bytes = new Uint8Array(PROJECT_CHUNK_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, PROJECT_CHUNK_BYTES, offset);
    return bytes.slice(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The client for one signed-in firm. */
export function dmsClient(client: IntakeClient): LegalStorage {
  // A slow firm never holds anything up for long: a request gives up after 15 s, a chunk of content after two minutes.
  const within = (ms: number) => client.signal ? AbortSignal.any([client.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  const call = async <T>(schema: z.ZodType<T>, method: string, path: string, body?: unknown) =>
    parsed(schema, await intakeRequest({ ...client, signal: within(15_000) }, method, `/api/dms${path}`, body));
  const done = async (method: string, path: string, body?: unknown) => { await intakeRequest({ ...client, signal: within(15_000) }, method, `/api/dms${path}`, body); };
  const id = encodeURIComponent;

  /**
   * An upload's request, its answer read here rather than by the shared
   * mapping (which makes a 422 a 502 that stops a mirror's round): a 409
   * `reason: "retry" | "missing"` means this file goes up again, a 422 (the
   * bytes are not what their hash says) fails this file only.
   */
  async function exchange(path: string, body: unknown): Promise<unknown> {
    const response = await fetch(`${client.platformURL}/api/dms${path}`, {
      method: "POST", redirect: "manual", signal: within(15_000), body: JSON.stringify(body),
      headers: { ...LEGALWORK_CLIENT_HEADERS, Authorization: `Bearer ${client.platformToken}`, Accept: "application/json", "Content-Type": "application/json" },
    }).catch(() => {
      throw new ApiError(502, "intake_unreachable", "Could not reach LegalStorage.");
    });
    const json: unknown = await response.json().catch(() => null);
    if (response.ok) return json;
    const failure = failureBody.safeParse(json);
    const reason = failure.success ? failure.data.reason : undefined;
    const message = (failure.success ? failure.data.message : undefined) || `LegalStorage did not take the file (HTTP ${response.status}).`;
    if (response.status === 409 && (reason === "retry" || reason === "missing")) throw new ApiError(409, RETRY, message);
    if (response.status === 409) throw conflict(json);
    if (response.status === 422) throw new ApiError(400, "legal_storage_content_mismatch", "LegalStorage could not confirm this file's content, so it was not saved. It is sent again later.");
    if ([400, 401, 403, 404, 413].includes(response.status)) throw new ApiError(response.status, "legal_storage_refused", message);
    throw new ApiError(502, "intake_request_failed", message);
  }

  /** The chunks the service lacks go up; a file that changed meanwhile is not committed under a hash it does not have. */
  async function uploadChunks(source: string, sha256: string, size: number): Promise<void> {
    for (let round = 0, sent = false; ; round++) {
      const { uploads } = parsed(z.object({ uploads: z.array(z.object({ index: z.number(), url: z.string() })) }), await exchange(`/blobs/${sha256}`, { size }));
      if (uploads.length === 0) {
        if (sent && (await hashSource(source)).sha256 !== sha256) throw new ApiError(409, RETRY, "The file changed while it was uploaded.");
        return;
      }
      if (round > Math.ceil(size / PROJECT_CHUNK_BYTES)) throw new ApiError(502, "intake_bad_response", "LegalStorage kept asking for the same chunks.");
      for (const upload of uploads) {
        await storageFetch(upload.url, { method: "PUT", body: await readRange(source, upload.index * PROJECT_CHUNK_BYTES), signal: within(120_000) });
        await exchange(`/blobs/${sha256}/${upload.index}`, { size });
        sent = true;
      }
    }
  }

  const storage: LegalStorage = {
    list: (parentId) => call(z.object({ folder: anyFolder.optional(), path: crumbs, folders: z.array(anyFolder), files: z.array(fileSchema) }), "GET", `/folders${parentId ? `?parent=${id(parentId)}` : ""}`),
    folder: (folderId) => call(z.object({ folder: folderSchema, path: crumbs, inherited: z.array(inheritedSchema) }), "GET", `/folders/${id(folderId)}`),
    // A service that does not know the query answers its top listing, without `record`: refused here as a wrong answer.
    recordFolders: (record) => call(z.object({ record: z.object({ kind: z.enum(["client", "matter"]), id: z.string() }), folders: z.array(z.object({ folder: folderSchema, path: crumbs })) }),
      "GET", `/folders?${new URLSearchParams({ recordKind: record.kind, recordId: record.id })}`),
    async createFolder({ parentId, name, unique }) {
      for (let index = 1; ; index++) {
        try {
          return (await call(folderBody, "POST", "/folders", { parentId, name: index === 1 ? name : `${name} (${index})` })).folder;
        } catch (error) {
          if (!unique || !isConflict(error) || index >= 100) throw error;
        }
      }
    },
    patchFolder: async (folderId, patch) => (await call(folderBody, "PATCH", `/folders/${id(folderId)}`, patch)).folder,
    share: async (folderId, input) => (await call(z.object({ folder: folderSchema.nullable() }), "PUT", `/folders/${id(folderId)}/sharing`, input)).folder,
    deleteFolder: (folderId) => done("DELETE", `/folders/${id(folderId)}`),
    restoreFolder: (folderId) => done("POST", `/folders/${id(folderId)}/restore`),
    tree: (folderId) => call(treeSchema, "GET", `/folders/${id(folderId)}/tree`),
    access: (folderId, userIds) => call(z.object({ access: z.array(z.object({ userId: z.string(), role: role.nullable() })) }), "POST", `/folders/${id(folderId)}/access`, { userIds }),
    file: (fileId) => call(z.object({ file: fileSchema, revisions: z.array(revisionSchema), path: crumbs }), "GET", `/files/${id(fileId)}`),
    async upload({ folderId, name, source, ifSha256 }) {
      // Changed underneath, the file goes up again, a few times; then it waits for the next round (a 409).
      for (let attempt = 1; ; attempt++) {
        const { sha256, size } = await hashSource(source);
        if (size > PROJECT_MAX_FILE_BYTES) throw new ApiError(413, "storage_file_too_large", "This file is larger than 256 MiB. LegalStorage takes files up to 256 MiB.");
        try {
          await uploadChunks(source, sha256, size);
          return parsed(fileBody, await exchange("/files", { folderId, name, sha256, size, contentType: contentTypeOf(name), ...(ifSha256 ? { ifSha256 } : {}) })).file;
        } catch (error) {
          if (!(error instanceof ApiError && error.code === RETRY) || attempt >= 3) throw error;
          await pause(250 * attempt);
        }
      }
    },
    async download(fileId, target, revision) {
      const content = await call(z.object({ size: z.number(), sha256: z.string(), links: z.array(z.string()) }), "GET", `/files/${id(fileId)}/content${revision ? `?revision=${revision}` : ""}`);
      return receiveFile(chunks(content.links, within), target);
    },
    patchFile: async (fileId, patch) => (await call(fileBody, "PATCH", `/files/${id(fileId)}`, patch)).file,
    async deleteFile(fileId, ifSha256) {
      await done("DELETE", `/files/${id(fileId)}${ifSha256 ? `?ifSha256=${ifSha256}` : ""}`).catch((error: unknown) => {
        throw isConflict(error) ? conflict(error.details) : error;
      });
    },
    restoreFile: (fileId) => done("POST", `/files/${id(fileId)}/restore`),
    restoreRevision: async (fileId, n) => (await call(z.object({ revision: revisionSchema }), "POST", `/files/${id(fileId)}/revisions/${n}/restore`)).revision,
    audit: async (folderId, cursor) => {
      const page = await call(z.object({ entries: z.array(auditSchema), nextCursor: z.string().nullable() }), "GET", `/folders/${id(folderId)}/audit${cursor ? `?cursor=${id(cursor)}` : ""}`);
      return { entries: page.entries, nextCursor: page.nextCursor };
    },
    async trash() {
      const items: DmsTrashItem[] = [];
      const seen = new Set<string>();
      for (let cursor = ""; ;) {
        const page = await call(z.object({ items: z.array(trashSchema), nextCursor: z.string().nullable().optional() }), "GET", `/trash${cursor ? `?cursor=${id(cursor)}` : ""}`);
        items.push(...page.items);
        if (!page.nextCursor || seen.has(page.nextCursor)) return items;
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    },
  };
  return storage;
}

/** Firms whose service has no Legal storage, by address: asked again after a while. */
const missing = new Map<string, number>();
const present = new Set<string>();

/**
 * Legal storage of the firm this computer is signed in to; null when it is
 * signed in to none, or the firm's service has no `/api/dms` yet (404).
 * Unreachable is an error, not null.
 */
export async function legalStorage(config: ServerConfig): Promise<LegalStorage | null> {
  await ensureFreshPlatformToken(config).catch(() => null);
  const connection = await readEigenweltConnection(config);
  let client: IntakeClient;
  try {
    client = requireIntakeClient(connection);
  } catch {
    return null;
  }
  if ((missing.get(client.platformURL) ?? 0) > Date.now()) return null;
  const storage = dmsClient(client);
  if (!present.has(client.platformURL)) {
    try {
      await storage.list(null);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      missing.set(client.platformURL, Date.now() + 10 * 60_000);
      return null;
    }
    present.add(client.platformURL);
  }
  return storage;
}
