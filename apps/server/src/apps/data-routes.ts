import type { CalendarItem, CalendarOccurrence, DeadlineCalculation } from "@legalwork/types/calendar";
import { z } from "zod";

import { brokerRequest } from "../agent-sandbox/network.js";
import { announceSyncChange } from "../app-sync-events.js";
import { projectBackOfficeReferencesOnline, projectReferenceDirectory } from "../back-office/project-references.js";
import { DEADLINE_SKILLS } from "../calendar/deadline-rules.js";
import { repeats } from "../calendar/ical.js";
import { calendarOccurrences, calendarVisible, globalCalendarOccurrences } from "../calendar/service.js";
import { calculateWithSkill } from "../calendar/skills.js";
import { calendarStore } from "../calendar/store.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ApiError } from "../errors.js";
import { isMainAssistant } from "../main-assistant.js";
import { isTimekeepingProject } from "../native-shared-values.js";
import { scheduleProjectSync } from "../project-sync.js";
import { projectFieldLabel } from "../project-schema.js";
import { readProjectDetails } from "../project-store.js";
import { addRoute, type RequestContext, type Route } from "../routes/registry.js";
import { taskStore, type Task, type TaskStatus } from "../task-store.js";
import { scheduleTaskSync } from "../task-records.js";
import { connectedTaskOrgId, parseTaskCreate, parseTaskPatch, taskActorOf } from "../tasks-api.js";
import { beginTaskObservation } from "../time-capture/activity-workday.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { globalSkillsDir } from "../workspace-files.js";
import { appGrant, type AppGrant } from "./access.js";
import { appWebRequest, appWebSecrets, redactedAnswer } from "./secrets.js";
import {
  AppBridgeParams, AppCalendarValuesSchema, AppTaskStatusSchema,
  type AppArea, type AppCalendarEntry, type AppDeadlineCalculation, type AppDeadlineInput, type AppDeadlineRule, type AppProject, type AppProjectDetails, type AppTask,
} from "./schema.js";

/**
 * What a registered app reaches of LegalWork besides Back Office: the member's
 * tasks, their calendar, the deadline calculator, their projects' names, what
 * the member filled in about a project and the records it is assigned to. Every route is the app's own (`/apps/:id/data/…`)
 * and checks first what its app.json asks for; the app window calls them when
 * the app's frame asks through the bridge, and nothing else does.
 *
 * Each route answers in the shape the bridge carries (packages/types/src/apps.ts),
 * so nothing of how LegalWork stores or syncs a task or an entry reaches an app.
 */

const appTask = (task: Task): AppTask => ({
  id: task.id, title: task.title, description: task.description, status: task.status, priority: task.priority, tags: task.tags,
  dueDate: task.dueDate, assigneeUserId: task.assigneeUserId, assigneeName: task.assigneeName, projectId: task.projectId ?? null,
  createdAt: task.createdAt, updatedAt: task.updatedAt,
});

/** The calculation as an app shows it: the result and how it was reached. A saved one's receipt carries the same. */
const appCalculation = (calculation: Pick<DeadlineCalculation, "rule" | "deadlineDay" | "cutoff" | "timeZone" | "trace" | "sources" | "skill" | "version"> & { input: unknown }): AppDeadlineCalculation => ({
  rule: calculation.rule, deadlineDay: calculation.deadlineDay, cutoff: calculation.cutoff, timeZone: calculation.timeZone,
  trace: calculation.trace, sources: calculation.sources, skill: calculation.skill, version: calculation.version,
  input: z.record(z.string(), z.json()).parse(calculation.input),
});

const originOf = (provenance: CalendarOccurrence["provenance"]): Pick<AppCalendarEntry, "origin" | "calculation"> =>
  provenance?.kind === "calculated" ? { origin: "calculated", calculation: appCalculation(provenance.calculation) } : { origin: provenance?.kind ?? "task", calculation: null };

/** `general`: the project that keeps the entries of no project (the assistant's own), if this computer has it. */
const appOccurrence = (occurrence: CalendarOccurrence, general: string | undefined): AppCalendarEntry => ({
  id: occurrence.id, itemId: occurrence.itemId, kind: occurrence.kind, title: occurrence.title, start: occurrence.start, end: occurrence.end,
  allDay: occurrence.allDay, timeZone: occurrence.timeZone, status: occurrence.status, projectId: occurrence.projectId, projectName: occurrence.projectName,
  general: occurrence.projectId !== null && occurrence.projectId === general,
  verified: occurrence.verified, recurring: occurrence.recurring, revision: occurrence.revision ?? null, ...originOf(occurrence.provenance),
});

/** An entry just saved, as the entry itself: of a series, its first day. */
function appEntry(item: CalendarItem, workspace: WorkspaceInfo): AppCalendarEntry {
  // Every entry an app saves has a start; one saved without it is a fault to report, never an entry to show.
  if (!item.start) throw new ApiError(500, "calendar_entry_incomplete", "The calendar entry was saved without its start.");
  return {
    id: item.id, itemId: item.id, kind: item.kind, title: item.title, start: item.start, end: item.end,
    allDay: item.start.length === 10, timeZone: item.timeZone, status: item.status, projectId: item.projectId, projectName: projectName(workspace),
    general: isMainAssistant(workspace),
    verified: item.verified, recurring: repeats(item), revision: item.revision, ...originOf(item.provenance),
  };
}

/** The rules the calculator knows, each with the jurisdiction skill that holds its tested code. */
const deadlineRules = (): AppDeadlineRule[] =>
  DEADLINE_SKILLS.flatMap((skill) => skill.rules.map((rule) => ({ rule, jurisdiction: skill.jurisdiction, timeZone: skill.timeZone, sources: skill.sources })));

function projectName(workspace: WorkspaceInfo) {
  return workspace.displayName?.trim() || workspace.name || workspace.id;
}

export function registerAppDataRoutes(options: {
  routes: Route[];
  config: ServerConfig;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBodyLimited: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
  requireClientScope: (ctx: RequestContext, scope: TokenScope) => void;
  ensureWritable: (config: ServerConfig) => void;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
  /** The project that keeps what belongs to no project (the assistant's own), created when first needed. */
  generalWorkspace: () => Promise<WorkspaceInfo>;
}) {
  const { config } = options;
  /** A route of an app's own. `needs` is what its app.json must ask for; null for what every registered app may do. */
  const route = (method: string, path: string, needs: { area: AppArea; access: "read" | "write" } | null, action: (ctx: RequestContext, app: AppGrant) => Promise<unknown>, readOnly = method === "GET") =>
    addRoute(options.routes, method, `/apps/:id/data${path}`, "client", async (ctx) => {
      options.requireClientScope(ctx, readOnly ? "viewer" : "collaborator");
      if (!readOnly) options.ensureWritable(config);
      const app = await appGrant(config, ctx.params.id ?? "");
      if (needs) app.require(needs.area, needs.access);
      try {
        return options.jsonResponse(await action(ctx, app));
      } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        throw new ApiError(400, "app_input", "Check the request.", { issues: error.issues.map((problem) => ({ path: problem.path, message: problem.message })) });
      }
    });
  const body = (ctx: RequestContext) => options.readJsonBodyLimited(ctx.request, 512 * 1024);
  /** The project a call names: one of this computer's, or the request is refused. */
  const project = (id: string | null | undefined) => {
    if (!id) throw new ApiError(400, "app_project", "Name the project.");
    return options.resolveWorkspace(config, id);
  };
  /** A project's calendar, as far as this member sees it. With no project: the calendar of what belongs to none. */
  const calendarOf = async (id: string | null | undefined) => {
    const workspace = id ? await project(id) : await options.generalWorkspace();
    if (!(await calendarVisible(config, workspace))) throw new ApiError(403, "calendar_not_shared", "Calendar sharing is disabled for this project.");
    return workspace;
  };
  const projectId = z.string().min(1).max(200);

  // --- The member's projects ------------------------------------------------------------------

  // For an app that lets the member choose a project. Their names are in every task and calendar entry, so an app that reads either may list them.
  route("GET", "/projects", null, async (_ctx, app) => {
    if (!app.may("tasks", "read") && !app.may("calendar", "read")) app.require("calendar", "read");
    // The assistant's own project is no choice: an entry without a project goes there by itself. Timekeeping projects are private to their owner.
    const projects: AppProject[] = config.workspaces.filter((workspace) => !isMainAssistant(workspace) && !isTimekeepingProject(workspace))
      .map((workspace) => ({ id: workspace.id, name: projectName(workspace) }));
    return { projects };
  });

  // --- Tasks ----------------------------------------------------------------------------------

  const taskAccess = async () => {
    const connection = await readEigenweltConnection(config);
    return { store: await taskStore(config), actor: taskActorOf(connection), orgId: connectedTaskOrgId(connection) };
  };
  const tasksChanged = () => {
    announceSyncChange(config, "tasks");
    scheduleTaskSync(config);
  };

  route("GET", "/tasks", { area: "tasks", access: "read" }, async (ctx) => {
    const projectId = ctx.url.searchParams.get("projectId") ?? undefined;
    const statuses = ctx.url.searchParams.getAll("status").map((status): TaskStatus => AppTaskStatusSchema.parse(status));
    const { store, orgId } = await taskAccess();
    // Every task that matches, read page by page: an app sees the same list as the Tasks page, never a first part of it.
    const tasks: Task[] = [];
    let cursor: string | undefined;
    do {
      const page = store.listTasks({ ...(projectId ? { projectId } : {}), ...(statuses.length ? { statuses } : {}), limit: 200, cursor }, orgId);
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return { tasks: tasks.map(appTask) };
  });

  route("GET", "/tasks/:taskId", { area: "tasks", access: "read" }, async (ctx) => {
    const task = (await taskAccess()).store.getTask(ctx.params.taskId ?? "");
    return { task: task && !task.deletedAt ? appTask(task) : null };
  });

  route("POST", "/tasks", { area: "tasks", access: "write" }, async (ctx) => {
    const input = AppBridgeParams["tasks.save"].parse(await body(ctx));
    const { store, actor } = await taskAccess();
    const { status, ...values } = input.values;
    if (!input.create) {
      const patch = parseTaskPatch(input.values);
      if (patch.projectId) await project(patch.projectId);
      const capture = await beginTaskObservation(config, ctx, actor.userId);
      const before = store.getTask(input.id);
      const task = store.patchTask(input.id, patch, actor);
      if (before && JSON.stringify(appTask(before)) !== JSON.stringify(appTask(task)))
        await capture?.(task, task.status === "done" && before.status !== "done" ? "Completed task" : "Updated task");
      tasksChanged();
      return { task: appTask(task) };
    }
    const create = parseTaskCreate({ ...values, id: input.id });
    if (create.projectId) await project(create.projectId);
    // Asked twice after a lost answer, the task is created once: the second call finds it and changes nothing.
    const existing = store.getTask(input.id);
    const capture = existing ? undefined : await beginTaskObservation(config, ctx, actor.userId);
    const created = store.createTask(create, actor);
    // A task is created open; one that starts in another state is put there with its first change.
    const task = !existing && status !== undefined && status !== created.status ? store.patchTask(created.id, { status }, actor) : created;
    await capture?.(task, "Created task");
    tasksChanged();
    return { task: appTask(task) };
  }, false);

  // --- The deadline calculator -----------------------------------------------------------------

  /**
   * The tested rules calculate, with the code of the jurisdiction skill in the
   * member's library (and the project's own, where the app is open in one):
   * the same calculation the Calendar and the assistant use. What it refuses
   * (a fact missing, a scenario no rule covers) reaches the app as it is.
   */
  const calculate = async (workspace: WorkspaceInfo | null, input: AppDeadlineInput) => {
    const rule = typeof input.rule === "string" ? input.rule : "";
    const skill = DEADLINE_SKILLS.find((each) => each.rules.includes(rule));
    if (!skill) throw new ApiError(422, "unsupported_rule", `No installed calculation rule is called "${rule}". The rules are: ${deadlineRules().map((each) => each.rule).join(", ")}.`);
    return calculateWithSkill(workspace ?? globalSkillsDir(), skill.name, input);
  };

  route("GET", "/deadline-rules", null, async () => ({ rules: deadlineRules() }));

  // Calculates and stores nothing, so a viewer may ask too.
  route("POST", "/deadline", null, async (ctx) => {
    const input = z.strictObject({ workspaceId: z.string().min(1).max(200).nullable().default(null), input: AppBridgeParams["deadlines.calculate"].shape.input }).parse(await body(ctx));
    return { calculation: appCalculation(await calculate(input.workspaceId ? await project(input.workspaceId) : null, input.input)) };
  }, true);

  // --- The calendar ---------------------------------------------------------------------------

  const calendarChanged = () => {
    announceSyncChange(config, "projects");
    scheduleProjectSync(config, 500);
  };

  route("GET", "/calendar", { area: "calendar", access: "read" }, async (ctx, app) => {
    const { from, to } = AppBridgeParams["calendar.list"].pick({ from: true, to: true }).parse({ from: ctx.url.searchParams.get("from"), to: ctx.url.searchParams.get("to") });
    const workspaceId = ctx.url.searchParams.get("workspaceId");
    // A due task shows in a calendar; to an app that may not read tasks it is not there.
    const tasks = app.may("tasks", "read");
    const occurrences = workspaceId
      ? (await calendarOccurrences(config, await calendarOf(workspaceId), from, to)).filter((occurrence) => tasks || occurrence.kind !== "task")
      : await globalCalendarOccurrences(config, from, to, config.workspaces, { calendar: true, tasks });
    const general = config.workspaces.find(isMainAssistant)?.id;
    return { entries: occurrences.map((occurrence) => appOccurrence(occurrence, general)) };
  });

  // `workspaceId` null: the entry belongs to no project.
  route("POST", "/calendar", { area: "calendar", access: "write" }, async (ctx, app) => {
    const { workspaceId, ...rest } = await body(ctx);
    const workspace = await calendarOf(projectId.nullable().parse(workspaceId));
    const store = await calendarStore(config);
    if ("input" in rest) {
      const input = AppBridgeParams["calendar.addDeadline"].omit({ projectId: true }).parse(rest);
      // The entry is the calculation's: its day and time zone are the calculator's, never the app's.
      const result = await calculate(workspace, input.input);
      const receipt = store.recordCalculation(workspace.id, result, result.codeHash);
      const item = store.create(workspace.id, {
        title: input.title, description: input.description, kind: "deadline", start: receipt.deadlineDay, timeZone: receipt.timeZone,
        ...(input.reminders ? { reminders: input.reminders } : {}),
      }, receipt.id, undefined, input.id);
      calendarChanged();
      return { entry: appEntry(item, workspace) };
    }
    const { id, ...entry } = AppBridgeParams["calendar.add"].omit({ projectId: true }).parse(rest);
    // Entered by hand as far as the calendar knows, and it says by which app.
    const item = store.create(workspace.id, { ...entry, source: `App "${app.id}"` }, undefined, undefined, id);
    calendarChanged();
    return { entry: appEntry(item, workspace) };
  }, false);

  /** The entry a change names: of this project, as the member sees it. The revision says what the app last read. */
  const target = z.strictObject({ workspaceId: projectId, revision: z.number().int().nonnegative() });

  // Only the fields given change. A change made from an older revision is refused (409 calendar_conflict), as in the Calendar.
  route("PATCH", "/calendar/:itemId", { area: "calendar", access: "write" }, async (ctx, app) => {
    const { workspaceId, revision, values } = target.extend({ values: AppCalendarValuesSchema }).parse(await body(ctx));
    const workspace = await calendarOf(workspaceId);
    const store = await calendarStore(config);
    const itemId = ctx.params.itemId ?? "";
    const { input, reason, ...fields } = values;
    if (input) {
      // Calculated again: the day and the time zone are the calculator's, so the app names neither.
      if (fields.start !== undefined || fields.end !== undefined || fields.timeZone !== undefined || reason !== undefined)
        throw new ApiError(400, "app_input", "A deadline that is calculated again takes its day and time zone from the calculation: leave out start, end, timeZone and reason.");
      const current = store.get(workspace.id, itemId);
      if (current.kind !== "deadline") throw new ApiError(400, "app_input", "Only a deadline is calculated.");
      const result = await calculate(workspace, input);
      const receipt = store.recordCalculation(workspace.id, result, result.codeHash);
      const item = store.patch(workspace.id, itemId, { ...fields, start: receipt.deadlineDay, end: null, timeZone: receipt.timeZone, calculationId: receipt.id, revision });
      calendarChanged();
      return { entry: appEntry(item, workspace) };
    }
    // A day set by hand is entered by hand as far as the calendar knows, and it says by which app.
    const moved = fields.start !== undefined || fields.timeZone !== undefined || reason !== undefined;
    const item = store.patch(workspace.id, itemId, { ...fields, ...(reason === undefined ? {} : { reason }), ...(moved ? { source: `App "${app.id}"` } : {}), revision });
    calendarChanged();
    return { entry: appEntry(item, workspace) };
  }, false);

  // The member confirms the entry in the app, as with the Calendar's own review.
  route("POST", "/calendar/:itemId/confirm", { area: "calendar", access: "write" }, async (ctx) => {
    const { workspaceId, revision } = target.parse(await body(ctx));
    const workspace = await calendarOf(workspaceId);
    const item = (await calendarStore(config)).patch(workspace.id, ctx.params.itemId ?? "", { verified: true, revision });
    calendarChanged();
    return { entry: appEntry(item, workspace) };
  }, false);

  // To the Calendar's trash, where the member restores it.
  route("POST", "/calendar/:itemId/remove", { area: "calendar", access: "write" }, async (ctx) => {
    const { workspaceId, revision } = target.parse(await body(ctx));
    const workspace = await calendarOf(workspaceId);
    (await calendarStore(config)).remove(workspace.id, ctx.params.itemId ?? "", revision);
    calendarChanged();
    return { removed: true };
  }, false);

  // --- Other services, with the app's secrets ------------------------------------------------

  // The app's request, sent from here with its secrets put in (secrets.ts). What comes back holds none of them.
  route("POST", "/web", null, async (ctx, app) => {
    const input = AppBridgeParams["web.fetch"].parse(await options.readJsonBodyLimited(ctx.request, 6 * 1024 * 1024));
    const { declaredNames, secrets } = await appWebSecrets(config, app.id);
    const request = appWebRequest(app.id, input, declaredNames, secrets);
    const values = [...secrets.values()].map((secret) => secret.value);
    const host = new URL(request.url).hostname;
    try {
      return redactedAnswer(await brokerRequest(request, async () => true, AbortSignal.timeout(25_000)), values);
    } catch (error) {
      // What the network said, without anything of the request in it.
      const said = redactedAnswer({ status: 0, headers: {}, bodyBase64: Buffer.from(error instanceof Error ? error.message : String(error)).toString("base64") }, values).body;
      throw new ApiError(502, "app_web_unreachable", `${host} could not be reached: ${said}`);
    }
  }, false);

  // --- The project's records ------------------------------------------------------------------

  // The Back Office records a project is assigned to (its matter, its client): the ones of objects the app may read.
  route("GET", "/project-records", null, async (ctx, app) => {
    const workspace = await project(ctx.url.searchParams.get("workspaceId"));
    const details = await readProjectDetails(workspace.path);
    const references = await projectBackOfficeReferencesOnline(config, await projectReferenceDirectory(config), details.fields);
    return { records: references.records.filter((record) => !record.archivedAt && app.reads(record.objectId)).map(({ url: _url, ...record }) => record) };
  });

  // What the member filled in about the project the app is open in, as its page shows it: a field that names
  // Back Office records gives their names. The records themselves an app reads only with permissions.backOffice.
  route("GET", "/project", { area: "project", access: "read" }, async (ctx) => {
    const workspace = await project(ctx.url.searchParams.get("workspaceId"));
    const locale = ctx.url.searchParams.get("locale")?.toLowerCase().startsWith("de") ? "de" : "en";
    const { fields } = await readProjectDetails(workspace.path);
    // The directory is read only for a project that names records, so a project without any needs no Back Office.
    const named = fields.some((field) => field.type === "backoffice" && field.value)
      ? (await projectBackOfficeReferencesOnline(config, await projectReferenceDirectory(config), fields)).fields : [];
    const details: AppProjectDetails = {
      id: workspace.id,
      name: projectName(workspace),
      fields: fields.map((field) => {
        const label = projectFieldLabel(field, locale);
        if (field.type !== "backoffice") return { id: field.id, label, type: field.type, value: field.value === "" ? null : field.value, records: [], unavailable: 0 };
        const records = (named.find((each) => each.id === field.id)?.records ?? []).filter((record) => !record.archivedAt)
          .map((record) => ({ objectId: record.objectId, id: record.id, name: String(record.values.name ?? "") }));
        // Named, but not to be opened here, as the project's page says: never shown as left empty.
        const unavailable = (field.value?.recordIds.length ?? 0) - records.length;
        return { id: field.id, label, type: "record", value: records.map((record) => record.name).filter(Boolean).join(", ") || null, records, unavailable };
      }),
    };
    return { project: details };
  });
}
