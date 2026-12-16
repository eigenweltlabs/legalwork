import { workspaceContentPath } from "./project-storage.js";
import { resolveWorkspaceFile, type WorkspaceRoots } from "./project-storage-paths.js";
import { existsSync, type Stats } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import {
  matchesSearch,
  searchExcerpt,
  type ContentSearchResponse,
  type ContentSearchResult,
} from "./search-schema.js";
import {
  openSqliteReadonly,
  MANAGED_ENGINE_DB_FILENAME,
} from "./managed-opencode-db.js";
import { resolveOpencodeDbPath } from "./opencode-db.js";
import { runtimeStorageDir } from "./runtime-opencode-config-store.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";
import {
  CORPUS_EXTENSIONS,
  extractCorpusText,
  type CorpusText,
} from "./corpus/extract.js";
import { documentMatches } from "./corpus/passages.js";
import type { DocumentPreparation } from "./document-preparation/service.js";
import { backgroundWork } from "./background-work/scheduler.js";

const RESULT_LIMIT = 60;

export function localSessionDatabasePath(config: ServerConfig) {
  const managedPath = join(
    runtimeStorageDir(config),
    MANAGED_ENGINE_DB_FILENAME,
  );
  return !process.env.OPENCODE_DB?.trim() && existsSync(managedPath)
    ? managedPath
    : resolveOpencodeDbPath();
}

const hasChatMessages = "EXISTS (SELECT 1 FROM session_message m WHERE m.session_id = s.id AND m.type IN ('user','assistant'))";
const activeSession = "s.directory IN (?,?) AND (s.time_archived IS NULL OR s.time_archived=0)";

async function sessionDirectories(workspace: WorkspaceInfo) {
  const root = workspace.opencode?.directory || workspace.directory || workspace.path;
  const canonical = await realpath(root).catch(() => resolve(root));
  return [root, canonical].map(path => process.platform === "win32" ? path.replaceAll("\\", "/") : path);
}

/** Validate launcher history against the engine without loading message bodies. */
export async function nonemptySessionIds(config: ServerConfig, workspace: WorkspaceInfo, candidates?: readonly string[]) {
  if (candidates?.length === 0) return new Set<string>();
  const db = await openSqliteReadonly(localSessionDatabasePath(config));
  try {
    const ids = candidates ? ` AND s.id IN (${candidates.map(() => "?").join(",")})` : "";
    const rows = db.all(`SELECT s.id FROM session_v2 s WHERE ${activeSession}${ids} AND ${hasChatMessages}`,
      [...await sessionDirectories(workspace), ...(candidates ?? [])]);
    return new Set(rows.map(row => String(row.id)));
  } finally { db.close(); }
}

/** Read the engine's own local transcripts, including messages older than the UI's history window. */
export async function searchSessionContents(
  config: ServerConfig,
  workspace: WorkspaceInfo,
  query: string,
  signal: AbortSignal,
  options: { requireMessages?: boolean } = {},
): Promise<ContentSearchResponse> {
  const dbPath = localSessionDatabasePath(config);
  if (!existsSync(dbPath))
    throw new Error("The local session database is unavailable.");
  const db = await openSqliteReadonly(dbPath);
  try {
    const sessions = db.all(
      `SELECT s.id,s.title,s.time_updated FROM session_v2 s WHERE ${activeSession}
       ${options.requireMessages ? "AND " + hasChatMessages : ""} ORDER BY s.time_updated DESC`,
      await sessionDirectories(workspace),
    );
    const found = new Map<string, ContentSearchResult>();
    const add = (
      session: Record<string, unknown>,
      excerpt = "",
      messageId?: string,
    ) => {
      const id = String(session.id);
      found.set(id, {
        kind: "sessions",
        id,
        workspaceId: workspace.id,
        title: typeof session.title === "string" ? session.title : "",
        excerpt: searchExcerpt(excerpt, query),
        updatedAt: Number(session.time_updated),
        ...(messageId ? { messageId } : {}),
      });
    };
    for (const session of sessions) {
      if (
        matchesSearch(
          typeof session.title === "string" ? session.title : "",
          query,
        )
      )
        add(session);
      if (found.size > RESULT_LIMIT) break;
    }
    let scanned = 0;
    for (const session of sessions) {
      signal.throwIfAborted();
      if (found.size > RESULT_LIMIT) break;
      if (found.has(String(session.id))) continue;
      // Stream complete public prose, excluding synthetic messages, tool
      // results and reasoning. Native user.text includes model reminders;
      // only the explicitly attested visibleText is searchable when present.
      const parts = db.iterate(
        `SELECT m.id AS message_id,
        CASE WHEN m.type='user' THEN
          CASE WHEN json_type(m.data,'$.metadata.legalworkPrompt.visibleText')='text'
            THEN json_extract(m.data,'$.metadata.legalworkPrompt.visibleText')
            ELSE json_extract(m.data,'$.text') END
        ELSE (SELECT group_concat(json_extract(c.value,'$.text'),char(10))
          FROM json_each(m.data,'$.content') c
          WHERE json_extract(c.value,'$.type')='text') END AS text
        FROM session_message m WHERE m.session_id=? AND m.type IN ('user','assistant') ORDER BY m.seq DESC`,
        [String(session.id)],
      );
      for (const part of parts) {
        if (++scanned % 200 === 0) {
          await setImmediate();
          signal.throwIfAborted();
        }
        if (typeof part.text === "string" && matchesSearch(part.text, query)) {
          add(session, part.text, String(part.message_id));
          break;
        }
      }
    }
    return {
      items: [...found.values()].slice(0, RESULT_LIMIT),
      limited: found.size > RESULT_LIMIT,
    };
  } finally {
    db.close();
  }
}

// A search never starts OCR. Text files and Office documents are read during the search
// (no worker process) within a time budget; scanned PDFs and images are searched by name
// until the user asks to prepare them. Prepared and read texts are cached per server.
type FileEntry = {
  revision: string;
  value?: CorpusText;
  error?: string;
  pending: boolean;
  touched: number;
  retryRequested?: boolean;
};
const caches = new WeakMap<DocumentPreparation, Map<string, FileEntry>>();
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "coverage",
  "__pycache__",
]);
/** Reading these needs OCR or page rendering: only on an explicit request to prepare them. */
const PREPARED_ONLY = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);
const INLINE_BYTES = 2 * 1024 * 1024;
const INLINE_BUDGET_MS = 500;
const INDEX_TTL_MS = 5_000;
const INDEX_LIMIT = 200_000;

type FileIndex = {
  files: string[];
  skipped: number;
  limited: boolean;
  at: number;
};
const indexes = new Map<string, FileIndex>();

/** File names of a project, walked once and reused while someone types. */
async function fileIndex(root: string, signal: AbortSignal) {
  const cached = indexes.get(root);
  if (cached && Date.now() - cached.at < INDEX_TTL_MS) return cached;
  const index: FileIndex = { files: [], skipped: 0, limited: false, at: 0 };
  async function visit(directory: string): Promise<void> {
    signal.throwIfAborted();
    // One call per folder: far fewer round trips than iterating a directory handle entry by entry.
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      // Links (including Windows junctions) are never followed, so every path stays inside the project.
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name))
          await visit(path).catch((error) => {
            if (signal.aborted) throw error;
            index.skipped++;
          });
      } else if (entry.isFile()) {
        if (index.files.length >= INDEX_LIMIT) index.limited = true;
        else index.files.push(relative(root, path).split("\\").join("/"));
      }
      if (index.limited) break;
    }
  }
  await visit(root);
  index.at = Date.now();
  indexes.delete(root);
  indexes.set(root, index);
  for (const key of indexes.keys()) {
    if (indexes.size <= 32) break;
    indexes.delete(key);
  }
  return index;
}

function documentEntry(
  preparation: DocumentPreparation,
  workspace: WorkspaceRoots,
  path: string,
  revision: string,
  retry: boolean,
  prepare: boolean,
) {
  let cache = caches.get(preparation);
  if (!cache) {
    cache = new Map();
    caches.set(preparation, cache);
  }
  const key = resolveWorkspaceFile(workspace, path).path;
  const prior = cache.get(key);
  if (prior?.revision === revision) {
    prior.touched = Date.now();
    if (retry && !prior.pending && (prior.error || !prior.value?.complete))
      prior.retryRequested = true;
    if (prior.pending || !prior.retryRequested) return prior;
  }
  // Only an explicit request (prepare or retry) queues text preparation.
  if (!prepare && !(prior?.revision === revision && prior.retryRequested)) return;
  if ([...cache.values()].filter((entry) => entry.pending).length >= 2) return;
  const entry: FileEntry = { revision, pending: true, touched: Date.now() };
  remember(cache, key, entry);
  void extractCorpusText(
    workspace,
    path,
    preparation,
    AbortSignal.timeout(5 * 60_000),
    {
      retry:
        retry ||
        (prior?.revision === revision && prior.retryRequested === true),
      // The user asked to prepare these documents; nobody's chat waits for them.
      origin: "user",
    },
  )
    .then(
      (value) => {
        entry.value = value;
      },
      (error) => {
        entry.error =
          error instanceof Error ? error.message : "Could not read this file.";
      },
    )
    .finally(() => {
      entry.pending = false;
    });
  return entry;
}

function remember(cache: Map<string, FileEntry>, key: string, entry: FileEntry) {
  let characters = [...cache.values()].reduce(
    (total, item) => total + (item.value?.text.length ?? 0),
    0,
  );
  for (const [id, item] of [...cache.entries()].sort(
    (a, b) => a[1].touched - b[1].touched,
  )) {
    if (cache.size < 2000 && characters <= 24_000_000) break;
    if (item.pending) continue;
    cache.delete(id);
    characters -= item.value?.text.length ?? 0;
  }
  cache.set(key, entry);
}

/** Text files and Office documents need no worker: read them now. */
async function readInline(
  preparation: DocumentPreparation,
  workspace: WorkspaceRoots,
  path: string,
  revision: string,
  signal: AbortSignal,
) {
  let cache = caches.get(preparation);
  if (!cache) {
    cache = new Map();
    caches.set(preparation, cache);
  }
  const entry: FileEntry = { revision, pending: false, touched: Date.now() };
  try {
    entry.value = await extractCorpusText(workspace, path, preparation, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    entry.error = error instanceof Error ? error.message : "Could not read this file.";
  }
  remember(cache, resolveWorkspaceFile(workspace, path).path, entry);
  return entry;
}

export async function searchFileContents(
  workspace: Pick<WorkspaceInfo, "id" | "path">,
  query: string,
  signal: AbortSignal,
  preparation: DocumentPreparation,
  options: { prepare?: boolean; retry?: boolean } = {},
): Promise<ContentSearchResponse> {
  const retry = options.retry === true, prepare = retry || options.prepare === true;
  const root = await realpath(workspaceContentPath(workspace));
  const index = await fileIndex(root, signal);
  const statOf = (path: string) => stat(join(root, path));
  const cache = caches.get(preparation);
  const items: ContentSearchResult[] = [],
    issues: Array<{ path: string; reason: string }> = [];
  let skipped = index.skipped,
    incomplete = 0,
    preparing = 0,
    unprepared = 0;
  const inlineUntil = Date.now() + INLINE_BUDGET_MS;
  const issue = (path: string, reason: string) => {
    if (issues.length < 20) issues.push({ path, reason });
  };
  for (const [position, relativePath] of index.files.entries()) {
    if (position % 256 === 0) {
      await setImmediate();
      signal.throwIfAborted();
    }
    const extension = extname(relativePath).toLowerCase();
    const nameMatch = matchesSearch(relativePath, query);
    try {
      let info: Stats | undefined, source: CorpusText | undefined;
      if (!CORPUS_EXTENSIONS.has(extension)) {
        skipped++;
        issue(
          relativePath,
          "Content search is unavailable for this file type. Its name is still searchable.",
        );
      } else {
        const known = cache?.has(resolveWorkspaceFile(workspace, relativePath).path);
        const inline = !PREPARED_ONLY.has(extension) && Date.now() < inlineUntil;
        if (!known && !prepare && !inline) unprepared++;
        else {
          info = await statOf(relativePath);
          const revision = `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
          if (info.size > 64 * 1024 * 1024) {
            skipped++;
            issue(relativePath, "File exceeds the 64 MiB preparation limit.");
          } else {
            const readNow = inline && info.size <= INLINE_BYTES;
            let document = documentEntry(preparation, workspace, relativePath, revision, retry, prepare && !readNow);
            if (!document && readNow)
              document = await readInline(preparation, workspace, relativePath, revision, signal);
            if (!document) {
              if (prepare) preparing++;
              else unprepared++;
            } else if (document.pending) preparing++;
            else if (document.error) {
              skipped++;
              issue(relativePath, document.error);
            } else if (document.value) {
              source = document.value;
              if (!source.complete) {
                incomplete++;
                issue(
                  relativePath,
                  source.issue ?? "Some regions could not be read.",
                );
              }
            }
          }
        }
      }
      const matches = source
        ? documentMatches(source, relativePath, query)
        : { sources: [], sourcesLimited: false };
      if (!nameMatch && !matches.sources.length) continue;
      info ??= await statOf(relativePath);
      items.push({
        kind: "files",
        id: relativePath,
        workspaceId: workspace.id,
        path: relativePath,
        title: basename(relativePath),
        excerpt: matches.sources[0]?.quote ?? relativePath,
        updatedAt: info.mtimeMs,
        ...matches,
        incomplete: source ? !source.complete : undefined,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      // Removed since the file list was read.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      skipped++;
      issue(
        relativePath,
        error instanceof Error ? error.message : "Could not read this file.",
      );
    }
  }
  // Preparation runs one heavy job at a time and pauses while the user works: say so instead of a silent wait.
  const held = preparing ? backgroundWork().snapshot().find((job) => job.kind === "document-preparation" && job.origin === "user"
    && (job.state === "queued" || job.state === "paused")) : undefined;
  return {
    items: items.slice(0, RESULT_LIMIT),
    limited: index.limited || items.length > RESULT_LIMIT,
    skipped,
    preparing,
    ...(held?.state === "queued" ? { preparingHeld: { state: held.state, ...(held.waitingFor ? { waitingFor: held.waitingFor } : {}) } }
      : held?.state === "paused" ? { preparingHeld: { state: held.state } } : {}),
    unprepared,
    incomplete,
    issues,
    retryable: incomplete > 0 || skipped > 0 || unprepared > 0,
  };
}
