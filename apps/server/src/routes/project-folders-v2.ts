import { z } from "zod";
import type { ProjectRemoteFolder } from "@legalwork/types/workspace";
import { projectFolderInputSchema } from "../project-schema.js";

import { ApiError } from "../errors.js";
import {
  addConnection,
  allowConnectionDeletions,
  chooseConnectionFolder,
  copyToLegalStorage,
  makeMain,
  projectAccessGaps,
  projectFolderStatuses,
  removeConnection,
  setConnectionShared,
  syncProjectMirrors,
  type CloudReference,
} from "../project-connections.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { addRoute, type RequestContext, type Route } from "./registry.js";

/** A layout 2 project's folder connections (docs/projects-and-legal-storage.md §5). */
export function registerProjectFolderV2Routes(options: {
  routes: Route[];
  config: ServerConfig;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  ensureWritable: (config: ServerConfig) => void;
  requireClientScope: (ctx: RequestContext, scope: TokenScope) => void;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
  /** A cloud folder's reference (routes/project-folders.ts). */
  cloudReference?: (workspace: WorkspaceInfo, connectionId: string, path: string, ctx: RequestContext) => Promise<ProjectRemoteFolder>;
}) {
  const { routes, config, jsonResponse, resolveWorkspace } = options;
  const base = "/workspace/:id/project/folders/v2";
  const body = async <T>(ctx: RequestContext, schema: z.ZodType<T>): Promise<T> => {
    const parsed = schema.safeParse(await options.readJsonBodyLimited(ctx.request, 64 * 1024));
    if (!parsed.success) throw new ApiError(400, "invalid_project_folder", parsed.error.issues[0]?.message ?? "Choose a folder.");
    return parsed.data;
  };
  /** A change: writable, by a collaborator; answers with the folders as they are now. */
  const changing = (method: string, path: string, run: (ctx: RequestContext, workspace: WorkspaceInfo) => Promise<WorkspaceInfo>) =>
    addRoute(routes, method, path, "client", async (ctx) => {
      options.ensureWritable(config);
      options.requireClientScope(ctx, "collaborator");
      return jsonResponse(await projectFolderStatuses(config, await run(ctx, await resolveWorkspace(config, ctx.params.id))));
    });

  addRoute(routes, "GET", base, "client", async (ctx) => jsonResponse(await projectFolderStatuses(config, await resolveWorkspace(config, ctx.params.id))));
  changing("POST", base, async (ctx, workspace) => {
    const { folder } = await body(ctx, z.object({ folder: projectFolderInputSchema }).strict());
    const reference = options.cloudReference;
    const cloud: CloudReference | undefined = reference && ((target, connectionId, path) => reference(target, connectionId, path, ctx));
    return addConnection(config, workspace, folder, cloud);
  });
  changing("DELETE", `${base}/:connectionId`, (ctx, workspace) => removeConnection(config, workspace, ctx.params.connectionId));
  changing("POST", `${base}/:connectionId/main`, (ctx, workspace) => makeMain(config, workspace, ctx.params.connectionId));
  changing("PATCH", `${base}/:connectionId`, async (ctx, workspace) =>
    setConnectionShared(config, workspace, ctx.params.connectionId, (await body(ctx, z.object({ shared: z.boolean() }).strict())).shared));
  changing("POST", `${base}/:connectionId/copy-to-legal-storage`, async (ctx, workspace) =>
    copyToLegalStorage(config, workspace, ctx.params.connectionId, await body(ctx, z.object({ parentId: z.string().uuid().nullable(), name: z.string().trim().min(1).max(255) }).strict())));
  changing("POST", `${base}/:connectionId/allow-deletions`, (ctx, workspace) => allowConnectionDeletions(config, workspace, ctx.params.connectionId));
  changing("POST", `${base}/:connectionId/here`, async (ctx, workspace) =>
    chooseConnectionFolder(config, workspace, ctx.params.connectionId, (await body(ctx, z.object({ path: z.string().min(1).max(4096) }).strict())).path));
  addRoute(routes, "POST", `${base}/sync`, "client", async (ctx) => {
    await syncProjectMirrors(config, await resolveWorkspace(config, ctx.params.id));
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "GET", `${base}/access`, "client", async (ctx) => {
    const asked = ctx.url.searchParams.get("userIds");
    const userIds = asked === null ? undefined : asked.split(",").map((id) => id.trim()).filter(Boolean).slice(0, 500);
    return jsonResponse({ gaps: await projectAccessGaps(config, await resolveWorkspace(config, ctx.params.id), userIds) });
  });
}
