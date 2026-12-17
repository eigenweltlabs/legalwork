import { timeMemberContactId } from "./time-member-identity.js";
import { ownTimeMember, timeMembers, timeMemberContact } from "./time-members.js";
import { acceptPrivateProposal, bookPrivateManualDraft, captureProfile, type BookingAuthority } from "../time-capture/routes.js";
import { privateBookingRevisionSchema } from "./timesheet-schema.js";
import { registerTimesheetRoutes } from "./timesheet-routes.js";
import { registerExternalRoutes } from "./external.js";
import { linkChangesSchema, taskBacklinks, taskLinkIds } from "./task-links.js";
import { taskStore } from "../task-store.js";
import { calendarStore } from "../calendar/store.js";
import { scheduleTaskSync } from "../task-records.js";
import { taskActorOf } from "../tasks-api.js";
import { beginTaskObservation } from "../time-capture/activity-workday.js";
import { firstSyncStatus, pendingLocalRecord, assignLocalRecords, localDirectoryRows, editLocalCopy, createLocalRelated, firmChoiceIds } from "./first-sync.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { BackOfficeQueryPageSchema } from "../views/schema.js";
import { queryDirectoryRecords } from "./dashboard-query.js";
import { queryBackOfficeRecords, readableRecordsById, readableRecordsOf } from "./record-query.js";
import { ONLINE_BILLING_OBJECTS, billingDown, billingDownMark, isUnreachable } from "./billing-online.js";
import { firmBillingMembers, holdBilling, holdImportBilling, holdLinkedBilling, onlineRecordQuery, onlineReport } from "./billing-reads.js";
import { firmBillingRecords } from "./firm-reads.js";
import { projectFilePath } from "../project-file-schema.js";
import { projectBackOfficeReferencesOnline, projectReferenceDirectory } from "./project-references.js";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { attachFile, attachedFile, historicalFile, fileFromHistory, fileField } from "./files.js";
import { loadAttachedFile } from "./file-sync.js";
import { BACK_OFFICE_FILE_LIMIT, BACK_OFFICE_ITEM_SCREEN_FIELDS, accessRulesChanged, canonicalBackOfficeAudit, withKnownAccessRules, BackOfficeAccessRuleSchema, BackOfficeCreateBatchSchema, BackOfficeModelSchema, BackOfficeSharingSchema, backOfficeRoleAllows, builtInBackOfficeObject, isInternalBackOfficeObject } from "./schema.js";
import { accessRuleState, firmAccessRule, firmMembers, modelWithAccessRule, recordSharing } from "./sharing.js";
import {
  readableBackOfficeRecord,
  type BackOfficeRecord,
} from "./schema.js";
import { randomUUID } from "node:crypto";
import {
  backOfficePlatform,
  syncInRequest,
  scheduleBackOfficeSync,
  previewBackOfficePublish,
  publishBackOffice,
} from "./sync.js";
import { z } from "zod";
import { ApiError } from "../errors.js";
import {
  addRoute,
  type Route,
  type RequestContext,
} from "../routes/registry.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { backOfficeStore, refuseAgentAccessChange, refuseExternalChange, type BackOfficeStore } from "./store.js";
import { backOfficeAccess, refreshBackOfficeActor, backOfficeDirectoryIdentity as directoryIdentity } from "./access.js";
import { previewImport, applyImport, importPlanOf } from "./import.js";
import { announceSyncChange } from "../app-sync-events.js";
import {
  localBackOfficeHistoryPage,
  localBackOfficeHistoryExport,
  platformBackOfficeHistory,
} from "./history.js";
import { BackOfficeValueSchema, BackOfficeHistoryTargetSchema, BackOfficeRecordQuerySchema } from "./schema.js";
import {
  BackOfficeAuditHeadSchema,
  BackOfficeHistoryExportSchema,
} from "./schema.js";
import { verifyBackOfficeHistoryExport } from "./history-export.js";
import { eraseRecord, eraseRefusal } from "./erase.js";
import { workspaceContentPath } from "../project-storage-paths.js";
import { readProjectDetails } from "../project-store.js";
import { projectSyncStore } from "../project-sync-store.js";
import { changeLocalProjectLink, localProjectLinks, ownedLocalProjects } from "./local-project-links.js";
import { linkedProjects, localProjectWorkspaces, syncProjectRecords } from "./project-records.js";
import { appRefused, requestAppGrant, type AppGrant } from "../apps/access.js";

/**
 * The Back Office routes an app's calls arrive on (`?app=<id>`). Each checks
 * the object against what the app asks for in its app.json; every other
 * route refuses a call made in an app's name.
 */
const APP_ROUTES = new Set(["GET ", "GET /record-page", "POST /query", "POST /records"]);
/** What an app may ask the record query: a type it may read, page by page; no search, filter or sort (they read linked names). */
const AppQuerySchema = BackOfficeRecordQuerySchema.pick({ objectId: true, archived: true, limit: true, cursor: true }).strict();


/** Projects records are made, archived and restored with their projects, never on their own (docs/back-office.md, "Project records"). */
const projectRecordRefused = () => new ApiError(400, "back_office_project_record",
  "A project's record is created with its project (Projects > Create project) and removed with it. Here you can change its fields.");
/** A project's notes, Tabular Reviews and folder connections are written in their project (project-item-records.ts); here only the fields the firm added. */
const PROJECT_ITEMS: Readonly<Record<string, string>> = {
  notes: "Notes are written in their project.", reviews: "Tabular Reviews are made in their project.", reviewRuns: "Tabular Reviews are made in their project.",
  folderConnections: "Folders are connected in their project.",
};
/** Refuses creating, archiving or restoring a project item, or changing its built-in fields (`existing`: the record changed). */
function refuseProjectItem(objectId: string, change: { create?: unknown; archived?: unknown; values?: unknown } = {}, existing: BackOfficeRecord | null = null) {
  if (!Object.hasOwn(PROJECT_ITEMS, objectId)) return;
  const values = z.record(z.string(), BackOfficeValueSchema).safeParse(change.values ?? {}).data ?? {};
  const changed = (id: string) => canonicalBackOfficeAudit(values[id]) !== canonicalBackOfficeAudit(existing?.values[id] ?? null);
  if (!existing || change.create === true || (change.archived !== undefined && Boolean(change.archived) !== Boolean(existing.archivedAt)) ||
      Object.keys(values).some(id => BACK_OFFICE_ITEM_SCREEN_FIELDS[objectId].includes(id) && changed(id)))
    throw new ApiError(400, "back_office_project_item", PROJECT_ITEMS[objectId]);
}

/** The task record `id` of the task directory, which must be this directory. */
async function taskOf(config: ServerConfig, scope: string, id: string) {
  const tasks = await taskStore(config);
  const record = tasks.scope === scope ? tasks.findRecord(id) : null;
  if (!record) throw new ApiError(404, "native_link_missing", "This record is unavailable.");
  return record;
}
/** The calendar store, when this directory is the calendar's. */
async function calendarIn(config: ServerConfig, scope: string) {
  const calendar = await calendarStore(config);
  if (calendar.scope !== scope) throw new ApiError(409, "back_office_directory_changed", "Calendar entries are kept in another directory right now. Open them in the Calendar.");
  return calendar;
}
/** A link source: a task, or a deadline (any calendar entry) by its record id; `projectKey` is no longer read. */
const sourceSchema = z.object({ kind: z.enum(["task", "deadline"]), sourceId: z.uuid(), projectKey: z.string().max(200) });
const sharedRefused = (objectId: string) => new ApiError(400, "back_office_task_record", objectId === "tasks"
  ? "A task is shared through its project, or else with your firm or its creator and its assignee."
  : "A calendar entry is shared through its project's calendar.");

const TaskRecordInputSchema = z.object({
  id: z.uuid(), create: z.boolean().optional(), revision: z.number().int().nonnegative(), archived: z.boolean().optional(),
  values: z.record(z.string(), BackOfficeValueSchema).default({}), expectedValues: z.record(z.string(), BackOfficeValueSchema).optional(),
});

/** A calendar entry saved in Back Office: through the calendar store, as the Calendar saves one. */
async function saveCalendarRecord(config: ServerConfig, scope: string, body: Record<string, unknown>) {
  if (["sharing", "access", "members"].some(key => body[key] !== undefined)) throw sharedRefused("calendarEntries");
  const record = (await calendarIn(config, scope)).saveRecord(TaskRecordInputSchema.parse(body));
  announceSyncChange(config, "projects");
  return record;
}

/** A task saved in Back Office: through the task store, as the Tasks screen saves one, with its time capture. */
async function saveTaskRecord(config: ServerConfig, scope: string, body: Record<string, unknown>, host: boolean) {
  if (["sharing", "access", "members"].some(key => body[key] !== undefined)) throw sharedRefused("tasks");
  const input = TaskRecordInputSchema.parse(body);
  const tasks = await taskStore(config);
  if (tasks.scope !== scope) throw new ApiError(409, "back_office_directory_changed", "Tasks are kept in another directory right now. Open them in Tasks.");
  const author = taskActorOf(await readEigenweltConnection(config));
  const before = tasks.getTask(input.id);
  const capture = host && (input.create || Object.keys(input.values).length) ? await beginTaskObservation(config, { actor: { type: "host" } }, author.userId) : undefined;
  const record = tasks.saveRecord(input, author);
  const task = tasks.getTask(record.id);
  if (capture && task && (!before || task.updatedAt !== before.updatedAt))
    await capture(task, task.status === "done" && before?.status !== "done" ? "Completed task" : before ? "Updated task" : "Created task");
  announceSyncChange(config, "tasks");
  return record;
}

export function registerBackOfficeRoutes(options: {
  routes: Route[];
  config: ServerConfig;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBodyLimited: (
    request: Request,
    maxBytes: number,
  ) => Promise<Record<string, unknown>>;
  requireClientScope: (ctx: RequestContext, scope: TokenScope) => void;
  ensureWritable: (config: ServerConfig) => void;
  resolveWorkspace: (
    config: ServerConfig,
    id: string,
  ) => Promise<WorkspaceInfo>;
}) {
  // Read once per request: a read that runs again on a new copy (the route wrapper) reads the same body.
  const bodies = new WeakMap<RequestContext, Promise<Record<string, unknown>>>();
  const input = (ctx: RequestContext) => {
    const known = bodies.get(ctx);
    if (known) return known;
    const body = options.readJsonBodyLimited(ctx.request, 2 * 1024 * 1024);
    bodies.set(ctx, body);
    return body;
  };
  const route = (
    method: string,
    path: string,
    action: (
      ctx: RequestContext,
      store: BackOfficeStore,
      access: Awaited<ReturnType<typeof backOfficeAccess>> & { app: AppGrant | null },
    ) => Promise<unknown>,
    readOnly = method === "GET",
  ) => {
    addRoute(
      options.routes,
      method,
      path.startsWith("/workspace/") ? path : "/back-office" + path,
      "client",
      async (ctx) => {
        options.requireClientScope(
          ctx,
          readOnly ? "viewer" : "collaborator",
        );
        if (!readOnly) options.ensureWritable(options.config);
        const access = await backOfficeAccess(
          options.config,
          ctx.url.searchParams.get("scope") === "team"
            ? true
            : ctx.url.searchParams.get("scope") === "local"
              ? false
              : undefined,
        );
        if (ctx.request.headers.get("x-legalwork-agent"))
          access.actor = { ...access.actor, agentId: "back-office" };
        // A registered app's frame asks through the app window (`?app=<id>`): it gets what its app.json asks for,
        // and its writes are journaled as the app's.
        const app = await requestAppGrant(options.config, ctx.url);
        if (app) {
          if (!APP_ROUTES.has(`${method} ${path}`)) throw appRefused("Apps cannot use this part of Back Office.");
          if (!access.actor.agentId) access.actor = { ...access.actor, agentId: `app:${app.id}` };
        }
        let opened: BackOfficeStore | undefined;
        try {
          const store = opened = await backOfficeStore(options.config);
          store.checkIntegrity();
          store.requireAccount(access.scope, access.actor);
          store.restrictTeamAccess(access.scope, access.actor);
          const revocations = store.revocations(access.scope);
          const granted = Object.assign(access, { app });
          let result = await action(ctx, store, granted);
          // A sync round that ran meanwhile may have started this computer's copy anew. One that only let billing copies
          // go (a billing switch, held copies the firm has) leaves the answer standing. One that reduced access to
          // records (a record's sharing revoked): a read runs again on the new copy, so its rows are never of the copy
          // retired. A write stands: it is saved, and a 409 would tell the member it was not (the app sends /records
          // again on it). Its answer is what it wrote or a status. Account and permissions are checked again as they are now.
          if (readOnly && store.revokedSince(access.scope, access.actor.replicaId, revocations)) {
            const again = store.revocations(access.scope);
            await refreshBackOfficeActor(options.config, access.scope, access.actor);
            store.restrictTeamAccess(access.scope, access.actor);
            result = await action(ctx, store, granted);
            if (store.revokedSince(access.scope, access.actor.replicaId, again))
              throw new ApiError(409, "back_office_replica_changed", "The directory is updating.");
          }
          const replicaId = store.replicaId(access.scope);
          if (access.actor.replicaId && replicaId) access.actor.replicaId = replicaId;
          store.requireAccount(access.scope, access.actor);
          store.checkIntegrity();
          if (!readOnly) {
            announceSyncChange(options.config, "backOffice");
            if (access.scope !== "local")
              scheduleBackOfficeSync(options.config);
          }
          return result instanceof Response
            ? result
            : options.jsonResponse(result);
        } catch (error) {
          if (error instanceof z.ZodError)
            throw new ApiError(
              400,
              "back_office_input",
              "Check the Back Office input.",
              {
                issues: error.issues.map((issue) => ({
                  path: issue.path,
                  message: issue.message,
                })),
              },
            );
          throw error;
        } finally {
          // The billing copies this request held may go at the next round that agrees (store.pinBilling).
          opened?.releaseBilling(access.actor);
        }
      },
    );
  };
  registerTimesheetRoutes(options.config, route, input);
  // Records from another system: a type's source, this computer's access key, Update now, a record's details.
  registerExternalRoutes(options.config, route, input);
  // Verifying an existing export remains available when the local database
  // cannot be opened. It does not read or mutate the Back Office store.
  addRoute(
    options.routes,
    "POST",
    "/back-office/history/verify",
    "client",
    async (ctx) => {
      options.requireClientScope(ctx, "viewer");
      try {
        const body = z
          .object({
            exported: BackOfficeHistoryExportSchema,
            trustedHeads: z.array(BackOfficeAuditHeadSchema).default([]),
          })
          .parse(
            await options.readJsonBodyLimited(ctx.request, 32 * 1024 * 1024),
          );
        return options.jsonResponse(
          verifyBackOfficeHistoryExport(body.exported, body.trustedHeads),
        );
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(
          400,
          "back_office_history_verification",
          "The history export failed verification.",
          {
            reason:
              error instanceof z.ZodError
                ? "The export format is invalid."
                : error instanceof Error
                  ? error.message
                  : "The signature or proof chain is invalid.",
          },
        );
      }
    },
  );
  // Read online: the firm's billing records a local record's links may name (they have a copy here), read at the firm
  // when connected; offline none (first-sync.ts, firmChoiceIds).
  const firmChoices = async (store: BackOfficeStore, scope: string, objectId: string) => {
    if (!store.billingOnline(scope)) return [];
    const wanted = [...firmChoiceIds(store, scope, objectId)].filter(([target, ids]) => ONLINE_BILLING_OBJECTS.includes(target) && ids.length);
    const found: BackOfficeRecord[] = [];
    for (const [target, ids] of wanted) found.push(...await firmBillingRecords(options.config, ids, [target], false).catch((error: unknown) => {
      if (isUnreachable(error)) return [];
      throw error;
    }));
    return found;
  };
  route("GET", "", async (ctx, store, access) => {
    const { scope, actor } = access;
    if (scope !== "local" && ctx.url.searchParams.has("manifest")) {
      scheduleBackOfficeSync(options.config);
    } else if (scope !== "local") {
      await syncInRequest(options.config, scope, actor);
    }
    const metadata = {
      scope,
      captureProfileId: (await captureProfile(options.config, access)).profileId,
      directoryId: await directoryIdentity(options.config, scope, store),
      model: store.model(scope),
      orderedListFields: store.supportsOrderedListFields(scope),
      permissions: actor,
      ...(scope !== "local" && actor.principalKey ? { firstSync: { ...firstSyncStatus(store, scope, actor), firm: (await readEigenweltConnection(options.config)).account?.orgName ?? scope } } : {}),
      views: store.views(scope),
      sync: store.syncState(scope, actor),
      // This computer's own types LegalWork gave a new ID, whichever directory is open (docs/back-office.md).
      ...access.app ? {} : { movedObjects: store.objectMoves("local") },
    };
    const archivedObject = ctx.url.searchParams.get("archivedObject") || undefined;
    // This computer's records not at the firm yet (first sync), of one type: the app shows them beside the firm's.
    const localObject = access.app ? null : ctx.url.searchParams.get("pendingLocalObject");
    const local = localObject && (!archivedObject || archivedObject === localObject) && metadata.firstSync && (metadata.firstSync.unassigned || metadata.firstSync.waiting)
      ? localDirectoryRows(store, scope, actor, localObject, Boolean(archivedObject), await firmChoices(store, scope, localObject)) : {};
    // The directory without its records: those are read by POST /query and /record-page?ids= (docs/back-office.md, "Record query").
    return { ...metadata, ...local };
  });
  route("POST", "/moved-objects/seen", async (_ctx, store) => {
    store.markObjectMoves("local", "seen");
    return { ok: true };
  });
  route("POST", "/dashboard-query", async (ctx, store, { scope, actor }) => {
    const query = BackOfficeQueryPageSchema.parse(await input(ctx));
    if (query.directoryId !== await directoryIdentity(options.config, scope, store))
      throw new ApiError(409, "back_office_directory_changed", "Open this dashboard from its original Back Office directory.");
    if (scope !== "local") {
      await syncInRequest(options.config, scope, actor);
    }
    // Billing read online: the rows of a billing type and the billing records named are read at the firm.
    if (store.billingOnline(scope)) return onlineReport(options.config, store, scope, actor, query, ctx.url.searchParams.get("links") === "1");
    const model = store.model(scope);
    // The type itself, read in pages (its rows are aggregated and sorted as a whole); of linked types only the records named.
    const result = queryDirectoryRecords(model, actor, (objectId) => [...readableRecordsOf(store, scope, actor, objectId),
      ...query.includeArchived ? readableRecordsOf(store, scope, actor, objectId, { archived: true }) : []],
    query, ctx.url.searchParams.get("links") === "1", id => {
      const target = store.raw(scope, id);
      return !target || !store.canRead(scope, target, actor, model);
    }, (objectId, ids) => readableRecordsById(store, scope, actor, ids, { archived: query.includeArchived }).filter(record => record.objectId === objectId));
    return result;
  }, true);
  // One page of one type, filtered, searched and sorted (docs/back-office.md, "Record query").
  route("POST", "/query", async (ctx, store, { scope, actor, app }) => {
    if (scope !== "local") scheduleBackOfficeSync(options.config);
    const body = await input(ctx);
    // Billing read online: the billing types at the firm, the names of billing records others link to from there.
    const read = (query: unknown) => store.billingOnline(scope) ? onlineRecordQuery(options.config, store, scope, actor, BackOfficeRecordQuerySchema.parse(query))
      : queryBackOfficeRecords(store, scope, actor, query);
    if (!app) return read(body);
    const query = AppQuerySchema.safeParse(body);
    if (!query.success) throw appRefused("Apps read the records of one type page by page, without search, filters or sorting.");
    app.requireRead(query.data.objectId);
    // To an app, records of a type it may not read are not there, not even by title.
    const page = await read(query.data);
    return { ...page, links: page.links.filter(link => app.reads(link.objectId)) };
  }, true);
  // Records by id, at most 100: linked names, and an app's record by id.
  route("GET", "/record-page", async (ctx, store, {scope, actor, app}) => {
    const ids = z.array(z.string().uuid()).min(1).max(100).parse(ctx.url.searchParams.get("ids")?.split(","));
    const directoryId = await directoryIdentity(options.config, scope, store);
    const model = store.model(scope);
    const archivedObject = ctx.url.searchParams.get("archivedObject");
    // Billing read online: a billing record this computer does not hold is looked up at the firm, in the state asked
    // (archived with archivedObject, else active) and of the type the caller names (`objectId`): one request with the
    // type, at most four without; none for a type that is not billing. Without the firm the rows held here come, and
    // the ids not looked up are `unavailable` (billingOffline): the batch never fails as a whole.
    const named = archivedObject ?? ctx.url.searchParams.get("objectId");
    const types = named ? ONLINE_BILLING_OBJECTS.filter(type => type === named) : ONLINE_BILLING_OBJECTS;
    const asked = ids.filter(id => !store.raw(scope, id));
    let down: unknown = null;
    const online = store.billingOnline(scope) && types.length && asked.length ? await firmBillingRecords(options.config, asked, types, Boolean(archivedObject))
      .catch((error: unknown) => { if (isUnreachable(error)) { down = error; return []; } throw error; }) : [];
    const firm = new Map(online.map(record => [record.id, record]));
    const rows = ids.flatMap(id => {
      const held = firm.get(id);
      if (held) {
        if (app && !app.reads(held.objectId)) return [];
        if (Boolean(held.archivedAt) !== Boolean(archivedObject) || (archivedObject && held.objectId !== archivedObject)) return [];
        return [{ record: held }];
      }
      const record = store.raw(scope, id);
      const object = record && model.objects.find(item => item.id === record.objectId);
      if (!record || !object || object.archived || !store.canRead(scope, record, actor)) return [];
      // To an app, a record of an object it may not read is not there.
      if (app && !app.reads(record.objectId)) return [];
      if (Boolean(record.archivedAt) !== Boolean(archivedObject) || (archivedObject && record.objectId !== archivedObject)) return [];
      const visible = readableBackOfficeRecord(record, object, actor);
      return [{ record: visible }];
    });
    return { directoryId, permissions: actor, rows, ...down ? { unavailable: asked, ...billingDownMark(down) } : {} };
  });
  route(
    "POST",
    "/records/:id/files/:field",
    async (ctx, store, { scope, actor }) => {
      const body = z
        .union([
          z.object({
            objectId: z.string().optional(),
            name: z.string(),
            dataBase64: z
              .string()
              .regex(
                /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
              ),
          }),
          z.object({
            objectId: z.string().optional(),
            source: z.object({
              workspaceId: z.string(),
              path: projectFilePath,
            }),
          }),
        ])
        .parse(
          await options.readJsonBodyLimited(
            ctx.request,
            Math.ceil((BACK_OFFICE_FILE_LIMIT * 4) / 3) + 4096,
          ),
        );
      await holdBilling(options.config, store, scope, actor, [ctx.params.id], body.objectId ? [body.objectId] : undefined);
      fileField(
        store,
        scope,
        actor,
        ctx.params.id,
        ctx.params.field,
        true,
        body.objectId,
      );
      let name: string, bytes: Uint8Array;
      if ("source" in body) {
        const workspace = await options.resolveWorkspace(
          options.config,
          body.source.workspaceId,
        );
        const root = await realpath(workspaceContentPath(workspace));
        const path = await realpath(join(root, body.source.path));
        const inside = relative(root, path);
        if (
          isAbsolute(body.source.path) ||
          isAbsolute(inside) ||
          inside === ".." ||
          inside.startsWith(`..${sep}`)
        )
          throw new ApiError(
            403,
            "back_office_file",
            "Choose a file inside an accessible project.",
          );
        const info = await stat(path);
        if (!info.isFile() || info.size > BACK_OFFICE_FILE_LIMIT)
          throw new ApiError(
            413,
            "back_office_file_size",
            "Choose a file up to 10 MB.",
          );
        name = basename(path);
        bytes = await readFile(path);
      } else {
        name = body.name;
        bytes = Buffer.from(body.dataBase64, "base64");
      }
      return {
        file: await attachFile(
          options.config,
          store,
          scope,
          actor,
          ctx.params.id,
          ctx.params.field,
          name,
          bytes,
          body.objectId,
        ),
      };
    },
  );
  route(
    "GET",
    "/records/:id/files/:field/:file",
    async (ctx, store, { scope, actor }) => {
      const eventId = z.string().uuid().nullable().parse(ctx.url.searchParams.get("eventId"));
      if (!eventId) await holdBilling(options.config, store, scope, actor, [ctx.params.id]);
      let file;
      if (eventId && scope !== "local") {
        const exported = BackOfficeHistoryExportSchema.parse(await platformBackOfficeHistory(options.config, store, scope, { type: "record", id: ctx.params.id }, { limit: 100, cursor: null, export: true }, actor.principalKey));
        file = fileFromHistory(exported.body.items, ctx.params.id, ctx.params.field, ctx.params.file, eventId);
        if (!file) throw new ApiError(404, "back_office_file", "This historical attachment is unavailable with your current access.");
      } else file = eventId ? historicalFile(store, scope, actor, ctx.params.id, ctx.params.field, ctx.params.file, eventId) : attachedFile(
        store,
        scope,
        actor,
        ctx.params.id,
        ctx.params.field,
        ctx.params.file,
      );
      const bytes = await loadAttachedFile(options.config, scope, file, actor.principalKey, { store, actor, ...(eventId ? { eventId } : {}) });
      return new Response(new Uint8Array(bytes), {
        headers: {
          "Content-Type": file.contentType,
          "Content-Length": String(file.size),
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
  );
  // With each member's contact id in People, so the time sheet reads those contacts by id, not all people.
  route("GET", "/time-members", async (_ctx, _store, { scope, actor }) => ({
    members: (await timeMembers(options.config, scope, actor)).map(member => ({ ...member, contactId: timeMemberContactId(scope, member.userId) })),
  }));
  route("POST", "/records", async (ctx, store, { scope, actor, app }) => {
    const { directoryId, expectedUserId, expectedPrincipalKey, expectedReplicaId, privateProposal, privateDraft, timekeeperUserId, ...body } = await input(ctx);
    if (app) {
      // An app saves a record of an object it may change, as itself: nothing on a colleague's behalf, no private draft, no local copy.
      if ([privateProposal, privateDraft, timekeeperUserId, body.localSource, body.localCopy].some((value) => value !== undefined))
        throw appRefused("Apps save records as they are.");
      app.requireWrite(typeof body.objectId === "string" ? body.objectId : "");
      // The record it changes is one of that object: the ID of another object's record is refused, not rewritten.
      const stored = typeof body.id === "string" ? store.raw(scope, body.id) : null;
      if (stored && stored.objectId !== body.objectId) app.requireWrite(stored.objectId);
    }
    if ((expectedUserId !== undefined && actor.userId !== expectedUserId) ||
        (expectedPrincipalKey !== undefined && actor.principalKey !== expectedPrincipalKey) ||
        (directoryId !== undefined && directoryId !== await directoryIdentity(options.config, scope, store)))
      throw new ApiError(409, "back_office_directory_changed", "These changes could not be saved with the current account.");
    if (expectedReplicaId !== undefined && actor.replicaId !== expectedReplicaId)
      throw new ApiError(409, "back_office_replica_changed", "The directory is updating.");
    // Read online, a billing record and the billing records it links to anew are fetched and held first (holdBilling).
    if (typeof body.id === "string" && body.create !== true) await holdBilling(options.config, store, scope, actor, [body.id], typeof body.objectId === "string" ? [body.objectId] : undefined);
    await holdLinkedBilling(options.config, store, scope, actor, [body]);
    // A task is written as the Tasks screen writes it (task-store.ts).
    if (body.objectId === "tasks") return { record: await saveTaskRecord(options.config, scope, body, ctx.actor?.type === "host" && !ctx.agentAccess) };
    // A calendar entry as the Calendar writes it (calendar/store.ts).
    if (body.objectId === "calendarEntries") return { record: await saveCalendarRecord(options.config, scope, body) };
    // A project's record comes and goes with its project (project-records.ts): here its fields are edited, nothing more.
    const project = typeof body.id === "string" ? store.raw(scope, body.id) : null;
    refuseProjectItem(project?.objectId ?? String(body.objectId), body, project);
    if (body.objectId === "projects" && (project?.objectId !== "projects" || body.create === true || body.archived !== undefined))
      throw projectRecordRefused();
    const memberId = timekeeperUserId === undefined ? undefined : z.string().min(1).max(200).parse(timekeeperUserId);
    const existing = body.objectId === "timeEntries" && typeof body.id === "string" ? store.raw(scope, body.id) : null;
    if (body.objectId === "timeEntries" && body.archived === true) {
      if (ctx.agentAccess || actor.agentId)
        throw new ApiError(403, "time_entry_confirmation_required", actor.agentId?.startsWith("app:")
          ? "Apps cannot remove saved time entries. Remove the entry in Time tracking."
          : "Remove saved time entries through the Timekeeping chat's remove_entry action. Each removal requires user confirmation.");
      if (existing && body.revision !== existing.revision)
        throw new ApiError(409, "time_entry_changed", "This time entry changed. Review it again before removing it.");
    }
    const timekeeper = z.object({ timekeeper: z.string().optional().nullable() }).safeParse(body.values);
    const ownContact = timeMemberContactId(scope, actor.userId);
    const needsRoster = (memberId !== undefined && memberId !== actor.userId) || (existing?.values.timekeeper && existing.values.timekeeper !== ownContact)
      || (existing && !existing.values.timekeeper && existing.ownerId !== actor.userId)
      || (timekeeper.success && timekeeper.data.timekeeper && timekeeper.data.timekeeper !== ownContact);
    const canAssignMember = body.objectId === "timeEntries" && actor.edit && !ctx.agentAccess && !actor.agentId;
    const roster = canAssignMember && needsRoster
      ? await timeMembers(options.config, scope, actor) : [];
    const member = canAssignMember && memberId === actor.userId
      ? await ownTimeMember(options.config, scope, actor) : roster.find(person => person.userId === memberId);
    if (memberId && !member) throw new ApiError(403, "time_member", "Your firm has not delegated time entry for this person.");
    const recordableWorkers = new Set(roster.map(person => person.userId));
    const save = (record: unknown) => {
      if (existing && body.archived === true && store.raw(scope, existing.id)?.revision !== body.revision)
        throw new ApiError(409, "time_entry_changed", "This time entry changed. Review it again before removing it.");
      if (!member) return store.saveRecord(scope, actor, record, undefined, recordableWorkers);
      const value = z.object({ values: z.record(z.string(), BackOfficeValueSchema) }).passthrough().parse(record);
      return store.transaction(() => store.saveRecord(scope, actor, { ...value,
        values: { ...value.values, timekeeper: timeMemberContact(store, scope, actor, member) } }, undefined, recordableWorkers));
    };
    if (privateProposal !== undefined || privateDraft !== undefined) {
      if (ctx.actor?.type !== "host" || ctx.agentAccess || actor.agentId)
        throw new ApiError(403, "private_workday", "Confirm the private draft on its local device.");
      const record = z.strictObject({ id: z.uuid(), create: z.literal(true), revision: z.literal(0),
        objectId: z.literal("timeEntries"), values: z.record(z.string(), BackOfficeValueSchema) }).parse(body);
      const publish = async () => ({ record: save(record) });
      const identity = { user: actor.userId, scope, principal: actor.principalKey ?? "" };
      const authority: BookingAuthority<{ record: BackOfficeRecord }> = {
        request: { record, timekeeperUserId: memberId },
        resolve: async () => {
          store.requireAccount(scope, actor);
          const current = store.raw(scope, record.id);
          if (!current) return "uncommitted";
          const object = store.model(scope).objects.find(item => item.id === record.objectId && !item.archived);
          if (object && current.objectId === record.objectId && current.ownerId === actor.userId && store.canRead(scope, current, actor))
            return { booked: { record: readableBackOfficeRecord(current, object, actor) } };
        },
      };
      if (privateDraft !== undefined) {
        if (privateProposal !== undefined) throw new ApiError(400, "private_workday", "Choose one private draft to confirm.");
        const draft = privateBookingRevisionSchema.extend({ profileId: z.string() }).parse(privateDraft);
        return bookPrivateManualDraft(options.config, { ...identity, profileId: draft.profileId }, record.id, draft, publish, "record", authority);
      }
      const proposal = z.strictObject({ key: z.literal(record.id), digest: z.string().regex(/^[a-f0-9]{64}$/), profileId: z.string(),
        draftRevision: privateBookingRevisionSchema.shape.revision.optional() }).parse(privateProposal);
      // Reuse directory persistence, permissions, audit and sync. Only the confirmed
      // record fields and stable row ID are shared; the original and digest stay private.
      return acceptPrivateProposal(options.config, { ...identity, profileId: proposal.profileId }, proposal.key, proposal.digest,
        publish, "record", proposal.draftRevision === undefined ? undefined : { revision: proposal.draftRevision }, authority);
    }
    if (body.localSource !== undefined) {
      const source = z.object({ id: z.string().uuid(), objectId: z.string(), fields: z.array(z.string()).min(1).max(16) }).parse(body.localSource);
      return createLocalRelated(store, scope, actor, source, z.object({ id: z.string().uuid(), objectId: z.string(), values: z.record(z.string(), BackOfficeValueSchema) }).parse(body));
    }
    if (body.localCopy === true) {
      const local = z.object({
        id: z.string().uuid(), objectId: z.string(), revision: z.number().int().positive(),
        values: z.record(z.string(), BackOfficeValueSchema), expectedValues: z.record(z.string(), BackOfficeValueSchema).optional(), archived: z.boolean().optional(),
      }).parse(body);
      return editLocalCopy(store, scope, actor, local, await firmChoices(store, scope, local.objectId));
    }
    // Read online, a billing record's copy that went anyway (a round before this request's hold) is held once more.
    const record = await Promise.resolve().then(() => save(body)).catch(async (error: unknown) => {
      if (!(error instanceof ApiError && error.code === "back_office_record" && typeof body.id === "string" && store.billingOnline(scope) && !store.raw(scope, body.id))) throw error;
      await holdBilling(options.config, store, scope, actor, [body.id], typeof body.objectId === "string" ? [body.objectId] : undefined);
      return save(body);
    });
    // A project's record changed here: its project takes the change.
    if (record.objectId === "projects") void syncProjectRecords(options.config, new Set([record.id])).catch(() => undefined);
    return { record };
  });
  // Read online: the billing records a screen is about to change one by one (archive of a selection), fetched together
  // from the firm and held first (holdBilling), so each save does not ask the firm again.
  route("POST", "/billing-holds", async (ctx, store, { scope, actor }) => {
    const body = z.object({ objectId: z.string(), ids: z.array(z.string().uuid()).max(1000) }).parse(await input(ctx));
    await holdBilling(options.config, store, scope, actor, body.ids, [body.objectId]);
    return { ok: true };
  }, true);
  route("POST", "/records/batch", async (ctx, store, { scope, actor }) => {
    const { expectedUserId, expectedPrincipalKey, ...batch } = await input(ctx);
    const { directoryId, records } = BackOfficeCreateBatchSchema.parse(batch);
    if ((expectedUserId !== undefined && actor.userId !== expectedUserId) ||
        (expectedPrincipalKey !== undefined && actor.principalKey !== expectedPrincipalKey) ||
        directoryId !== await directoryIdentity(options.config, scope, store))
      throw new ApiError(409, "back_office_directory_changed", "The active Back Office directory changed.");
    await holdLinkedBilling(options.config, store, scope, actor, records);
    const ids = new Set<string>();
    return store.transaction(() => {
      for (const [index, record] of records.entries()) {
        try {
          if (ids.has(record.id)) throw new ApiError(400, "back_office_duplicate_id", "This ID occurs twice in the batch.");
          refuseProjectItem(record.objectId);
          if (isInternalBackOfficeObject(record.objectId, store.model(scope))) throw new ApiError(400, "back_office_object", "Internal objects cannot be imported.");
          if (record.objectId === "projects") throw projectRecordRefused();
          if (record.objectId === "tasks") throw new ApiError(400, "back_office_task_record", "Create tasks one at a time: in Tasks, or here with Add.");
          if (record.objectId === "calendarEntries") throw new ApiError(400, "back_office_calendar_record", "Create deadlines and events in a project's Calendar.");
          store.saveRecord(scope, actor, { ...record, create: true, revision: 0 });
          ids.add(record.id);
        } catch (error) {
          if (error instanceof ApiError)
            throw new ApiError(error.status, error.code, `Row ${index + 1}: ${error.message}`, { row: index + 1 });
          throw error;
        }
      }
      return { processed: records.length };
    });
  });
  route("POST", "/model/preview", async (ctx, store, { scope, actor }) => {
    const body = await input(ctx);
    return store.previewModel(
      scope,
      actor,
      body.model,
      z.number().int().nonnegative().parse(body.revision),
    );
  });
  route("PUT", "/model", async (ctx, store, { scope, actor }) => {
    const body = await input(ctx),
      revision = z.number().int().nonnegative().parse(body.revision);
    if (scope === "local")
      return { model: store.saveModel(scope, actor, body.model, revision) };
    if (!actor.model)
      throw new ApiError(
        403,
        "back_office_model",
        "Model administrator permission is required.",
      );
    store.requireAccount(scope, actor);
    const model = BackOfficeModelSchema.parse(body.model);
    if (accessRulesChanged(store.model(scope), withKnownAccessRules(store.model(scope), model))) refuseAgentAccessChange(actor);
    refuseExternalChange(store.model(scope), withKnownAccessRules(store.model(scope), model));
    store.requireModelSupport(scope, model);
    const snapshot = await backOfficePlatform(options.config, [
      {
        id: randomUUID(),
        kind: "model",
        baseRevision: revision,
        schemaRevision: revision,
        data: body.model,
      },
    ], actor.principalKey);
    const replicaId = store.receive(scope, snapshot, actor);
    if (replicaId) actor.replicaId = replicaId;
    if (snapshot.conflicts.length)
      throw new ApiError(
        409,
        "back_office_model",
        snapshot.conflicts[0].message,
      );
    return { model: snapshot.model };
  });
  // Access (docs/back-office.md, "Access"): a record's sharing, and a type's rule for new records.
  route("GET", "/records/:id/sharing", async (ctx, store, { scope, actor }) => {
    await holdBilling(options.config, store, scope, actor, [ctx.params.id]);
    return recordSharing(store, scope, actor, ctx.params.id);
  });
  route("GET", "/members", async (_ctx, _store, { scope, actor }) => ({ members: await firmMembers(options.config, scope, actor) }));
  // Who sees billing (the firm's `backOffice.billing`): read and set by firm administrators in the billing settings.
  route("GET", "/billing-members", async (_ctx, _store, { scope, actor }) => firmBillingMembers(options.config, scope, actor));
  route("PUT", "/billing-members", async (ctx, _store, { scope, actor }) => {
    if (actor.agentId) throw new ApiError(403, "back_office_billing_admin_only", "Only a firm administrator can choose who sees billing.");
    return firmBillingMembers(options.config, scope, actor, await input(ctx));
  });
  // Erase (docs/back-office.md, "Erase"): whether the record's panel offers it, and the erase.
  // A billing type cannot be erased: read online, its record is fetched so the refusal is the same as here.
  route("GET", "/records/:id/erase", async (ctx, store, { scope, actor }) => {
    await holdBilling(options.config, store, scope, actor, [ctx.params.id]);
    return { erasable: !actor.agentId && !(await eraseRefusal(options.config, store, scope, actor, ctx.params.id)).refusal };
  });
  route("POST", "/records/:id/erase", async (ctx, store, { scope, actor }) => {
    await holdBilling(options.config, store, scope, actor, [ctx.params.id]);
    return { record: await eraseRecord(options.config, store, scope, actor, ctx.params.id) };
  });
  route("PUT", "/records/:id/sharing", async (ctx, store, { scope, actor }) => {
    const body = z.object({ revision: z.number().int().positive(), sharing: BackOfficeSharingSchema }).parse(await input(ctx));
    await holdBilling(options.config, store, scope, actor, [ctx.params.id]);
    const record = store.raw(scope, ctx.params.id);
    if (!record || !store.canRead(scope, record, actor)) throw new ApiError(404, "back_office_record", "The record is unavailable.");
    if (record.objectId === "tasks" || record.objectId === "calendarEntries") throw sharedRefused(record.objectId);
    if (Object.hasOwn(PROJECT_ITEMS, record.objectId))
      throw new ApiError(400, "back_office_project_item", "Notes and Tabular Reviews are shared with the project's people in the project's Share dialog.");
    store.saveRecord(scope, actor, { id: record.id, objectId: record.objectId, revision: body.revision, values: {}, sharing: body.sharing });
    return recordSharing(store, scope, actor, record.id);
  });
  route("GET", "/objects/:object/access-rule", async (ctx, store, { scope, actor }) => accessRuleState(store, scope, actor, ctx.params.object));
  route("PUT", "/objects/:object/access-rule", async (ctx, store, { scope, actor }) => {
    // The rule, or for matters "Create a project with every new matter".
    const body = z.union([z.object({ revision: z.number().int().nonnegative(), rule: BackOfficeAccessRuleSchema }),
      z.object({ revision: z.number().int().nonnegative(), createProjects: z.boolean() })]).parse(await input(ctx));
    refuseAgentAccessChange(actor);
    const model = modelWithAccessRule(store.model(scope), ctx.params.object, body);
    if (scope === "local") store.saveModel(scope, actor, model, body.revision);
    else {
      if (!actor.admin) throw new ApiError(403, "rule" in body ? "back_office_access_rule" : "back_office_create_projects",
        "rule" in body ? "Only firm administrators can change who sees new records." : "Only firm administrators can change whether new matters get a project.");
      store.requireAccount(scope, actor);
      const snapshot = await backOfficePlatform(options.config, [{ id: randomUUID(), kind: "model", baseRevision: body.revision, schemaRevision: body.revision, data: model }], actor.principalKey);
      const replicaId = store.receive(scope, snapshot, actor);
      if (replicaId) actor.replicaId = replicaId;
      if (snapshot.conflicts.length) throw new ApiError(409, "back_office_model", snapshot.conflicts[0].message);
    }
    return accessRuleState(store, scope, actor, ctx.params.object);
  });
  // "Apply to existing": `apply: false` counts first (`changed`, and of those `privateToOthers`).
  route("POST", "/objects/:object/access-rule/apply", async (ctx, store, { scope, actor }) => {
    const { apply } = z.object({ apply: z.boolean() }).parse(await input(ctx));
    if (apply) refuseAgentAccessChange(actor);
    if (scope === "local") return store.applyAccessRule(scope, actor, ctx.params.object, apply);
    const result = await firmAccessRule(options.config, actor, { objectId: ctx.params.object, rule: accessRuleState(store, scope, actor, ctx.params.object).rule, apply });
    if (result.applied) {
      await syncInRequest(options.config, scope, actor);
    }
    return result;
  });
  route("POST", "/views", async (ctx, store, { scope, actor }) => ({
    view: store.saveView(scope, actor, await input(ctx)),
  }));
  route("GET", "/audit/:id", async (ctx, store, { scope, actor }) => {
    // Read online, a billing record not held here is held first, as for its other paths (offline: billing offline, not 404).
    await holdBilling(options.config, store, scope, actor, [ctx.params.id]);
    return { history: store.history(scope, actor, ctx.params.id) };
  });
  route("GET", "/history/:type/:id", async (ctx, store, { scope, actor }) => {
    const target = BackOfficeHistoryTargetSchema.parse({
      type: ctx.params.type,
      id: ctx.params.id,
    });
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .parse(ctx.url.searchParams.get("limit") ?? 50);
    const cursor = z
      .string()
      .uuid()
      .nullable()
      .parse(ctx.url.searchParams.get("cursor"));
    if (scope !== "local")
      return platformBackOfficeHistory(options.config, store, scope, target, {
        limit,
        cursor,
        export: false,
      }, actor.principalKey).catch((error: unknown) => {
        // Read online, the history of a billing record not held here is the firm's alone.
        if (store.billingOnline(scope) && target.type === "record" && !store.raw(scope, target.id) && isUnreachable(error)) throw billingDown(error);
        throw error;
      });
    return localBackOfficeHistoryPage(
      store,
      scope,
      actor,
      target,
      limit,
      cursor,
    );
  });
  route(
    "GET",
    "/history/:type/:id/export",
    async (ctx, store, { scope, actor }) => {
      const target = BackOfficeHistoryTargetSchema.parse({
        type: ctx.params.type,
        id: ctx.params.id,
      });
      return scope === "local"
        ? localBackOfficeHistoryExport(store, scope, actor, target)
        : platformBackOfficeHistory(options.config, store, scope, target, {
            limit: 50,
            cursor: null,
            export: true,
          }, actor.principalKey);
    },
  );
  route("POST", "/import/preview", async (ctx, store, { scope, actor }) => {
    const body = z
      .object({
        objectId: z.string(),
        csv: z.string().max(1_000_000),
        mapping: z.record(z.string(), z.string()),
      })
      .parse(await input(ctx));
    refuseProjectItem(body.objectId);
    await holdImportBilling(options.config, store, scope, actor, body.objectId, body.mapping);
    return previewImport(
      store,
      scope,
      actor,
      body.objectId,
      body.csv,
      body.mapping,
    );
  });
  route("POST", "/import/apply", async (ctx, store, { scope, actor }) => {
    const planId = z.string().uuid().parse((await input(ctx)).planId);
    // Read online: the firm is read again for the plan (a sync since may have let the records it held go).
    const plan = importPlanOf(planId);
    if (plan) await holdImportBilling(options.config, store, scope, actor, plan.objectId, plan.mapping);
    return { records: applyImport(store, scope, actor, planId) };
  });
  route("GET", "/sync/pending", async (_ctx, store, { scope, actor }) => {
    let current: BackOfficeRecord[] = [];
    try {
      current = (await backOfficePlatform(options.config, [], actor.principalKey)).records;
    } catch {
      /* Keep local proposals readable while offline. */
    }
    const model = store.model(scope);
    /** The readable active record of each id, trimmed, as the whole directory listed them. */
    const linked = (ids: unknown[]) => {
      const found = new Map(readableRecordsById(store, scope, actor, ids.filter(id => typeof id === "string")).map(record => [record.id, record]));
      return (id: unknown) => typeof id === "string" ? found.get(id) : undefined;
    };
    return {
      changes: store.pending(scope, 100, actor).map((entry) => {
        if (entry.change.kind !== "record")
          return {
            id: entry.change.id,
            error: entry.error,
            summary:
              entry.change.kind === "model"
                ? "Data model update"
                : "Saved view update",
            currentRevision: null,
            comparison: [],
          };
        const intent = store.queuedRecordIntent(scope, entry.change.id, actor),
          object = model.objects.find(
            (object) => object.id === intent.record.objectId,
          );
        if (!object)
          return {
            id: entry.change.id,
            error: entry.error,
            summary: "Record update",
            currentRevision: null,
            comparison: [],
          };
        const proposed = readableBackOfficeRecord(intent.record, object, actor),
          remote = current.find((record) => record.id === proposed.id);
        const display = (value: unknown, fieldId: string) => {
          if (fieldId === "projectId")
            return (
              options.config.workspaces.find(
                (workspace) => workspace.id === value,
              )?.name ?? "Linked project"
            );
          if (
            object.fields.find((field) => field.id === fieldId)?.type ===
            "relation"
          ) {
            const ids = (Array.isArray(value) ? value : [value]).filter(Boolean), record = linked(ids);
            return ids.map((id) => record(id)?.values.name ?? "Related record").join(", ");
          }
          return value === undefined || value === null
            ? "Empty"
            : typeof value === "object"
              ? JSON.stringify(value)
              : String(value);
        };
        return {
          id: entry.change.id,
          error: entry.error,
          summary:
            proposed.objectId === "projectLinks"
              ? "Matter and project relationship"
              : String(proposed.values.name ?? object.label),
          currentRevision: remote?.revision ?? null,
          comparison: intent.fields
            .filter((id) => Object.hasOwn(proposed.values, id))
            .map((id) => ({
              field:
                object.fields.find((field) => field.id === id)?.label ??
                "Field",
              proposed: display(proposed.values[id], id),
              current: remote ? display(remote.values[id], id) : null,
            })),
        };
      }),
    };
  });
  route("POST", "/sync/resolve", async (ctx, store, { scope, actor }) => {
    if (!actor.edit)
      throw new ApiError(
        403,
        "back_office_forbidden",
        "Directory editor permission is required.",
      );
    const body = z
      .object({
        id: z.string().uuid(),
        revision: z.number().int().nonnegative(),
      })
      .parse(await input(ctx));
    const intent = store.queuedRecordIntent(scope, body.id, actor),
      before = await backOfficePlatform(options.config, [], actor.principalKey),
      current = before.records.find((record) => record.id === intent.record.id);
    if (!current || current.revision !== body.revision)
      throw new ApiError(
        409,
        "back_office_conflict",
        "The team record changed. Review the comparison again.",
      );
    const data = {
      ...current,
      values: {
        ...current.values,
        ...Object.fromEntries(
          intent.fields.map((id) => [id, intent.record.values[id] ?? null]),
        ),
      },
      archivedAt: intent.metadata.includes("archive") ? intent.record.archivedAt : current.archivedAt,
      sourceId: intent.metadata.includes("sourceId") ? intent.record.sourceId : current.sourceId,
      access: intent.metadata.includes("sharing") ? intent.record.access : current.access,
      members: intent.metadata.includes("sharing") ? intent.record.members : current.members,
    };
    store.requireAccount(scope, actor);
    const operationId = randomUUID(),
      snapshot = await backOfficePlatform(options.config, [
        {
          id: operationId,
          kind: "record",
          baseRevision: current.revision,
          schemaRevision: before.model.revision,
          data,
          changedFields: intent.fields,
          changedMetadata: intent.metadata,
        },
      ], actor.principalKey);
    if (!snapshot.accepted.includes(operationId))
      throw new ApiError(
        409,
        "back_office_conflict",
        snapshot.conflicts[0]?.message ??
          "The team record could not be updated.",
      );
    store.discardQueued(scope, body.id, actor);
    const replicaId = store.receive(scope, snapshot, actor);
    if (replicaId) actor.replicaId = replicaId;
    return { ok: true };
  });
  route("POST", "/sync/discard", async (ctx, store, { scope, actor }) => {
    store.discardQueued(
      scope,
      z
        .string()
        .uuid()
        .parse((await input(ctx)).id),
      actor,
    );
    await syncInRequest(options.config, scope, actor);
    return { ok: true };
  });
  route("POST", "/sync/assign-local", async (ctx, store, { scope, actor }) => {
    const body = z.object({ directoryId: z.string(), selection: z.string().length(64) }).parse(await input(ctx));
    if (scope === "local" || body.directoryId !== await directoryIdentity(options.config, scope, store))
      throw new ApiError(409, "back_office_directory_changed", "These records could not be shared with the current firm.");
    assignLocalRecords(store, scope, actor, body.selection);
    await syncInRequest(options.config, scope, actor);
    return { ok: true };
  });
  route("POST", "/sync/preview", async (_ctx, _store, { scope, actor }) => {
    const result = await previewBackOfficePublish(options.config);
    await refreshBackOfficeActor(options.config, scope, actor);
    return result;
  });
  route("POST", "/sync/publish", async (ctx, _store, { scope, actor }) => {
    const result = await publishBackOffice(
      options.config,
      z
        .string()
        .uuid()
        .parse((await input(ctx)).planId),
    );
    await refreshBackOfficeActor(options.config, scope, actor);
    return result;
  });
  route("POST", "/sync", async (_ctx, store, { scope, actor }) => {
    await syncInRequest(options.config, scope, actor);
    return store.syncState(scope, actor);
  });
  // The tasks and calendar entries that link to a record, by their link fields (record index).
  route("GET", "/native-linked/:id", async (ctx, store, { scope, actor }) => {
    const local = ctx.url.searchParams.get("localCopy") === "1";
    if (local && !pendingLocalRecord(store, scope, actor, ctx.params.id))
      throw new ApiError(404, "back_office_record_missing", "This record is unavailable.");
    return {
      links: ([["task", "tasks"], ["deadline", "calendarEntries"]] as const).flatMap(([kind, objectId]) =>
        taskBacklinks(store, local ? "local" : scope, actor, ctx.params.id, objectId)
          .map(record => ({ kind, sourceId: record.id, projectKey: "", recordId: ctx.params.id, title: String(record.values.name ?? "") }))),
    };
  });
  // A calendar entry's project on this computer (Open in calendar).
  route("GET", "/calendar-entries/:id/project", async (ctx, _store, { scope }) => ({ workspaceId: (await calendarIn(options.config, scope)).workspaceOfEntry(ctx.params.id) }));
  // A note's or Tabular Review's project on this computer (Open note, Open review), to a reader of its record:
  // the note's file there, a review's id.
  route("GET", "/project-items/:id", async (ctx, store, { scope, actor }) => {
    const record = store.raw(scope, ctx.params.id);
    const kind = record?.objectId === "notes" ? "note" : record?.objectId === "reviews" ? "review" : null;
    if (!record || !kind || !builtInBackOfficeObject(store.model(scope), record.objectId) || !store.canRead(scope, record, actor))
      throw new ApiError(404, "back_office_record_missing", "This record is unavailable.");
    const key = String(record.values.itemKey ?? ""), project = String(record.values.project ?? "").toLowerCase();
    const workspaceId = (await localProjectWorkspaces(options.config)).get(project) ?? null;
    const workspace = options.config.workspaces.find(item => item.id === workspaceId);
    return { workspaceId, kind, path: kind === "review" ? key.replace(/\.json$/, "") : workspace ? join(workspace.path, "Notes", key) : key };
  });
  route("GET", "/native-links", async (ctx, store, access) => {
    const params = ctx.url.searchParams;
    const source = sourceSchema.parse(Object.fromEntries(params));
    if (params.get("directoryId") !== await directoryIdentity(options.config, access.scope, store) || params.get("userId") !== access.actor.userId)
      throw new ApiError(409, "native_link_account", "The account changed.");
    if (source.kind === "task") return { ids: taskLinkIds(store, access.scope, access.actor, await taskOf(options.config, access.scope, source.sourceId)) };
    const entry = (await calendarIn(options.config, access.scope)).records.raw(access.scope, source.sourceId);
    if (entry?.objectId !== "calendarEntries" || !store.canRead(access.scope, entry, access.actor)) throw new ApiError(404, "native_link_missing", "This record is unavailable.");
    return { ids: taskLinkIds(store, access.scope, access.actor, entry) };
  });
  route("POST", "/native-links", async (ctx, store, access) => {
    const body = sourceSchema.extend(linkChangesSchema.shape).parse(await input(ctx));
    if (body.directoryId !== await directoryIdentity(options.config,access.scope,store) || body.userId !== access.actor.userId)
      throw new ApiError(409,"native_link_account","The account changed.");
    if (body.kind === "task") {
      const task = await taskOf(options.config, access.scope, body.sourceId);
      (await taskStore(options.config)).linkRecords(task.id, body.add, body.remove);
      scheduleTaskSync(options.config);
      announceSyncChange(options.config, "tasks");
    } else {
      (await calendarIn(options.config, access.scope)).linkRecords(body.sourceId, body.add, body.remove);
      announceSyncChange(options.config, "projects");
    }
    return { saved:true };
  });
  // A matter's or client's projects (its record: the project itself), each with its project on this computer, if any,
  // and whether this user may open one that is not (edit on its record).
  route("GET", "/linked-projects/:id", async (ctx, store, { scope, actor }) => {
    const pending = ctx.url.searchParams.get("localCopy") === "1";
    if (pending) {
      if (actor.agentId || ctx.agentAccess) throw appRefused("Open local projects in LegalWork.");
      const [sync, local] = await Promise.all([projectSyncStore(options.config), localProjectWorkspaces(options.config)]);
      const owned = ownedLocalProjects(sync.links(scope), scope, actor);
      const { projects, localProjects } = localProjectLinks(store, scope, actor, ctx.params.id, owned);
      return { localProjects, projects: projects.map(project => ({ ...project, workspaceId: local.get(project.id) ?? null, canOpen: false })) };
    }
    const record = store.raw(scope, ctx.params.id);
    if (!record || !store.canRead(scope, record, actor)) throw new ApiError(404, "back_office_record_missing", "This record is unavailable.");
    const field = record.objectId === "matters" ? "matters" : record.objectId === "clients" ? "clients" : null;
    const projects = field ? linkedProjects(store, scope, actor, record.id, field) : record.objectId === "projects" ? [record] : [];
    const local = await localProjectWorkspaces(options.config);
    const editable = (id: string) => { const raw = store.raw(scope, id); return Boolean(raw && backOfficeRoleAllows(store.role(scope, raw, actor), "edit")); };
    return {
      projects: projects.map(project => ({ id: project.id, name: String(project.values.name ?? ""),
        workspaceId: local.get(project.id) ?? null, canOpen: !local.has(project.id) && editable(project.id) })),
    };
  });
  route("POST", "/linked-projects/:id", async (ctx, store, { scope, actor }) => {
    if (actor.agentId || ctx.agentAccess) throw appRefused("Edit local project links in LegalWork.");
    const body = z.strictObject({
      directoryId: z.string(), expectedUserId: z.string(), expectedPrincipalKey: z.string(),
      projectId: z.uuid(), localProject: z.boolean(), add: z.boolean(), confirmedFollow: z.boolean(),
    }).parse(await input(ctx));
    if (scope === "local" || body.expectedPrincipalKey !== actor.principalKey || body.expectedUserId !== actor.userId ||
        body.directoryId !== await directoryIdentity(options.config, scope, store))
      throw new ApiError(409, "back_office_account_changed", "Reopen the record with the current account.");
    const owned = ownedLocalProjects((await projectSyncStore(options.config)).links(scope), scope, actor);
    return changeLocalProjectLink(store, scope, actor, owned, { ...body, recordId: ctx.params.id });
  });
  route("GET", "/projects", async () => ({
    projects: options.config.workspaces.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      path: workspace.path,
    })),
  }));
  addRoute(
    options.routes,
    "GET",
    "/workspace/:id/back-office/context",
    "client",
    async (ctx) => {
      options.requireClientScope(ctx, "viewer");
      const workspace = await options.resolveWorkspace(options.config, ctx.params.id);
      const details = await readProjectDetails(workspace.path);
      const team = ctx.url.searchParams.get("scope") === "team" ? true : ctx.url.searchParams.get("scope") === "local" ? false : undefined;
      return options.jsonResponse(await projectBackOfficeReferencesOnline(options.config, await projectReferenceDirectory(options.config, team), details.fields, details.projectId));
    },
  );
}
