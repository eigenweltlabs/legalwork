import { BackOfficeModelSchema, BackOfficeRecordSchema, z } from "@legalwork/types/back-office";
import {
  APP_BRIDGE, AppBridgeParams, AppBridgeRequestSchema, AppBridgeResults, appCanRead, appCanWrite, appMay,
  type AppArea, type AppBridgeError, type AppBridgeRequest, type AppBridgeResponse, type AppContext, type AppDataArea, type AppSummary,
} from "@legalwork/types/apps";

import { LegalworkServerError, LegalworkTransportError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";

/**
 * The host side of an app's bridge: every call an app's frame makes arrives
 * here as a message, is checked against the contract and the app's declared
 * permissions, and only then forwarded: records to the Back Office routes the
 * app window itself uses, tasks, the calendar and the deadline calculator to
 * the app's own routes. The server checks the same permissions again. The
 * frame never sees the server, a token or an object of this window; it gets
 * plain data back.
 */
export type AppBridgeHost = {
  client: Pick<LegalworkServerClient, "backOffice" | "appData">;
  app: Pick<AppSummary, "id" | "permissions">;
  mode: AppContext["mode"];
  context: () => AppContext;
  toast: (message: string, tone: z.infer<(typeof AppBridgeParams)["ui.toast"]>["tone"]) => void;
  openRecord: (objectId: string, id: string) => void;
  openTask: (id: string, title: string) => void;
  /** Puts the text into the message box of the chat beside the app. False when there is no such chat. */
  askAssistant: (prompt: string) => boolean;
  /** Something was written through this bridge: a record, a task or a calendar entry. */
  onSaved: (area: AppDataArea) => void;
  /**
   * Asks the member, in LegalWork's own form beside the app, for one of the app's
   * secrets that has no value yet; true once one is saved. Absent where nobody can
   * be asked, such as a hidden check mount.
   */
  requestSecret?: (name: string) => Promise<boolean>;
};

/** What the schema read answers, as far as apps need it. */
export const AppDirectorySchema = z.object({
  directoryId: z.string().optional(),
  model: BackOfficeModelSchema,
  permissions: z.object({ edit: z.boolean(), model: z.boolean() }),
});
export type AppDirectory = z.infer<typeof AppDirectorySchema>;

const RecordReplySchema = z.object({ record: BackOfficeRecordSchema });
const QueryPageSchema = z.object({ records: z.array(BackOfficeRecordSchema), nextCursor: z.string().nullable() });
const RecordPageSchema = z.object({ rows: z.array(z.object({ record: BackOfficeRecordSchema })) });
const FieldConflictSchema = z.object({ record: BackOfficeRecordSchema, fields: z.array(z.string()) });

/** The directory is switching account or updating: nothing the app or the member did wrong. */
const DIRECTORY_MOVED = ["back_office_account_changed", "back_office_directory_changed", "back_office_replica_changed"];

class BridgeFailure extends Error {
  constructor(readonly failure: AppBridgeError) {
    super(failure.message);
  }
}

/** A reply of the server the bridge relies on. One that does not fit is LegalWork's problem, never the app's `bad_request`. */
function reply<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BridgeFailure({ code: "unknown", message: "LegalWork's server answered in a form the app window does not know." });
  return parsed.data;
}

/** Null when the app declared the object for this call; otherwise the refusal, naming the app.json key to add it to. */
export function appScopeError(app: Pick<AppSummary, "id" | "permissions">, access: "read" | "write", objectId: string): AppBridgeError | null {
  if (access === "read" ? appCanRead(app.permissions, objectId) : appCanWrite(app.permissions, objectId)) return null;
  return {
    code: "scope",
    message: access === "read"
      ? `The app "${app.id}" may not read "${objectId}". Add "${objectId}" to permissions.backOffice.read (or .write) in app.json and register the app again.`
      : `The app "${app.id}" may not change "${objectId}". Add "${objectId}" to permissions.backOffice.write in app.json and register the app again.`,
  };
}

const AREA: Record<AppArea, string> = { tasks: "tasks", calendar: "the calendar", project: "the project's details" };

/** Null when the app asked for this much of the area; otherwise the refusal, naming the app.json key to set. */
export function appAreaError(app: Pick<AppSummary, "id" | "permissions">, area: AppArea, access: "read" | "write"): AppBridgeError | null {
  if (appMay(app.permissions, area, access)) return null;
  return {
    code: "scope",
    message: access === "read"
      ? `The app "${app.id}" may not read ${AREA[area]}. Set permissions.${area} to "read"${area === "project" ? "" : ' (or "write")'} in app.json and register the app again.`
      : `The app "${app.id}" may not change ${AREA[area]}. Set permissions.${area} to "write" in app.json and register the app again.`,
  };
}

/** A failed call as the app sees it. Server messages are written for members, so they pass through. */
export function appBridgeError(error: unknown): AppBridgeError {
  if (error instanceof BridgeFailure) return error.failure;
  if (error instanceof z.ZodError)
    return { code: "bad_request", message: error.issues.map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`).join("; ") };
  if (error instanceof LegalworkTransportError) return { code: "unavailable", message: t("apps.bridge.unavailable") };
  if (!(error instanceof LegalworkServerError)) return { code: "unknown", message: error instanceof Error ? error.message : String(error) };
  const { status, code, message } = error;
  // The server's own check of what the app asks for in its app.json.
  if (code === "app_scope") return { code: "scope", message };
  // A secret the member has not entered yet: the app names it to them.
  if (code === "app_secret_missing") return { code: "secret_missing", message, details: z.object({ name: z.string() }).safeParse(error.details).data ?? {} };
  if (DIRECTORY_MOVED.includes(code) || [408, 429, 502, 503, 504].includes(status)) return { code: "unavailable", message: t("apps.bridge.unavailable") };
  // The deadline calculator refuses what its rules do not cover: `details.reason` says which way (missing_inputs, unsupported_rule, unsupported_scenario, outside_coverage).
  if (status === 422) return { code: "invalid", message, details: { reason: code } };
  if (status === 409) {
    const details = code === "back_office_field_conflict" ? FieldConflictSchema.safeParse(error.details) : null;
    return { code: "conflict", message, ...(details?.success ? { details: details.data } : {}) };
  }
  if (status === 401 || status === 403) return { code: "forbidden", message };
  // 410: a calendar entry that is in the trash.
  if (status === 404 || status === 410) return { code: "not_found", message };
  if (status === 400) return { code: "invalid", message };
  return { code: "unknown", message };
}

export function createAppBridge(host: AppBridgeHost) {
  const { client, app } = host;
  /** The directory the app's records live in, remembered from the last schema read. */
  let directoryId: string | null = null;

  const requireScope = (access: "read" | "write", objectId: string) => {
    const refusal = appScopeError(app, access, objectId);
    if (refusal) throw new BridgeFailure(refusal);
  };
  const requireArea = (area: AppArea, access: "read" | "write") => {
    const refusal = appAreaError(app, area, access);
    if (refusal) throw new BridgeFailure(refusal);
  };
  const requireLive = () => {
    if (host.mode === "check") throw new BridgeFailure({ code: "dry_run", message: "LegalWork is test-mounting the app: nothing is written." });
  };
  /** The project the app's tab is in, for a call that asks for exactly that one. */
  const requireProject = () => {
    const project = host.context().project;
    if (!project) throw new BridgeFailure({ code: "unavailable", message: t("apps.bridge.no_project") });
    return project;
  };
  const readTask = async (id: string) => reply(AppBridgeResults["tasks.get"], await client.appData(app.id, `/tasks/${encodeURIComponent(id)}`)).task;
  const readDirectory = async () => {
    const directory = reply(AppDirectorySchema, await client.backOffice("?schema=1", { app: app.id }));
    if (!directory.directoryId) throw new BridgeFailure({ code: "unavailable", message: t("apps.bridge.unavailable") });
    directoryId = directory.directoryId;
    return { ...directory, directoryId: directory.directoryId };
  };
  // With its type: a type that is not billing is never asked of the firm.
  const recordPage = async (id: string, objectId: string, archived = false) =>
    reply(RecordPageSchema, await client.backOffice(`/record-page?ids=${encodeURIComponent(id)}&${archived ? "archivedObject" : "objectId"}=${encodeURIComponent(objectId)}`, { app: app.id })).rows[0]?.record;

  async function call(request: AppBridgeRequest): Promise<unknown> {
    switch (request.method) {
      case "context.get":
        AppBridgeParams["context.get"].parse(request.params);
        return host.context();
      case "db.schema": {
        AppBridgeParams["db.schema"].parse(request.params);
        const directory = await readDirectory();
        return {
          directoryId: directory.directoryId,
          objects: directory.model.objects.filter((object) => !object.archived && appCanRead(app.permissions, object.id)),
          canEdit: directory.permissions.edit,
        };
      }
      case "db.list": {
        const params = AppBridgeParams["db.list"].parse(request.params);
        requireScope("read", params.objectId);
        // The type through the record query, a page at a time (the server holds the app to what it may read).
        const list = async () => {
          const records: z.infer<typeof BackOfficeRecordSchema>[] = [];
          let cursor: string | null = null;
          do {
            const page: z.infer<typeof QueryPageSchema> = reply(QueryPageSchema, await client.backOffice("/query", { method: "POST", app: app.id,
              body: { objectId: params.objectId, archived: params.archived, limit: 200, cursor } }).catch((error: unknown) => {
              // A type the reader may not read at all (billing without finance rights) has no records for them.
              if (error instanceof LegalworkServerError && error.code === "back_office_object_unavailable") return { records: [], nextCursor: null };
              throw error;
            }));
            records.push(...page.records);
            cursor = page.nextCursor;
          } while (cursor);
          // In the order they were created, as apps got them before (the query's order is by name).
          return records.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        };
        // A model change between two pages: read the type again from its first page, once.
        return { records: await list().catch((error: unknown) => {
          if (error instanceof LegalworkServerError && error.code === "back_office_query_cursor") return list();
          throw error;
        }) };
      }
      case "db.get": {
        const params = AppBridgeParams["db.get"].parse(request.params);
        requireScope("read", params.objectId);
        // The page lists what is in use; an archived record is read from its object's archive.
        const record = await recordPage(params.id, params.objectId) ?? await recordPage(params.id, params.objectId, true);
        return { record: record?.objectId === params.objectId ? record : null };
      }
      case "db.save": {
        const params = AppBridgeParams["db.save"].parse(request.params);
        requireScope("write", params.objectId);
        requireLive();
        const post = async () => reply(RecordReplySchema, await client.backOffice("/records", {
          method: "POST",
          app: app.id,
          body: {
            directoryId: directoryId ?? (await readDirectory()).directoryId,
            id: params.id,
            objectId: params.objectId,
            ...(params.create ? { create: true } : {}),
            revision: params.revision,
            values: params.values,
            ...(params.expectedValues ? { expectedValues: params.expectedValues } : {}),
            ...(params.archived === undefined ? {} : { archived: params.archived }),
          },
        }));
        const saved = await post().catch((error: unknown) => {
          if (!(error instanceof LegalworkServerError) || error.code !== "back_office_directory_changed") throw error;
          // The member's directory changed since the app read it: look again, once.
          directoryId = null;
          return post();
        });
        host.onSaved("records");
        return saved;
      }
      case "ui.toast": {
        const params = AppBridgeParams["ui.toast"].parse(request.params);
        if (host.mode === "live") host.toast(params.message, params.tone);
        return null;
      }
      case "ui.openRecord": {
        const params = AppBridgeParams["ui.openRecord"].parse(request.params);
        if (host.mode === "live") host.openRecord(params.objectId, params.id);
        return null;
      }
      case "ui.askAssistant": {
        const params = AppBridgeParams["ui.askAssistant"].parse(request.params);
        if (host.mode === "live" && !host.askAssistant(params.prompt))
          throw new BridgeFailure({ code: "unavailable", message: t(host.context().project ? "apps.bridge.ask_no_chat" : "apps.bridge.ask_no_project") });
        return null;
      }
      case "project.records": {
        AppBridgeParams["project.records"].parse(request.params);
        const project = host.context().project;
        // A page of its own belongs to no project, so no records are assigned.
        if (!project) return { records: [] };
        const assigned = reply(AppBridgeResults["project.records"], await client.appData(app.id, `/project-records?workspaceId=${encodeURIComponent(project.id)}`));
        return { records: assigned.records.filter((record) => appCanRead(app.permissions, record.objectId)) };
      }
      case "project.details": {
        AppBridgeParams["project.details"].parse(request.params);
        requireArea("project", "read");
        const { project, locale } = host.context();
        // A page of its own is open in no project.
        if (!project) return { project: null };
        const query = new URLSearchParams({ workspaceId: project.id, locale });
        return reply(AppBridgeResults["project.details"], await client.appData(app.id, `/project?${query}`));
      }
      case "tasks.list": {
        const params = AppBridgeParams["tasks.list"].parse(request.params);
        requireArea("tasks", "read");
        const query = new URLSearchParams();
        if (params.projectId) query.set("projectId", params.projectId);
        for (const status of params.statuses ?? []) query.append("status", status);
        return reply(AppBridgeResults["tasks.list"], await client.appData(app.id, `/tasks${query.size ? `?${query}` : ""}`));
      }
      case "tasks.get": {
        const params = AppBridgeParams["tasks.get"].parse(request.params);
        requireArea("tasks", "read");
        return { task: await readTask(params.id) };
      }
      case "tasks.save": {
        const params = AppBridgeParams["tasks.save"].parse(request.params);
        requireArea("tasks", "write");
        requireLive();
        const saved = reply(AppBridgeResults["tasks.save"], await client.appData(app.id, "/tasks", { method: "POST", body: params }));
        host.onSaved("tasks");
        return saved;
      }
      case "ui.openTask": {
        const params = AppBridgeParams["ui.openTask"].parse(request.params);
        requireArea("tasks", "read");
        if (host.mode !== "live") return null;
        const task = await readTask(params.id);
        if (!task) throw new BridgeFailure({ code: "not_found", message: t("apps.bridge.no_task") });
        host.openTask(task.id, task.title);
        return null;
      }
      case "deadlines.rules":
        AppBridgeParams["deadlines.rules"].parse(request.params);
        return reply(AppBridgeResults["deadlines.rules"], await client.appData(app.id, "/deadline-rules"));
      case "deadlines.calculate": {
        const params = AppBridgeParams["deadlines.calculate"].parse(request.params);
        // In a project's tab the project's own rules count too, as they do for its calendar.
        return reply(AppBridgeResults["deadlines.calculate"], await client.appData(app.id, "/deadline", { method: "POST", body: { workspaceId: host.context().project?.id ?? null, input: params.input } }));
      }
      case "calendar.list": {
        const params = AppBridgeParams["calendar.list"].parse(request.params);
        requireArea("calendar", "read");
        const projectId = params.projectId ?? ((params.scope ?? (host.context().project ? "project" : "all")) === "project" ? requireProject().id : null);
        const query = new URLSearchParams({ from: params.from, to: params.to, ...(projectId ? { workspaceId: projectId } : {}) });
        return reply(AppBridgeResults["calendar.list"], await client.appData(app.id, `/calendar?${query}`));
      }
      case "calendar.add":
      case "calendar.addDeadline": {
        const { projectId, ...entry } = request.method === "calendar.add" ? AppBridgeParams["calendar.add"].parse(request.params) : AppBridgeParams["calendar.addDeadline"].parse(request.params);
        requireArea("calendar", "write");
        requireLive();
        // The project the app names; else the one of its tab; on a page of its own, none: the entry then belongs to no project.
        const workspaceId = projectId === undefined ? host.context().project?.id ?? null : projectId;
        const added = reply(AppBridgeResults[request.method], await client.appData(app.id, "/calendar", { method: "POST", body: { ...entry, workspaceId } }));
        host.onSaved("calendar");
        return added;
      }
      case "calendar.update": {
        const params = AppBridgeParams["calendar.update"].parse(request.params);
        requireArea("calendar", "write");
        requireLive();
        const saved = reply(AppBridgeResults["calendar.update"], await client.appData(app.id, `/calendar/${encodeURIComponent(params.itemId)}`, {
          method: "PATCH", body: { workspaceId: params.projectId, revision: params.revision, values: params.values },
        }));
        host.onSaved("calendar");
        return saved;
      }
      case "calendar.confirm": {
        const params = AppBridgeParams["calendar.confirm"].parse(request.params);
        requireArea("calendar", "write");
        requireLive();
        const saved = reply(AppBridgeResults["calendar.confirm"], await client.appData(app.id, `/calendar/${encodeURIComponent(params.itemId)}/confirm`, {
          method: "POST", body: { workspaceId: params.projectId, revision: params.revision },
        }));
        host.onSaved("calendar");
        return saved;
      }
      case "calendar.remove": {
        const params = AppBridgeParams["calendar.remove"].parse(request.params);
        requireArea("calendar", "write");
        requireLive();
        await client.appData(app.id, `/calendar/${encodeURIComponent(params.itemId)}/remove`, { method: "POST", body: { workspaceId: params.projectId, revision: params.revision } });
        host.onSaved("calendar");
        return null;
      }
      case "projects.list": {
        AppBridgeParams["projects.list"].parse(request.params);
        // A project's name is in every task and calendar entry: an app that reads either may list the projects.
        if (!appMay(app.permissions, "tasks", "read") && !appMay(app.permissions, "calendar", "read"))
          throw new BridgeFailure({ code: "scope", message: `The app "${app.id}" may not list the projects. Set permissions.calendar or permissions.tasks to "read" (or "write") in app.json and register the app again.` });
        return reply(AppBridgeResults["projects.list"], await client.appData(app.id, "/projects"));
      }
      case "web.fetch": {
        const params = AppBridgeParams["web.fetch"].parse(request.params);
        // A hidden check mount reads, but sends nothing that could change something elsewhere.
        if (params.method !== "GET" && params.method !== "HEAD") requireLive();
        // A key the member has not entered yet: LegalWork asks them for it beside the app, once per key, then sends the request again.
        const asked = new Set<string>();
        for (;;) {
          try {
            return reply(AppBridgeResults["web.fetch"], await client.appData(app.id, "/web", { method: "POST", body: params }));
          } catch (error) {
            const missing = error instanceof LegalworkServerError && error.code === "app_secret_missing" ? z.object({ name: z.string() }).safeParse(error.details).data?.name : undefined;
            if (missing === undefined || asked.has(missing) || !host.requestSecret || !(await host.requestSecret(missing))) throw error;
            asked.add(missing);
          }
        }
      }
    }
  }

  /** Answers one message of the frame. Null for anything that is no request and cannot be answered. */
  return async function handle(message: unknown): Promise<AppBridgeResponse | null> {
    const request = AppBridgeRequestSchema.safeParse(message);
    if (!request.success) {
      const id = z.object({ lw: z.literal(APP_BRIDGE), id: z.number().int().nonnegative() }).safeParse(message);
      return id.success ? { lw: APP_BRIDGE, id: id.data.id, ok: false, error: { code: "bad_request", message: "This is not a call LegalWork knows." } } : null;
    }
    try {
      return { lw: APP_BRIDGE, id: request.data.id, ok: true, result: await call(request.data) };
    } catch (error) {
      return { lw: APP_BRIDGE, id: request.data.id, ok: false, error: appBridgeError(error) };
    }
  };
}

// Every mounted app frame hears that data changed: after a save through any
// bridge of this window, and when the server announces a change. A burst (a
// save and the server's announcement of it) reaches the frames once, with
// every area that changed in it.
const dataListeners = new Set<(areas: AppDataArea[]) => void>();
let dataChange: ReturnType<typeof setTimeout> | null = null;
const changedAreas = new Set<AppDataArea>();

export function onAppDataChanged(listener: (areas: AppDataArea[]) => void): () => void {
  dataListeners.add(listener);
  return () => {
    dataListeners.delete(listener);
  };
}

export function announceAppDataChanged(...areas: AppDataArea[]): void {
  for (const area of areas) changedAreas.add(area);
  dataChange ??= setTimeout(() => {
    dataChange = null;
    const changed = [...changedAreas];
    changedAreas.clear();
    if (changed.length) for (const listener of dataListeners) listener(changed);
  }, 150);
}
