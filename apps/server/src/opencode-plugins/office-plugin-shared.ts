/**
 * Shared helpers for the Office tool plugins (legalwork-word-tools,
 * legalwork-excel-tools). Each plugin is bundled standalone by `bun build`,
 * so this module is inlined into every plugin bundle.
 *
 * Execution path for all Office tools: tool call -> legalwork-server relay
 * (/workspace/:id/office-tools/execute) -> the Office task pane long-polling
 * that relay -> Office.js -> result back through the same chain.
 */

import { realpath } from "node:fs/promises";
import { z } from "zod";
import { findProjectForDirectory } from "../workspace-path-match.js";
import { forgetSharedReads, sharedEventRead, sharedRead } from "../shared-engine-cache.js";

export type OpenCodeContext = {
  agent?: string;
  sessionID?: string;
  messageID?: string;
  directory?: string;
  worktree?: string;
  abort?: AbortSignal;
  ask?: (input: {
    permission: string;
    patterns: string[];
    always: string[];
    metadata: Record<string, unknown>;
  }) => Promise<void>;
};

export const OFFICE_TOOL_TIMEOUT_MS = 45_000;
const WORKSPACE_CACHE_MS = 10_000;
const PANE_STATUS_CACHE_MS = 5_000;

export function serverUrl(): string {
  return String(process.env.LEGALWORK_SERVER_URL || "").replace(/\/$/, "");
}

export function serverToken(): string {
  return String(process.env.LEGALWORK_SERVER_TOKEN || "");
}

export async function workspaceToolHeaders(context?: OpenCodeContext): Promise<Record<string, string>> {
  const headers: Record<string, string> = { Authorization: `Bearer ${serverToken()}` };
  const token = process.env.LEGALWORK_WIKI_AGENT_TOKEN?.trim();
  if (token && context?.sessionID && context.directory) {
    headers["x-legalwork-wiki-agent-token"] = token;
    headers["x-legalwork-wiki-agent-session"] = context.sessionID;
    headers["x-legalwork-wiki-agent-directory"] = encodeURIComponent(await realpath(context.directory));
  }
  return headers;
}

/**
 * Headers for what a plug-in reads about its own project while the engine opens it, before any chat
 * exists. The engine's runtime secret tells the server that the engine itself is asking, so a project
 * the shared token cannot see (Timekeeping, a wiki that is not shared) loads its definitions too.
 */
export function engineLocationHeaders(): Record<string, string> {
  const token = process.env.LEGALWORK_WIKI_AGENT_TOKEN?.trim();
  return { Authorization: `Bearer ${serverToken()}`, ...(token ? { "x-legalwork-engine-token": token } : {}) };
}

const fileWorkspaceSchema = z.object({
  workspaceId: z.string().min(1).nullable(),
  wiki: z.object({ root: z.string().min(1), engineDirectory: z.string().min(1), folders: z.array(z.string().min(1)).default([]) }).nullable(),
});

export async function sessionFileWorkspace(context: OpenCodeContext) {
  if (!process.env.LEGALWORK_WIKI_AGENT_TOKEN?.trim()) return undefined;
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(`${serverUrl()}/agent/file-workspace`, {
    headers: await workspaceToolHeaders(context),
    signal: context.abort ? AbortSignal.any([context.abort, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`Workspace lookup failed: HTTP ${response.status}`);
  return fileWorkspaceSchema.parse(await response.json());
}

const workspaceListSchema = z.object({ items: z.array(z.object({ id: z.string(), path: z.string(), contentPath: z.string().nullable().optional(), previousPath: z.string().nullable().optional() })) });
type ToolWorkspace = z.infer<typeof workspaceListSchema>["items"][number];

async function fetchWorkspaces(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<ToolWorkspace[]> {
  const response = await fetch(`${url}/workspaces`, { headers, signal });
  if (!response.ok) throw new Error(`Workspace lookup failed: HTTP ${response.status}`);
  return workspaceListSchema.parse(await response.json()).items;
}

export async function listWorkspaces(context?: OpenCodeContext, options: { fresh?: boolean } = {}): Promise<ToolWorkspace[]> {
  const url = serverUrl();
  const headers = await workspaceToolHeaders(context);
  // A session-scoped answer follows the session's current grant: never cached.
  if (headers["x-legalwork-wiki-agent-token"]) {
    return fetchWorkspaces(url, headers, context?.abort ? AbortSignal.any([context.abort, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000));
  }
  // Keyed by server URL: the cached ids belong to one server, so an engine
  // pointed at a different LegalWork server must not read the previous one's.
  // Shared by every plugin bundle; an aborted caller must not fail the others.
  const key = `workspaces:${url}\0${serverToken()}`;
  if (options.fresh) forgetSharedReads(key);
  return sharedRead(key, WORKSPACE_CACHE_MS, () => fetchWorkspaces(url, headers, AbortSignal.timeout(8_000)));
}

/**
 * The project of a working directory. The shared list is reused by every
 * project of the engine process, so a project registered after it was read
 * (its first chat loads the engine location right away) is looked up once
 * more in a fresh list before the directory counts as unregistered.
 */
export async function findWorkspaceForDirectory(directory: string, context?: OpenCodeContext): Promise<ToolWorkspace | undefined> {
  const match = await findProjectForDirectory(await listWorkspaces(context), directory);
  return match ?? await findProjectForDirectory(await listWorkspaces(context, { fresh: true }), directory) ?? undefined;
}

export async function resolveWorkspaceInfo(context: OpenCodeContext, options: { requireDirectory?: boolean } = {}): Promise<ToolWorkspace> {
  const directory = context.directory?.trim() ?? "";
  if (directory) {
    // Mapped drives (P:\…) and their UNC form (\\server\share\…) are the same
    // project; a lexical relative() check treats them as unrelated folders.
    const match = await findWorkspaceForDirectory(directory, context);
    if (match) return match;
  }
  const items = await listWorkspaces(context);
  if (!options.requireDirectory && items.length === 1) return items[0]!;
  throw new Error(
    directory
      ? `No LegalWork workspace matches the working directory ${directory}.`
      : "Cannot determine the LegalWork workspace for this session.",
  );
}

export async function resolveWorkspaceId(context: OpenCodeContext, options: { requireDirectory?: boolean } = {}): Promise<string> {
  return (await resolveWorkspaceInfo(context, options)).id;
}

export async function callOfficeTool(
  context: OpenCodeContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  try {
    const url = serverUrl();
    const token = serverToken();
    if (!url || !token) {
      return JSON.stringify({ ok: false, error: "LegalWork server connection is not configured for this engine." });
    }
    context.abort?.throwIfAborted();
    const workspaceId = await resolveWorkspaceId(context, { requireDirectory: true });
    const response = await fetch(`${url}/workspace/${encodeURIComponent(workspaceId)}/office-tools/execute`, {
      method: "POST",
      headers: {
        ...await workspaceToolHeaders(context),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tool, args, timeoutMs: OFFICE_TOOL_TIMEOUT_MS }),
      signal: context.abort ? AbortSignal.any([context.abort, AbortSignal.timeout(OFFICE_TOOL_TIMEOUT_MS + 10_000)]) : AbortSignal.timeout(OFFICE_TOOL_TIMEOUT_MS + 10_000),
    });
    const text = await response.text();
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return JSON.stringify({ ok: false, error: text || `HTTP ${response.status}` });
    }
  } catch (error) {
    // Cancellation is a native engine control signal, never a successful tool result.
    context.abort?.throwIfAborted();
    return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error),
      nextStep: "An Office action may already have been delivered. Inspect the live document before retrying a change; do not replay it automatically." });
  }
}

export type OfficePaneInfo = {
  /** Lowercased Office host name reported by the pane ("word", "excel", "powerpoint"). */
  host: string;
  documentUrl: string | null;
};

export type OfficePaneStatus = {
  connected: boolean;
  /** One entry per connected pane — Word and Excel can be open at once. */
  hosts: OfficePaneInfo[];
  /** The server could not be asked: unknown, not disconnected. */
  failed?: true;
};

const paneStatusCache = new Map<string, { at: number; status: OfficePaneStatus }>();

/**
 * Status of the connected Office panes, if any. Checked on each user message
 * and tool result (with a short cache) so a reminder switches the agent to
 * document-first behavior as soon as the user opens a pane in an Office host.
 */
export async function officePaneStatus(directory?: string, step?: object): Promise<OfficePaneStatus> {
  const normalizedDirectory = directory?.trim() ?? "";
  const cacheKey = `${serverUrl()}\0${serverToken()}\0${normalizedDirectory}`;
  // Word, Excel and PowerPoint ask the same question for the same prompt or
  // tool result (`step` is that hook event): one answer serves all three bundles.
  if (step) return sharedEventRead(step, `office-pane:${cacheKey}`, () => readOfficePaneStatus(cacheKey, normalizedDirectory));
  return readOfficePaneStatus(cacheKey, normalizedDirectory);
}

async function readOfficePaneStatus(cacheKey: string, normalizedDirectory: string): Promise<OfficePaneStatus> {
  const cached = paneStatusCache.get(cacheKey);
  // A disconnected result can become stale as soon as an Office pane starts
  // polling. Cache only positive detection so a just-opened pane is visible to
  // the next system transform or safety check immediately.
  if (
    cached?.status.connected &&
    Date.now() - cached.at < PANE_STATUS_CACHE_MS
  ) {
    return cached.status;
  }
  let status: OfficePaneStatus = { connected: false, hosts: [] };
  try {
    const url = serverUrl();
    const token = serverToken();
    if (url && token) {
      const match = normalizedDirectory ? await findWorkspaceForDirectory(normalizedDirectory) : undefined;
      const candidates = normalizedDirectory ? (match ? [match] : []) : (await listWorkspaces()).slice(0, 5);
      for (const item of candidates) {
        const response = await fetch(
          `${url}/workspace/${encodeURIComponent(item.id)}/office-tools/status`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3_000) },
        );
        if (!response.ok) {
          status = { connected: false, hosts: [], failed: true };
          continue;
        }
        const payload = z.object({ connected: z.boolean(), hosts: z.array(z.unknown()) }).parse(await response.json());
        if (payload.connected) {
          const hosts = payload.hosts.flatMap((entry) => {
            if (!entry || typeof entry !== "object") return [];
            const host: unknown = Reflect.get(entry, "host");
            const documentUrl: unknown = Reflect.get(entry, "documentUrl");
            return typeof host === "string" && host
              ? [{ host: host.toLowerCase(), documentUrl: typeof documentUrl === "string" && documentUrl ? documentUrl : null }]
              : [];
          });
          if (hosts.length > 0) {
            status = { connected: true, hosts };
            break;
          }
        }
      }
    }
  } catch {
    status = { connected: false, hosts: [], failed: true };
  }
  paneStatusCache.set(cacheKey, { at: Date.now(), status });
  return status;
}

/** The connected pane for a specific host, if any. */
export async function officePaneForHost(host: string, directory?: string): Promise<OfficePaneInfo | null> {
  const status = await officePaneStatus(directory);
  return status.hosts.find((entry) => entry.host === host) ?? null;
}

/** The connected pane for a host, null without one, undefined when the server could not be asked. */
export async function officePaneIfKnown(host: string, directory?: string, step?: object): Promise<OfficePaneInfo | null | undefined> {
  const status = await officePaneStatus(directory, step);
  return status.failed ? undefined : status.hosts.find((entry) => entry.host === host) ?? null;
}

export function describeOpenDocument(documentUrl: string | null): string {
  if (!documentUrl) {
    return "The open document has not been saved yet (untitled).";
  }
  const name = documentUrl.split(/[\\/]/).pop() || documentUrl;
  return `The open document is "${name}" (${documentUrl}).`;
}
