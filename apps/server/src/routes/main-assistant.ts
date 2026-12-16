import { openTimekeepingProject, timekeepingProjectId } from "../time-capture/chat-project.js";
import { activeCaptureProfile, timekeepingEnabled, isTimekeepingProject, visibleTimekeepingProjects } from "../time-capture/profile.js";
import { workspaceContentPath } from "../project-storage.js";
import { registerAssistantChatRoutes } from "./assistant-chat.js";
import type { LauncherFolders } from "../launcher-folders.js";
import { projectBackOfficeReferences, projectReferenceDirectory } from "../back-office/project-references.js";
import { registerAssistantSessionRoutes } from "./assistant-sessions.js";
import type { AssistantSessionQueue } from "../assistant-session-queue.js";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { createAssistantEngineClient } from "../assistant-engine.js";
import { ApiError } from "../errors.js";
import { isMainAssistant, type MainAssistant } from "../main-assistant.js";
import { readProjectDetails } from "../project-store.js";
import type { ApprovalRequest, ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { registerLocalProject, createLocalProjectFolder } from "./workspaces.js";
import { addRoute, matchRoute, type RequestContext, type Route } from "./registry.js";
import { AssistantAvatarIconSchema, AssistantProfileSchema, AssistantSettingsSchema } from "../assistant-schema.js";
import { assistantSettingsCatalog, createAssistantSettingsContext } from "../assistant-settings.js";
import { assistantProactivityStore } from "../assistant-proactivity-store.js";
import { assertAssistantToolAccess } from "../assistant-tool-access.js";
import { projectMatch } from "../assistant-project-search.js";
import { searchFingerprint } from "../assistant-session-search.js";
import { assistantProjectOverview } from "../assistant-project-overview.js";
import { registerAssistantSearchRoutes } from "./assistant-search.js";
import { registerAssistantRecorderRoutes } from "./assistant-recorder.js";
import { copyAssistantFiles } from "../assistant-delegation-files.js";
import { recordAudit } from "../audit.js";
import { shortId } from "../utils.js";
import type { AssistantDelegations } from "../assistant-delegations.js";
import { ASSISTANT_DELEGATION_WAIT_INSTRUCTIONS, ConversationLanguageSchema } from "../assistant-handoff.js";
import { assistantHandoffParts } from "../assistant-handoff-message.js";
import { registerAssistantAttentionRoutes } from "./assistant-attention.js";
import { assistantRequestAuthority, assertAssistantDispatchAuthority, type AssistantSessionAccess } from "../assistant-session-access.js";
import { withSessionExecution } from "../session-execution-gate.js";
import { registerAssistantConversationRoutes } from "./assistant-conversations.js";
import { registerLauncherRoutes } from "./launcher.js";
import type { AssistantConversations } from "../assistant-conversations.js";
import type { AssistantSubmissions } from "../assistant-submissions.js";
import type { QuickActionStore } from "../launcher-actions.js";
import type { LauncherContextStore } from "../launcher-context.js";
import type { LauncherFileIndex } from "../launcher-file-index.js";
import type { DocumentPreparation } from "../document-preparation/service.js";
import { nativeDeliveryRejection } from "../native-delivery.js";
import { randomBytes } from "node:crypto";

const delegationSchema = z.object({
  workspaceId: z.string().min(1), sourceWorkspaceId: z.string().min(1), sourceSessionId: z.string().min(1),
  title: z.string().trim().min(1).max(160),
  conversationLanguage: ConversationLanguageSchema,
  prompt: z.string().trim().min(1).max(30000), scope: z.string().trim().min(1).max(8000),
  files: z.array(z.string().trim().min(1).max(4096)).max(20).optional(),
  initializeProject: z.boolean().optional(),
  model: z.object({ providerID: z.string().min(1), modelID: z.string().min(1) }).optional(),
});

export function registerMainAssistantRoutes(options: {
  routes: Route[]; config: ServerConfig; assistant: MainAssistant;
  delegations: AssistantDelegations;
  sessionQueue: AssistantSessionQueue;
  sessionAccess: AssistantSessionAccess;
  preparePrompt: (workspace: WorkspaceInfo, directory: string) => Promise<void>;
  conversations: AssistantConversations;
  submissions: AssistantSubmissions;
  quickActions: QuickActionStore;
  stagedContext: LauncherContextStore;
  fileIndex: LauncherFileIndex;
  searchFolders: LauncherFolders;
  preparation: DocumentPreparation;
  jsonResponse: (value: unknown, status?: number) => Response;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  ensureWritable: (config: ServerConfig) => void;
  requireClientScope: (ctx: RequestContext, scope: TokenScope) => void;
  guardLauncherWorkspace: (ctx: RequestContext, id: string, method: string) => Promise<void>;
  launcherFolderVisible: (ctx: RequestContext, path: string) => Promise<boolean>;
  launcherRecordingAccess: (ctx: RequestContext) => ReturnType<typeof import("../recording-access.js").recordingAccess>;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
  client: (workspace: WorkspaceInfo) => ReturnType<typeof createAssistantEngineClient>;
  changed: () => void;
  requireApproval: (ctx: RequestContext, input: Omit<ApprovalRequest, "id" | "createdAt" | "actor">) => Promise<void>;
}) {
  const resolveWorkspace = options.resolveWorkspace;
  options = { ...options, resolveWorkspace: (config, id) => { options.assistant.assertProjectAccess(id); return resolveWorkspace(config, id); } };
  const { config, assistant, routes, jsonResponse } = options;
  registerAssistantSearchRoutes({ ...options, canAccessProject: id => assistant.canAccessProject(id) });
  registerAssistantRecorderRoutes({ ...options, canAccessProject: id => assistant.canAccessProject(id) });
  registerAssistantAttentionRoutes(options);
  registerAssistantChatRoutes(options);
  registerAssistantSessionRoutes(options);
  registerAssistantConversationRoutes(options);
  registerLauncherRoutes(options);
  const accessible = (id: string) => options.resolveWorkspace(config, id);
  const write = (ctx: RequestContext) => { options.ensureWritable(config); options.requireClientScope(ctx, "collaborator"); };
  const summary = (workspace: WorkspaceInfo) => ({ id: workspace.id, name: (isMainAssistant(workspace) ? assistant.profile().name : null) ?? (workspace.displayName || workspace.name), path: workspace.path, contentPath: workspaceContentPath(workspace), preset: workspace.preset, workspaceType: workspace.workspaceType });
  const settingsContext = createAssistantSettingsContext(config, assistant);
  addRoute(routes, "POST", "/assistant/tool-access", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const input = z.object({ directory: z.string().min(1), tool: z.string().min(1), args: z.record(z.string(), z.unknown()) }).safeParse(await options.readJsonBodyLimited(ctx.request, 1024 * 1024));
    if (!input.success) throw new ApiError(400, "assistant_tool_access", "Provide the Assistant working directory, tool name and scope arguments.");
    await assertAssistantToolAccess(config, assistant, input.data.directory, input.data.tool, input.data.args);
    return jsonResponse({ ok: true });
  });
  addRoute(routes, "GET", "/assistant/settings", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    return jsonResponse({ settings: assistant.settings() });
  });
  addRoute(routes, "PATCH", "/assistant/settings", "client", async ctx => {
    write(ctx);
    // Settings govern the agent; changing them is a human settings action, not an agent tool.
    options.requireClientScope(ctx, "owner");
    const parsed = AssistantSettingsSchema.safeParse(await options.readJsonBodyLimited(ctx.request, 1024 * 1024));
    if (!parsed.success) throw new ApiError(400, "assistant_settings", "Check the Assistant instructions, selected resources and project access mode.");
    const catalog = parsed.data.resourceIds.length ? await assistantSettingsCatalog(config) : { resources: [] };
    return jsonResponse({ settings: assistant.updateSettings(parsed.data, catalog.resources) });
  });
  addRoute(routes, "GET", "/assistant/settings/catalog", "client", async ctx => {
    options.requireClientScope(ctx, "owner");
    return jsonResponse(await assistantSettingsCatalog(config));
  });
  addRoute(routes, "GET", "/assistant/settings/context", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    return jsonResponse({ context: `${await settingsContext()}\n\n${(await assistantProactivityStore(config)).context()}` });
  });
  addRoute(routes, "GET", "/assistant/access", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    return jsonResponse({ projectIds: (await visibleTimekeepingProjects(config, ctx.actor)).filter(project => assistant.canAccessProject(project.id)).map(project => project.id) });
  });
  addRoute(routes, "GET", "/assistant/access/:id", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    await accessible(ctx.params.id);
    return jsonResponse({ ok: true });
  });
  // Reuse project validation and audit logic, with an Assistant-specific access check first.
  for (const [method, path, target] of [["GET", "contents", "contents"], ["GET", "content", "content"], ["GET", "details", "setup"], ["PATCH", "metadata", "metadata"]]) {
    addRoute(routes, method, `/assistant/projects/:id/${path}`, "client", async ctx => {
      await accessible(ctx.params.id);
      const route = matchRoute(routes, method, `/workspace/${encodeURIComponent(ctx.params.id)}/project/${target}`);
      if (!route) throw new ApiError(404, "not_found", "Project tool unavailable.");
      return route.handler({ ...ctx, params: route.params });
    });
  }
  for (const path of ["calendar/:itemId", "search/files", "back-office/context", "project/metadata/:fieldId/options"]) {
    addRoute(routes, "GET", `/assistant/projects/:id/${path}`, "client", async ctx => {
      await accessible(ctx.params.id);
      const suffix = path.replace(":itemId", encodeURIComponent(ctx.params.itemId ?? "")).replace(":fieldId", encodeURIComponent(ctx.params.fieldId ?? ""));
      const route = matchRoute(routes, "GET", `/workspace/${encodeURIComponent(ctx.params.id)}/${suffix}`);
      if (!route) throw new ApiError(404, "not_found", "Project tool unavailable.");
      return route.handler({ ...ctx, params: route.params });
    });
  }
  addRoute(routes, "GET", "/assistant", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const workspace = config.workspaces.find(isMainAssistant);
    return jsonResponse({ workspace: workspace ? summary(workspace) : null, day: assistant.savedDay(), profile: assistant.profile(), onboarding: await assistant.onboarding() });
  });
  addRoute(routes, "GET", "/assistant/activity", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const workspace = config.workspaces.find(isMainAssistant);
    if (workspace) await accessible(workspace.id);
    return jsonResponse({ pending: workspace ? options.delegations.hasPendingWork(workspace.id) : false });
  });
  // Setup runs here before the member's first project exists: sign-in, model
  // providers and shared settings need a project's engine, and this project
  // exists for every member. No chat starts, so it needs no plan.
  addRoute(routes, "POST", "/assistant/workspace", "host", async ctx => {
    options.ensureWritable(config);
    if (ctx.request.body) {
      const body = await options.readJsonBodyLimited(ctx.request, 256 * 1024);
      if (body.projectFields !== undefined) assistant.updateProjectDefaults(body.projectFields);
    }
    const workspace = await assistant.workspace();
    return jsonResponse({ workspace: summary(workspace), profile: assistant.profile() });
  });
  addRoute(routes, "POST", "/assistant/current", "client", async ctx => {
    write(ctx);
    if (ctx.request.body) {
      const body = await options.readJsonBodyLimited(ctx.request, 256 * 1024);
      if (body.projectFields !== undefined) assistant.updateProjectDefaults(body.projectFields);
    }
    const { workspace, day } = await assistant.current();
    return jsonResponse({ workspace: summary(workspace), day, profile: assistant.profile() });
  });
  addRoute(routes, "GET", "/assistant/onboarding", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const workspace = config.workspaces.find(isMainAssistant);
    if (workspace) await accessible(workspace.id);
    return jsonResponse(await assistant.onboarding());
  });
  addRoute(routes, "POST", "/assistant/onboarding/view", "client", async ctx => {
    write(ctx);
    const workspace = config.workspaces.find(isMainAssistant);
    if (workspace) await accessible(workspace.id);
    return jsonResponse(await assistant.viewGreeting());
  });
  addRoute(routes, "POST", "/assistant/onboarding", "client", async ctx => {
    write(ctx);
    const workspace = config.workspaces.find(isMainAssistant);
    if (workspace) await accessible(workspace.id);
    const input = z.union([z.object({ name: z.string().trim().min(1).max(60) }).strict(), z.object({ icon: AssistantAvatarIconSchema.or(z.literal("dot")) }).strict()]).safeParse(await options.readJsonBodyLimited(ctx.request, 2000));
    if (!input.success) throw new ApiError(400, "assistant_onboarding", "Enter a name of up to 60 characters or choose an avatar.");
    return jsonResponse(await assistant.answerOnboarding(input.data));
  });
  addRoute(routes, "PATCH", "/assistant/profile", "client", async ctx => {
    write(ctx);
    const parsed = AssistantProfileSchema.safeParse(await options.readJsonBodyLimited(ctx.request, 2000));
    if (!parsed.success) throw new ApiError(400, "assistant_profile", "Choose an icon and a name of up to 60 characters.");
    return jsonResponse({ profile: await assistant.updateProfile(parsed.data) });
  });
  addRoute(routes, "POST", "/assistant/name", "client", async ctx => {
    write(ctx);
    const input = z.object({ name: z.string().trim().min(1).max(60) }).strict().safeParse(await options.readJsonBodyLimited(ctx.request, 2000));
    if (!input.success) throw new ApiError(400, "assistant_name", "Choose a name of up to 60 characters.");
    const onboarding = await assistant.setName(input.data.name);
    return jsonResponse({ ok: true, onboarding, showAvatarPicker: onboarding.step === "avatar" });
  });
  addRoute(routes, "GET", "/assistant/history", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const workspace = config.workspaces.find(isMainAssistant);
    const query = z.object({ before: z.iso.date().optional(), after: z.iso.date().optional(), limit: z.coerce.number().int().min(1).max(31).default(14) }).safeParse(Object.fromEntries(ctx.url.searchParams));
    if (!query.success) throw new ApiError(400, "assistant_history_query", "Use a date and a page size from 1 to 31.");
    if (!workspace) return jsonResponse({ days: [], nextBefore: null });
    await accessible(workspace.id);
    return jsonResponse({ workspaceId: workspace.id, ...assistant.history(workspace.id, query.data.before, query.data.limit, query.data.after) });
  });
  addRoute(routes, "GET", "/assistant/projects", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const query = z.object({ query: z.string().trim().max(300).default(""), limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(2000).optional() }).safeParse(Object.fromEntries(ctx.url.searchParams));
    if (!query.success) throw new ApiError(400, "project_query", "Use a search term and a page size from 1 to 50.");
    const fingerprint = searchFingerprint(query.data.query);
    let cursor: { fingerprint: string; score: number; id: string } | undefined;
    if (query.data.cursor) {
      try { cursor = z.object({ fingerprint: z.string(), score: z.number(), id: z.string() }).parse(JSON.parse(Buffer.from(query.data.cursor, "base64url").toString())); }
      catch { throw new ApiError(400, "project_cursor", "The project search cursor is invalid. Start a fresh search."); }
      if (cursor.fingerprint !== fingerprint) throw new ApiError(400, "project_cursor", "Keep the same query when following a cursor.");
    }
    const projects = [];
    const unavailable: string[] = [];
    const matches: { entry: WorkspaceInfo; score: number; match: string }[] = [];
    let referenceDirectory: ReturnType<typeof projectReferenceDirectory> | undefined;
    let backOfficeUnavailable = false;
    const local = (await visibleTimekeepingProjects(config, ctx.actor)).filter(entry => !isTimekeepingProject(entry) && assistant.canAccessProject(entry.id));
    // Search matter/client metadata as well as names, with bounded filesystem concurrency.
    for (let offset = 0; offset < local.length; offset += 16) {
      const batch = await Promise.all(local.slice(offset, offset + 16).map(async entry => {
        let match = projectMatch(summary(entry), query.data.query);
        if (query.data.query && (!match || match.match === "approximate")) {
          try {
            const allowed = await accessible(entry.id);
            const details = await readProjectDetails(allowed.path);
            let metadata = details.fields.filter(field => field.type !== "backoffice").map(field => field.value ?? "").join(" ");
            if (details.fields.some(field => field.type === "backoffice" && field.value)) {
              try {
                referenceDirectory ??= projectReferenceDirectory(config);
                const linked = projectBackOfficeReferences(await referenceDirectory, details.fields);
                metadata += " " + linked.records.flatMap(record => Object.values(record.values).filter(value => typeof value === "string" || typeof value === "number")).join(" ");
              } catch { backOfficeUnavailable = true; }
            }
            match = projectMatch(summary(entry), query.data.query, metadata);
          } catch { unavailable.push(entry.id); }
        }
        return match ? { entry, ...match } : null;
      }));
      for (const item of batch) if (item) matches.push(item);
    }
    const candidates = matches.filter(item => !cursor || item.score > cursor.score || item.score === cursor.score && item.entry.id.localeCompare(cursor.id, "en") > 0)
      .sort((a, b) => a.score - b.score || a.entry.id.localeCompare(b.entry.id, "en"));
    for (const { entry, score, match } of candidates) {
      try { projects.push({ ...summary(await accessible(entry.id)), match, score }); } catch { unavailable.push(entry.id); }
      if (projects.length > query.data.limit) break;
    }
    const items = projects.slice(0, query.data.limit);
    const last = items.at(-1);
    return jsonResponse({ projects: items, nextCursor: projects.length > query.data.limit && last ? Buffer.from(JSON.stringify({ fingerprint, score: last.score, id: last.id })).toString("base64url") : null,
      unavailable, backOfficeUnavailable, note: "Approximate matches are spelling suggestions, not confirmed identities. For a read-only status question, inspect the likely project's overview and state which project you used. Clarify genuinely ambiguous matches before starting or changing work. An empty task search does not mean a project is absent. If backOfficeUnavailable is true, linked-record metadata could not be searched; do not conclude no matching project exists." });
  });
  addRoute(routes, "GET", "/assistant/projects/:id/overview", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const input = z.object({ sessionLimit: z.coerce.number().int().min(1).max(10).default(5), taskLimit: z.coerce.number().int().min(1).max(50).default(15) }).safeParse(Object.fromEntries(ctx.url.searchParams));
    if (!input.success) throw new ApiError(400, "overview_query", "Use up to 10 recent chats and 50 tasks.");
    const workspace = await accessible(ctx.params.id);

    return jsonResponse(await assistantProjectOverview(config, workspace, options.client(workspace), input.data, ctx.request.signal));
  });
  addRoute(routes, "GET", "/assistant/projects/:id/sessions/:sessionId", "client", async ctx => {
    options.requireClientScope(ctx, "viewer");
    const workspace = await accessible(ctx.params.id);
    const client = options.client(workspace);
    const session = await client.session.get({ sessionID: ctx.params.sessionId }, { signal: AbortSignal.timeout(10000) });
    if (!session.data || resolve(session.data.directory) !== resolve(workspace.path)) throw new ApiError(404, "session_not_found", "Chat not found in this project.");
    const [statuses, todos] = await Promise.all([client.session.status({}, { signal: AbortSignal.timeout(10000) }), client.session.todo({ sessionID: ctx.params.sessionId }, { signal: AbortSignal.timeout(10000) })]);
    if (!statuses.data || !todos.data) throw new ApiError(502, "session_status_unavailable", "Chat status could not be read.");
    return jsonResponse({ session: session.data, status: statuses.data[ctx.params.sessionId] ?? { type: "idle" }, todos: todos.data,
      queuedMessages: options.sessionQueue.list({ workspaceId: workspace.id, sessionId: ctx.params.sessionId }) });
  });
  addRoute(routes, "POST", "/assistant/projects", "client", async ctx => {
    write(ctx);
    const access = assistant.settings().projectAccess;
    if (access.mode === "none" || access.mode === "include") throw new ApiError(403, "assistant_project_access_denied", "Allow access to new projects in Settings → Assistant before creating a project.");
    const parsed = z.object({ name: z.string().trim().min(1).max(120), sourceSessionId: z.string().min(1).max(200).optional() }).safeParse(await options.readJsonBodyLimited(ctx.request, 2000));
    if (!parsed.success) throw new ApiError(400, "project_name", "A project name is required.");
    // A request bound to an existing project cannot create another one, whatever captured material suggests.
    const bound = parsed.data.sourceSessionId ? await options.submissions.activeConstraint(parsed.data.sourceSessionId) : null;
    if (bound?.kind === "project") throw new ApiError(409, "delegation_target_constraint", "The user bound this request to an existing project. Work there instead of creating a new project.");
    const folder = await createLocalProjectFolder(config, parsed.data.name);
    const { workspace } = await registerLocalProject(config, { ...folder, name: parsed.data.name, preset: "starter", position: "last", projectFields: assistant.projectDefaults() });
    options.changed();
    return jsonResponse({ project: summary(workspace), details: await readProjectDetails(workspace.path) }, 201);
  });
  addRoute(routes, "POST", "/assistant/timekeeping-chat", "client", async ctx => {
    write(ctx);
    const authority = await assistantRequestAuthority(config, ctx.request, ctx.actor);
    if (authority.scope !== "owner" || !ctx.agentAccess || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(config.host))
      throw new ApiError(403, "timekeeping_private", "Use the local owner's Assistant to delegate timekeeping.");
    const source = config.workspaces.find(isMainAssistant);
    if (!source || resolve(source.path) !== resolve(ctx.agentAccess.directory))
      throw new ApiError(403, "assistant_only", "Open this chat from the main Assistant.");
    const owner = await activeCaptureProfile(config);
    if (!await timekeepingEnabled(owner.path)) throw new ApiError(403, "timekeeping_disabled", "Turn on time tracking in Settings.");
    const id = timekeepingProjectId(owner.profileId);
    assistant.assertProjectAccess(id);
    assertAssistantDispatchAuthority(authority, id);
    const workspace = await openTimekeepingProject(config, owner.profileId, options.changed);
    await accessible(workspace.id);
    const { day } = await assistant.projectDay(workspace);
    await accessible(workspace.id);
    return jsonResponse({ workspaceId: workspace.id, sessionId: day.sessionId, date: day.date });
  });
  addRoute(routes, "POST", "/assistant/delegate", "client", async ctx => {
    write(ctx);
    let authority = await assistantRequestAuthority(config, ctx.request, ctx.actor);
    const parsed = delegationSchema.safeParse(await options.readJsonBodyLimited(ctx.request, 50000));
    if (!parsed.success) throw new ApiError(400, "delegation_input", "Choose a project and provide a title, task, scope and conversationLanguage (e.g. en or de).");
    const input = parsed.data;
    const source = await accessible(input.sourceWorkspaceId);
    const workspace = await accessible(input.workspaceId);
    assertAssistantDispatchAuthority(authority, workspace.id);
    await options.sessionAccess.checkDirectory(workspace.path, authority);
    if (isMainAssistant(workspace)) throw new ApiError(400, "delegation_project", "Delegate project work to a project, not back to the assistant.");
    // An explicitly chosen project is an execution constraint enforced here, not a prompt suggestion.
    const bound = await options.submissions.activeConstraint(input.sourceSessionId);
    if (bound?.kind === "project" && bound.workspaceId !== workspace.id) throw new ApiError(409, "delegation_target_constraint", `The user bound this request to project ${bound.workspaceId}. Delegate there or ask the user to change the target.`);
    const sourceResult = await options.client(source).session.get({ sessionID: input.sourceSessionId }, { signal: AbortSignal.timeout(10000) });
    if (!sourceResult.data || resolve(sourceResult.data.directory) !== resolve(source.path)) throw new ApiError(400, "delegation_source", "The source chat is not in this project.");
    authority = await options.sessionAccess.captureSource(input.sourceSessionId, sourceResult.data.directory, authority);
    const previous = await options.client(source).session.messages({ sessionID: input.sourceSessionId, limit: 1 }, { signal: AbortSignal.timeout(10000) });
    const last = previous.data?.at(-1)?.info;
    const model = input.model ?? (last?.role === "assistant" ? { providerID: last.providerID, modelID: last.modelID } : last?.model);
    const files = await copyAssistantFiles(source.path, workspaceContentPath(workspace), input.files ?? [], paths => options.requireApproval(ctx, {
      workspaceId: workspace.id, action: "workspace.file.write", summary: `Copy ${paths.length} attached files into ${workspace.displayName || workspace.name}`,
      paths: paths.map(path => join(workspaceContentPath(workspace), path)),
    }), workspaceContentPath(source));
    for (const file of files) await recordAudit(workspace.path, {
      id: shortId(), workspaceId: workspace.id, actor: ctx.actor ?? { type: "remote" }, action: "workspace.file.write",
      target: join(workspaceContentPath(workspace), file.path), summary: `Copied from ${source.id}: ${file.sourcePath}`, timestamp: Date.now(),
    });
    if (isTimekeepingProject(workspace)) {
      const { day } = await assistant.projectDay(workspace);
      await options.sessionAccess.authorize(day.sessionId, workspace.path, authority);
      const delegation = { workspaceId: workspace.id, sessionId: day.sessionId, sourceWorkspaceId: source.id, sourceSessionId: input.sourceSessionId, title: input.title, projectName: workspace.name, scope: input.scope, conversationLanguage: input.conversationLanguage, model: model ?? null, authority };
      const handoff = assistantHandoffParts({ ...input, files, setupContext: "", sender: assistant.profile() });
      options.delegations.track(delegation);
      const receipt = await options.sessionQueue.submit({ workspaceId: workspace.id, sessionId: day.sessionId }, handoff.map(part => part.text).join("\n\n"), authority);
      options.changed();
      return jsonResponse({ ok: true, delegation: { workspaceId: workspace.id, sessionId: day.sessionId, projectName: workspace.name, title: input.title, status: receipt.state }, files, resultDelivery: "automatic", nextAction: ASSISTANT_DELEGATION_WAIT_INSTRUCTIONS });
    }
    // Metadata capture must not depend on the coordinator remembering a setup flag.
    const setupContext = `\n\n${input.initializeProject ? "This is a newly created project. " : ""}First use legalwork_project_get_details to discover its configured metadata fields and existing values. Read the provided source files and established client/perspective in the task. Fill missing source-supported client and matter metadata with legalwork_project_set_metadata using exact field IDs, types, options and the latest revision. For Back Office fields, use legalwork_back_office_discover to inspect the current model, reuse matching accessible records or create only missing evidence-backed items, use legalwork_project_reference_options, and save {directoryId,recordIds}. Never copy record names into reference values or create projectLinks records. Verify links with legalwork_project_back_office_context. Preserve existing values and leave uncertain fields empty. Cite the evidence in your result; do not invent a client relationship or legal deadline. Do not delay the requested work for optional unknown metadata. Then carry out the user's task below.`;
    const client = options.client(workspace);
    const created = await client.session.create({ title: input.title }, { signal: AbortSignal.timeout(10000) });
    if (!created.data) throw new ApiError(502, "delegation_create", "Could not create the project chat.");
    const session = created.data;
    if (resolve(session.directory) !== resolve(workspace.path)) throw new ApiError(502, "delegation_scope", "The engine created the chat outside the requested project.");
    const delegation = { workspaceId: workspace.id, projectName: workspace.displayName || workspace.name, sessionId: session.id, title: input.title, scope: input.scope, sourceSessionId: input.sourceSessionId, conversationLanguage: input.conversationLanguage };
    await options.sessionAccess.authorize(session.id, session.directory, authority);
    const messageTime = BigInt.asUintN(48, BigInt(Date.now()) * 4096n).toString(16).padStart(12, "0");
    const initialMessageId = `msg_${messageTime}${randomBytes(7).toString("hex")}`;
    options.delegations.track({ ...delegation, sourceWorkspaceId: source.id, model: model ?? null, authority, initialMessageId });
    try {
      const sent = await withSessionExecution(config, session.id, async () => {
        assertAssistantDispatchAuthority(await options.sessionAccess.prepare(session.id, session.directory, authority), workspace.id);
        await options.preparePrompt(workspace, session.directory);
        return client.session.promptAsync({ sessionID: session.id, messageID: initialMessageId, agent: "legalwork", model,
        parts: assistantHandoffParts({ ...input, files, setupContext, ...(isMainAssistant(source) ? { sender: assistant.profile() } : {}) }) }, { signal: AbortSignal.timeout(30000), throwOnError: true });
      });
      if (!sent.response.ok) throw new Error("Delivery was not confirmed.");
      options.changed();
      return jsonResponse({ ok: true, delegation: { ...delegation, status: "started" }, files,
        resultDelivery: "automatic", nextAction: ASSISTANT_DELEGATION_WAIT_INSTRUCTIONS });
    } catch (error) {
      const rejected = nativeDeliveryRejection(error);
      if (rejected) {
        options.delegations.rejectInitial(session.id, initialMessageId);
        options.changed();
        return jsonResponse({ ok: false, delegation: { ...delegation, status: "rejected", messageId: initialMessageId }, error: rejected.message, code: rejected.code }, rejected.status);
      }
      // Return the created chat even on an ambiguous delivery, so it can be inspected without duplicating work.
      return jsonResponse({ ok: false, delegation: { ...delegation, status: "delivery-unconfirmed", messageId: initialMessageId }, error: "Inspect this chat before retrying. Delivery could not be confirmed." });
    }
  });
}
