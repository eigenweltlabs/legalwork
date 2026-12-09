import type { CorpusFolderApproval, CorpusService } from "../corpus/service.js";
import { z } from "zod";
import { ApiError } from "../errors.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { addRoute, type RequestContext, type Route } from "./registry.js";
import { ReviewService } from "../reviews/service.js";
import { ReviewSessions } from "../reviews/sessions.js";
import { ReviewLibrary } from "../reviews/library.js";
import { ReviewSettingsSchema } from "../reviews/schema.js";
import { reviewWorkerContract, submitReviewWorker } from "../reviews/worker-authority.js";
import { authenticateWikiAgentRequest } from "../wiki/agent-access.js";
import { reviewExecutionActor } from "../reviews/execution-actor.js";
import { CiteCheckDefaultsStore, CiteCheckStore } from "../reviews/cite-check.js";
import { CreateCiteCheckItemSchema, RecordCiteCheckDecisionSchema, SaveCiteCheckProviderDefaultsSchema } from "@legalwork/types/cite-check";
import type { DocumentPreparation } from "../document-preparation/service.js";
import { runtimeStorageDir } from "../runtime-opencode-config-store.js";

export function registerReviewRoutes(options: {
  routes: Route[]; config: ServerConfig; reviews: ReviewService; corpus?: CorpusService; reviewSessions: ReviewSessions;
  preparation: DocumentPreparation;
  corpusFolders?: (ctx: RequestContext, workspace: WorkspaceInfo) => CorpusFolderApproval;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  ensureWritable: (config: ServerConfig) => void;
  requireClientScope: (ctx: RequestContext, scope: TokenScope) => void;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
}) {
  const { reviews } = options, library = new ReviewLibrary(options.config);
  const citeCheckDefaults = new CiteCheckDefaultsStore(runtimeStorageDir(options.config));
  const citeCheck = (workspace: WorkspaceInfo) => new CiteCheckStore(workspace.path, options.preparation, workspace.contentPath);
  const body = (ctx: RequestContext) => options.readJsonBodyLimited(ctx.request, 2 * 1024 * 1024);
  const route = (method: string, path: string, action: (ctx: RequestContext, workspace: WorkspaceInfo) => Promise<unknown>, readOnly = method === "GET") => {
    addRoute(options.routes, method, `/workspace/:id/reviews${path}`, "client", async ctx => {
      options.requireClientScope(ctx, readOnly ? "viewer" : "collaborator");
      if (!readOnly) options.ensureWritable(options.config);
      const workspace = await options.resolveWorkspace(options.config, ctx.params.id);
      try { return options.jsonResponse(await action(ctx, workspace)); }
      catch (error) {
        if (error instanceof z.ZodError) throw new ApiError(400, "review_input", "Check the review inputs.", { issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) });
        throw error;
      }
    });
  };
  route("GET", "/workers/:sessionId/contract", async (ctx, workspace) => {
    if (!(await authenticateWikiAgentRequest(options.config, ctx.request))?.reviewWorker)
      throw new ApiError(403, "review_worker_access_required", "This endpoint requires its active inference worker credential.");
    const claim = await reviewWorkerContract(options.config, workspace, ctx.params.sessionId);
    return { id: claim.id, schema: claim.schema, instructions: claim.instructions };
  });
  route("POST", "/workers/:sessionId/submit", async (ctx, workspace) => {
    if (!(await authenticateWikiAgentRequest(options.config, ctx.request))?.reviewWorker)
      throw new ApiError(403, "review_worker_access_required", "This endpoint requires its active inference worker credential.");
    return submitReviewWorker(options.config, workspace, ctx.params.sessionId, await ctx.request.json());
  });
  route("GET", "/corpus/:job", async (ctx, workspace) => {
    if (!options.corpus) throw new ApiError(503, "corpus_unavailable", "Corpus questions are unavailable.");
    const { jobId, status, question, kind, total, processed, counts } = await options.corpus.query(workspace, { jobId: ctx.params.job, waitSeconds: 0 });
    return { jobId, status, question, kind, total, processed, counts };
  });
  route("GET", "/corpus/:job/results", async (ctx, workspace) => {
    if (!options.corpus) throw new ApiError(503, "corpus_unavailable", "Corpus questions are unavailable.");
    return options.corpus.query(workspace, {
      jobId: ctx.params.job, waitSeconds: 0,
      ...(ctx.url.searchParams.has("answer") ? { answers: ctx.url.searchParams.getAll("answer") } : {}),
      offset: z.coerce.number().int().nonnegative().parse(ctx.url.searchParams.get("offset") ?? 0),
      limit: z.coerce.number().int().min(1).max(50).parse(ctx.url.searchParams.get("limit") ?? 20),
    });
  });
  route("POST", "/corpus/query", async (ctx, workspace) => {
    if (!options.corpus) throw new ApiError(503, "corpus_unavailable", "Corpus questions are unavailable.");
    const { requestId, ...input } = await body(ctx);
    return options.corpus.query(workspace, input, z.string().max(100).optional().parse(requestId), options.corpusFolders?.(ctx, workspace));
  });
  route("GET", "/settings", (_ctx, workspace) => reviews.capabilities(workspace));
  route("PUT", "/settings", async (ctx, workspace) => reviews.saveSettings(workspace, await body(ctx)));
  route("DELETE", "/settings", (_ctx, workspace) => reviews.resetDefaults(workspace));
  route("GET", "/library", async ctx => {
    const query = (ctx.url.searchParams.get("query") ?? "").toLocaleLowerCase();
    const entries = await library.list(ctx.url.searchParams.get("language") === "de" ? "de" : "en");
    return { entries: entries.filter(entry => `${entry.name} ${entry.description} ${entry.tags.join(" ")} ${entry.columns.map(column => column.question).join(" ")}`.toLocaleLowerCase().includes(query)) };
  });
  route("POST", "/library", async ctx => library.save(await body(ctx)));
  route("DELETE", "/library/:entry", async ctx => { await library.remove(ctx.params.entry); return { ok: true }; });
  route("GET", "", async (_ctx, workspace) => ({ reviews: await reviews.list(workspace) }));
  route("POST", "/wait", async (ctx, workspace) => reviews.wait(workspace, await body(ctx), ctx.request.signal), true);
  route("POST", "", async (ctx, workspace) => reviews.create(workspace, await body(ctx)));
  route("GET", "/cite-check/defaults", () => citeCheckDefaults.read());
  route("PUT", "/cite-check/defaults", async ctx => citeCheckDefaults.save(SaveCiteCheckProviderDefaultsSchema.parse(await body(ctx))));
  route("GET", "/cite-check", async (ctx, workspace) => {
    const draftPath = z.string().min(1).max(4096).parse(ctx.url.searchParams.get("draftPath"));
    return citeCheck(workspace).getOrCreate(draftPath);
  }, false);
  route("GET", "/cite-check/:document/items/:item/source", async (ctx, workspace) => {
    const page = z.coerce.number().int().positive().parse(ctx.url.searchParams.get("page"));
    return citeCheck(workspace).sourcePage(ctx.params.document, ctx.params.item, page, ctx.request.signal);
  });
  route("GET", "/:review", (ctx, workspace) => reviews.get(workspace, ctx.params.review));
  route("GET", "/:review/updates", (ctx, workspace) => reviews.changes(workspace, ctx.params.review,
    ctx.url.searchParams.has("revision") ? z.coerce.number().int().nonnegative().parse(ctx.url.searchParams.get("revision")) : undefined));
  route("POST", "/:review/rows/query", async (ctx, workspace) => reviews.queryRows(workspace, ctx.params.review, await body(ctx)), true);
  route("DELETE", "/:review", async (ctx, workspace) => {
    const input = z.strictObject({ revision: z.number().int().nonnegative() }).parse(await body(ctx));
    await reviews.remove(workspace, ctx.params.review, input.revision);
    return { ok: true };
  });
  route("GET", "/:review/session", (ctx, workspace) => options.reviewSessions.get(workspace, ctx.params.review));
  route("POST", "/:review/session", (ctx, workspace) => options.reviewSessions.open(workspace, ctx.params.review));
  route("GET", "/:review/results", (ctx, workspace) => {
    const params = ctx.url.searchParams;
    const many = (name: string) => params.has(name) ? params.getAll(name) : undefined;
    const number = (name: string) => params.has(name) ? Number(params.get(name)) : undefined;
    return reviews.results(workspace, ctx.params.review, { revision: number("revision"), offset: number("offset"), limit: number("limit"),
      documentIds: many("documentId"), columnKeys: many("columnKey"), statuses: many("status"), values: many("value"), query: params.get("query") ?? undefined });
  });
  route("POST", "/:review/results/query", async (ctx, workspace) => reviews.queryResults(workspace, ctx.params.review, await body(ctx)), true);
  route("PATCH", "/:review", async (ctx, workspace) => reviews.edit(workspace, ctx.params.review, await body(ctx)));
  route("GET", "/:review/settings", (ctx, workspace) => reviews.capabilities(workspace, ctx.params.review));
  route("PUT", "/:review/settings", async (ctx, workspace) => {
    const input = z.strictObject({ revision: z.number().int().nonnegative(), settings: ReviewSettingsSchema }).parse(await body(ctx));
    return reviews.saveSettings(workspace, input.settings, ctx.params.review, input.revision);
  });
  route("POST", "/:review/start", async (ctx, workspace) => reviews.start(workspace, ctx.params.review, await body(ctx), reviewExecutionActor(ctx.actor)));
  route("POST", "/:review/cancel", (ctx, workspace) => reviews.cancel(workspace, ctx.params.review));
  route("GET", "/:review/source/:document", (ctx, workspace) => reviews.verifySource(workspace, ctx.params.review, ctx.params.document, ctx.url.searchParams.get("sourceHash") ?? undefined));
  route("GET", "/:review/recognition/:document", (ctx, workspace) => reviews.recognitionPage(workspace, ctx.params.review, ctx.params.document, ctx.request.signal,
    ctx.url.searchParams.has("page") ? z.coerce.number().int().positive().parse(ctx.url.searchParams.get("page")) : undefined));
  route("GET", "/:review/source/:document/:column/:citation", (ctx, workspace) => reviews.citationPage(workspace, ctx.params.review, ctx.params.document, ctx.params.column,
    z.coerce.number().int().nonnegative().parse(ctx.params.citation), z.coerce.number().int().nonnegative().parse(ctx.url.searchParams.get("completedAt")), ctx.request.signal,
    ctx.url.searchParams.has("page") ? z.coerce.number().int().positive().parse(ctx.url.searchParams.get("page")) : undefined));

  route("POST", "/cite-check/:document/items", async (ctx, workspace) => {
    const input = CreateCiteCheckItemSchema.parse(await body(ctx));
    return citeCheck(workspace).addItem(ctx.params.document, input);
  });
  route("POST", "/cite-check/:document/decisions", async (ctx, workspace) => {
    const input = RecordCiteCheckDecisionSchema.parse(await body(ctx));
    const actor = ctx.actor?.clientId || ctx.actor?.type || "unknown reviewer";
    return citeCheck(workspace).decide(ctx.params.document, input.itemId, input.decision, input.note, actor);
  });
  route("PUT", "/cite-check/:document/providers", async (ctx, workspace) => {
    const input = SaveCiteCheckProviderDefaultsSchema.parse(await body(ctx));
    return citeCheck(workspace).saveProviders(ctx.params.document, input);
  });
}
