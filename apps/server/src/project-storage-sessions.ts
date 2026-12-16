import type { OpenCodeClient, SessionInfo } from "@opencode/client";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { completedProjectMigration, finishLocalProject, localProjectMigrationPending, localProjectReferenceRoots, projectMigrationKey, rememberCompletedProjectMigrations } from "./project-storage.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { runtimeStorageDir } from "./runtime-opencode-config-store.js";
import { restoreLegacySessionPermissions } from "./session-history-permissions.js";
import { pathKeyWithin, projectPathKey, sameProjectDirectory } from "./workspace-path-match.js";
import { relocateProjectState, type SessionRelocation } from "./project-storage-state.js";
import { openBenchmarkStore } from "./benchmarks/store.js";
import { publishRuntimeConfigChanges } from "./legalwork-runtime-config.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";
import type { WorkspaceRoots } from "./project-storage-paths.js";
import { resolveWorkspaceOpencodeConnection } from "./opencode-connection.js";
import { ApiError } from "./errors.js";
import { migrationWork, updateMigrationProgress } from "./migration-progress.js";

/** Additive native endpoint: an older engine must fail closed, never run move. */
async function relocateStoppedSession(config: ServerConfig, workspace: WorkspaceInfo, sessionID: string, directory: string) {
  const connection = resolveWorkspaceOpencodeConnection(config, workspace);
  if (!connection.baseUrl) throw new ApiError(503, "opencode_unavailable", "The migration engine is unavailable.");
  const response = await fetch(`${connection.baseUrl.replace(/\/$/, "")}/api/session/${encodeURIComponent(sessionID)}/relocate`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(connection.authHeader ? { Authorization: connection.authHeader } : {}) },
    body: JSON.stringify({ directory }), signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (!response.ok) throw new ApiError(503, "project_storage_relocation_pending", `The engine could not passively relocate this saved chat (${response.status}). Its queued work remains held; migration will retry.`);
}

/** One file lists the projects whose storage migration finished, so a start
 * does not re-read every project's receipt. A rewritten receipt clears its entry. */
const completedMigrationsPath = (config: ServerConfig) => join(runtimeStorageDir(config), "project-storage-migrations-complete.json");
export async function projectSessionMovesPending(config: ServerConfig): Promise<boolean> {
  const path = completedMigrationsPath(config);
  const saved = await readFile(path, "utf8").then(text => z.array(z.string()).parse(JSON.parse(text)), (): string[] => []);
  rememberCompletedProjectMigrations(saved);
  for (const workspace of config.workspaces) if (await localProjectMigrationPending(workspace)) return true;
  const complete = config.workspaces.filter(workspace => workspace.previousPath && completedProjectMigration(workspace)).map(projectMigrationKey);
  if (complete.length !== saved.length || complete.some(key => !saved.includes(key))) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(complete), { mode: 0o600 }).catch(() => undefined);
  }
  return false;
}

/** Preserve path-scoped grants and denials when their native relative base moves.
 * Search expressions, shell patterns and wildcard-only policies keep their meaning. */
function movedPermissions(session: SessionInfo, workspace: WorkspaceRoots) {
  return session.permissions?.map(rule => {
    // A wildcard action also applies to shell commands and search patterns.
    // Keep its resource unchanged; file-only aliases are evaluated by the
    // managed permission hook rather than rewriting the saved generic rule.
    if (!workspace.previousPath || rule.resource === "*" || !["read", "edit", "list", "external_directory"].includes(rule.action)) return rule;
    const path = isAbsolute(rule.resource) ? rule.resource : join(session.location.directory, rule.resource);
    const key = projectPathKey(path);
    const source = [...new Set([workspace.previousPath, ...workspace.previousPaths ?? []])]
      .sort((a, b) => b.length - a.length).find(root => key === projectPathKey(root) || key.startsWith(`${projectPathKey(root)}/`));
    const suffix = source ? relative(source, path) : undefined;
    const resource = suffix === undefined ? path : join(/^(?:\.opencode|\.legalwork)(?:[\\/]|$)/.test(suffix)
      ? workspace.path : workspace.contentPath || workspace.previousPath, suffix);
    return { ...rule, resource: resource.split(sep).join("/") };
  });
}

/** Benchmark item locations are the only nested native workspaces owned by
 * this migration. Ordinary connected subfolders retain their location. */
export function relocatedProjectDirectory(workspace: WorkspaceRoots, directory: string): string {
  if (!workspace.previousPath) return directory;
  const key = projectPathKey(directory);
  for (const root of new Set([workspace.previousPath, ...workspace.previousPaths ?? []])) {
    const source = projectPathKey(root);
    if (key === source) return workspace.path;
    const suffix = key.startsWith(`${source}/`) ? relative(root, directory) : "";
    if (/^\.legalwork[\\/]benchmarks[\\/][^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(suffix)) return join(workspace.path, suffix);
  }
  return directory;
}

function previousProjectDirectory(workspace: WorkspaceInfo, directory: string): string | undefined {
  if (!workspace.previousPath) return;
  const original = { ...workspace, path: workspace.previousPath, previousPath: workspace.path };
  const previous = relocatedProjectDirectory(original, directory);
  return previous !== directory ? previous : undefined;
}

async function listSessions(client: OpenCodeClient, config?: ServerConfig) {
  const sessions: SessionInfo[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  const scanning = migrationWork(config, "finding-chats", "chats");
  do {
    const page = await client.session.list(cursor ? { cursor } : {});
    sessions.push(...page.data);
    scanning.advance(page.data.length);
    cursor = page.cursor.next ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("Native history repeated a migration cursor.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  scanning.finish();
  return sessions;
}

/** Run in plain-serve recovery before interrupted work can resume. Use the
 * native move API, never a model turn or a private database schema rewrite. */
const migrations = new WeakMap<ServerConfig, Promise<void>>();
export async function migrateLocalProjectSessions(config: ServerConfig, client: OpenCodeClient, target?: WorkspaceInfo): Promise<void> {
  if (config.readOnly) return;
  const previous = migrations.get(config);
  const current = (async () => { await previous?.catch(() => {}); await moveSessions(config, client, target); })();
  migrations.set(config, current);
  try { await current; } finally { if (migrations.get(config) === current) migrations.delete(config); }
}
async function moveSessions(config: ServerConfig, client: OpenCodeClient, target?: WorkspaceInfo): Promise<void> {
  const pending: Array<{ workspace: WorkspaceInfo; source: string }> = [];
  for (const workspace of target ? [target] : config.workspaces) {
    if (workspace.previousPath && await localProjectMigrationPending(workspace)) pending.push({ workspace, source: workspace.previousPath });
  }
  if (!pending.length) return;
  // Startup owns this screen. Later recovery retries must not leave the
  // server reporting a new startup migration after the app is already open.
  const progress = config.migrationProgress?.status === "running" ? config : undefined;
  const { relocateProjectImports } = await import("./project-storage-imports.js");
  if (progress) updateMigrationProgress(progress, { status: "running", project: undefined });
  const sessions = await listSessions(client, progress);
  // Native history is one index. Resolve legacy folder aliases only for
  // unclaimed locations, never against a different registered project's files.
  const otherRoots = target ? config.workspaces.filter(item => item.id !== target.id)
    .flatMap(item => [item.path, item.directory, item.contentPath, item.previousPath])
    .filter((path): path is string => !!path).map(path => projectPathKey(path)) : [];
  const mayBeAlias = (directory: string) => !otherRoots.some(root => pathKeyWithin(root, projectPathKey(directory)));
  for (const [index, { workspace: registered, source: originalDirectory }] of pending.entries()) {
    if (progress) updateMigrationProgress(progress, { status: "running", phase: "chats", work: undefined,
      project: { name: registered.name, index: index + 1, total: pending.length } });
    const workspace = await localProjectReferenceRoots(registered);
    const moving: Array<{ session: SessionInfo; from: string; target: string }> = [];
    const verified: SessionRelocation[] = [];
    for (const session of sessions) {
      let target = relocatedProjectDirectory(workspace, session.location.directory);
      if (target === session.location.directory && mayBeAlias(session.location.directory) && await sameProjectDirectory(session.location.directory, originalDirectory)) target = workspace.path;
      if (target !== session.location.directory) moving.push({ session, from: session.location.directory, target });
      else {
        const from = previousProjectDirectory(workspace, session.location.directory);
        if (from) verified.push({ sessionId: session.id, from, to: session.location.directory });
      }
    }
    // Restore every child's original policy before moving a parent can affect it.
    for (const { session } of moving) {
      const restored = await restoreLegacySessionPermissions(config, { ...workspace, path: session.location.directory, directory: session.location.directory }, client, session);
      const permissions = movedPermissions(restored, workspace);
      if (permissions && JSON.stringify(permissions) !== JSON.stringify(restored.permissions)) await client.session.update({ sessionID: session.id, permissions });
    }
    const relocating = migrationWork(progress, "chats", "chats", moving.length + verified.length);
    relocating.advance(verified.length);
    for (const { session, from, target } of moving) {
      const current = await client.session.get({ sessionID: session.id });
      if (await sameProjectDirectory(current.location.directory, from)) await relocateStoppedSession(config, workspace, session.id, target);
      // Verify native publication before reconciling any saved application state.
      const deadline = Date.now() + 30_000;
      let moved = await client.session.get({ sessionID: session.id });
      while (!await sameProjectDirectory(moved.location.directory, target) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        moved = await client.session.get({ sessionID: session.id });
      }
      if (!await sameProjectDirectory(moved.location.directory, target)) throw new Error("A saved chat has not finished moving to its local project home. Its history remains preserved.");
      verified.push({ sessionId: session.id, from, to: moved.location.directory });
      relocating.advance(1);
    }
    relocating.finish();
    for (const session of await listSessions(client)) if (relocatedProjectDirectory(workspace, session.location.directory) !== session.location.directory || (mayBeAlias(session.location.directory) && await sameProjectDirectory(session.location.directory, originalDirectory))) throw new Error("Native chats remain in the original project. Migration will resume on the next startup.");
    if (progress) updateMigrationProgress(progress, { phase: "references", work: undefined });
    await relocateProjectState(config, workspace, verified);
    (await openBenchmarkStore(config)).relocateProjectDirectories(workspace.id, directory => relocatedProjectDirectory(workspace, directory));
    await publishRuntimeConfigChanges(config, workspace.id, () => relocateProjectImports(config, workspace), target);
    await finishLocalProject(workspace, progress);
  }
  if (progress) updateMigrationProgress(progress, { phase: "finishing", project: undefined, work: undefined });
}
