import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { ApiError } from "../errors.js";
import { workspaceContentPath } from "../project-storage-paths.js";
import { addRoute, type RequestContext, type Route } from "../routes/registry.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { readFirmApps, setFirmAppAdded, shareApp, unshareApp } from "./firm.js";
import { appRegistry } from "./registry.js";
import { AppMountReportSchema, AppRegisterInputSchema } from "./schema.js";

const within = (root: string, target: string) => {
  const inside = relative(root, target);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};
const canonical = (path: string) => realpath(path).catch(() => path);

/** The folder `path` names in a project: under its documents or its own folder, links resolved, nothing outside. */
async function projectFolder(workspace: WorkspaceInfo, path: string): Promise<string> {
  const roots = [...new Set(await Promise.all([workspaceContentPath(workspace), workspace.path].map((root) => canonical(resolve(root)))))];
  // A folder that is not there is the registry's to report, as an issue the agent can act on.
  const targets = (await Promise.all(roots.map((root) => canonical(resolve(root, path))))).filter((target) => roots.some((root) => within(root, target)));
  for (const target of targets) if (await stat(target).then((info) => info.isDirectory(), () => false)) return target;
  const [first] = targets;
  if (!first) throw new ApiError(403, "app_path_outside", "Choose an app folder inside this project.");
  return first;
}

export function registerAppRoutes(options: {
  routes: Route[];
  config: ServerConfig;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  requireClientScope: (ctx: RequestContext, scope: TokenScope) => void;
  ensureWritable: (config: ServerConfig) => void;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
}) {
  const { config } = options;
  const registry = appRegistry(config);
  const route = (method: string, path: string, scope: TokenScope, action: (ctx: RequestContext) => Promise<unknown>) =>
    addRoute(options.routes, method, path, "client", async (ctx) => {
      options.requireClientScope(ctx, scope);
      if (method !== "GET") options.ensureWritable(config);
      try {
        return options.jsonResponse(await action(ctx));
      } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        throw new ApiError(400, "app_input", "Check the request.", { issues: error.issues.map((problem) => ({ path: problem.path, message: problem.message })) });
      }
    });
  const body = (ctx: RequestContext) => options.readJsonBodyLimited(ctx.request, 256 * 1024);
  /** What a lookup found, or 404. */
  const found = <T>(value: T | null): T => {
    if (value === null) throw new ApiError(404, "app_not_found", "This app is not registered on this computer.");
    return value;
  };

  route("GET", "/apps", "viewer", async () => ({ apps: await registry.listApps(), drafts: await registry.listDrafts() }));

  // HTTP 200 also when the folder fails its checks: the issues are the answer.
  route("POST", "/apps/register", "collaborator", async (ctx) => {
    const input = AppRegisterInputSchema.parse(await body(ctx));
    if (input.workspaceId !== undefined) {
      return registry.registerApp(await projectFolder(await options.resolveWorkspace(config, input.workspaceId), input.path),
        { origin: "local", ...(input.preview ? { preview: { workspaceId: input.workspaceId } } : {}) });
    }
    // Any folder of this computer: only the app window itself, never an agent or a remote client.
    if (ctx.actor?.type !== "host" || ctx.agentAccess) throw new ApiError(403, "app_path_project", "Name the project the app's folder is in.");
    if (!isAbsolute(input.path)) throw new ApiError(400, "app_path", "Give the app folder's full path.");
    return registry.registerApp(await canonical(resolve(input.path)), { origin: "local", ...(input.preview ? { preview: { workspaceId: null } } : {}) });
  });

  route("GET", "/apps/firm", "viewer", () => readFirmApps(config));
  // `?draft=1`: the app's preview, as the member sees it before saving.
  route("GET", "/apps/:id/bundle", "viewer", async (ctx) => found(await registry.appBundle(ctx.params.id ?? "", ctx.url.searchParams.get("draft") === "1")));
  // Saving a preview to the library, or dropping it, is the member's choice, made in the app: never an agent's.
  route("POST", "/apps/:id/save", "owner", async (ctx) => {
    const id = ctx.params.id ?? "";
    if ((await registry.getApp(id))?.origin === "firm")
      throw new ApiError(409, "app_from_firm", "Your firm has an app with this ID. Give your app another ID to save it.");
    const app = await registry.saveDraft(id);
    if (!app) throw new ApiError(404, "app_preview_not_found", "There is no preview of this app to save.");
    return { app };
  });
  route("DELETE", "/apps/:id/draft", "owner", async (ctx) => ({ ok: await registry.discardDraft(ctx.params.id ?? "") }));
  route("POST", "/apps/:id/report", "collaborator", async (ctx) =>
    ({ app: found(await registry.reportMount(ctx.params.id ?? "", AppMountReportSchema.parse(await body(ctx)))) }));
  // Sharing with the firm and taking an app away are the device owner's choices, made in the app.
  route("POST", "/apps/:id/share", "owner", async (ctx) => ({ app: await shareApp(config, ctx.params.id ?? "") }));
  route("DELETE", "/apps/:id/share", "owner", async (ctx) => ({ app: await unshareApp(config, ctx.params.id ?? "") }));
  // After the routes of an app, so that an app named "firm" keeps its own.
  route("POST", "/apps/firm/:hubId", "owner", async (ctx) =>
    setFirmAppAdded(config, ctx.params.hubId ?? "", z.strictObject({ added: z.boolean() }).parse(await body(ctx)).added));
  route("DELETE", "/apps/:id", "owner", async (ctx) => {
    const app = found(await registry.getApp(ctx.params.id ?? "") ?? await registry.getDraft(ctx.params.id ?? ""));
    if (app.origin === "firm") throw new ApiError(409, "app_from_firm", "This app comes from your firm. Remove it under the firm's apps in the App library.");
    await registry.removeApp(app.id);
    return { ok: true };
  });
}
