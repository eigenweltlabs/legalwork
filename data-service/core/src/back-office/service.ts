import {
  canReadDirectoryRecord,
  directoryRole,
  directorySnapshotRecords,
  parseDirectoryRecord,
} from "./permissions.ts";
import { folderFor, VIEWER } from "../dms/access.ts";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { TIME_STATE_VALUES, isInternalBillingObject, recordData, verifiedTimekeeper } from "./timesheet-storage.ts";
import { z } from "zod";
import {
  folderEntity, folderParentRelation, folderWriteError, folderFields, parseFolderLocator,
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  BackOfficeFilesSchema,
  BackOfficeFileSchema,
  BackOfficeSyncSchema,
  hasOrderedListFields,
  directoryBuckets,
  directoryBucketHashes,
  BackOfficeViewSchema,
  assertModelChange,
  accessRulesChanged,
  createProjectsChanged,
  projectDetailsModelAddition,
  backOfficeMatterProject,
  backOfficeMatterProjectUpdate,
  backOfficeAccessRule,
  backOfficeNewSharing,
  backOfficeSentSharing,
  backOfficeMayLink,
  backOfficeRelationIds,
  backOfficeMayShare,
  backOfficeIcalMissing,
  backOfficeItemShapeError,
  BACK_OFFICE_ERASED,
  backOfficeRoleAllows,
  backOfficeSharing,
  canonicalBackOfficeAudit,
  sameBackOfficeSharing,
  withBackOfficeSharing,
  withKnownAccessRules,
  defaultBackOfficeModel,
  defaultBackOfficeValues,
  readableBackOfficeView,
  validateBackOfficeValues,
  validateBackOfficeView,
  upgradeBackOfficeModel,
  upgradeBackOfficeRecord,
  upgradeBackOfficeView,
  type BackOfficeActor,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeSharing,
} from "../contract/index.ts";
import { accessRecords, erasedRecord, markErased, readSyncPage, recordsById } from "./sync-page.ts";
import { BEFORE_PROJECT_CONTENT, protocol1Model, syncProjection, supportsLegacyField, viewUsesOrderedLists } from "./sync-compatibility.ts";
import { attributeToAgent, withBackOfficeRevisions } from "./revision-history.ts";
import {
  backOfficeFiles,
  backOfficeModels,
  backOfficeOperations,
  backOfficeRecords,
  projects,
} from "../db/schema.ts";
import { getOrgPolicy } from "../org-policy/service.ts";
import { projectVisible } from "../projects/access.ts";
import { afterProjectScope, backfillProjects, touchFollowingProjects, withProjectSharing, type ProjectScopeChange } from "../projects/record-sharing.ts";
import { billingMember, recordSync } from "./policy.ts";
import { matterProjectId } from "./matter-projects.ts";
import { changesFollowing, mayChangeAccess, trackAccess } from "./access-changes.ts";
import { backfillCalendar } from "./calendar-records.ts";
import { backfillProjectItems } from "./project-item-records.ts";
import { backfillFolderConnections, firmConnectionValues } from "./folder-connections.ts";
import { nextFileSeq } from "../projects/storage.ts";
import { touchProject } from "../projects/wire.ts";
import { BACKFILL, backfillPending, backfillTasks, firmOnlyChanges, firmTaskSharing, intakeWithoutReader } from "./task-records.ts";
import { backfillTimeStates, timeStateOf } from "./time-states.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";
import { currentMemberRole } from "../host/index.ts";

/** A project's items (template 12) and folder connections (13): written by its screens, placed and shared with their project. */
const PROJECT_ITEMS: readonly string[] = ["notes", "reviews", "reviewRuns", "folderConnections"];
const STALE = "The record changed on another device. Review both changes.";

export async function directoryActor(
  caller: DataCaller,
): Promise<BackOfficeActor> {
  if (!caller.plan.entitled)
    throw new IntakeError(
      403,
      "not_entitled",
      "Back Office sharing requires an active subscription.",
    );
  const { entries } = await getOrgPolicy(caller.orgId);
  if (recordSync(entries, true).backOffice !== "on")
    throw new IntakeError(
      403,
      "forbidden",
      "The platform administrator must enable Back Office sharing.",
    );
  return { userId: caller.userId, model: true, edit: true, finance: billingMember(entries, caller.userId, caller.orgRole === "org:admin") };
}
function requirePermission(
  condition: boolean,
  message: string,
): asserts condition {
  if (!condition) throw new IntakeError(403, "forbidden", message);
}
export async function syncDirectory(caller: DataCaller, raw: unknown) {
  await directoryActor(caller);
  const input = BackOfficeSyncSchema.parse(raw);
  const { page: position } = input;
  if (position) {
    let receipts: { accepted: string[]; conflicts: { id: string; message: string }[] } = { accepted: [], conflicts: [] };
    if (input.changes.length) receipts = await applyDirectory(caller, input, "sync.apply", false);
    const settled = input.changes.flatMap(change => {
      if (change.kind !== "record") return [];
      const id = z.object({ id: z.string().uuid() }).safeParse(change.data);
      return id.success ? [id.data.id] : [];
    });
    const page = () => readSyncPage(
      caller,
      position,
      input.cursor,
      () => directoryActor(caller),
      settled,
      input,
    );
    let result = await page();
    if (!result) {
      await applyDirectory(caller, { ...input, changes: [] }, "sync.apply", false);
      result = await page();
    }
    if (!result) throw new Error("The directory did not finish initializing.");
    return { ...result, ...receipts };
  }
  return applyDirectory(caller, input, "sync.apply", false);
}

/**
 * Applies the changes as `action` in the signed history (an old folder route's write: `folderConnections.legacy`).
 * `upgrade` false (protocol 1): the firm's model gets no type of a project's content yet (protocol1Model).
 */
export async function applyDirectory(caller: DataCaller, input: z.infer<typeof BackOfficeSyncSchema>, action = "sync.apply", upgrade = true) {
  const rescoped: ProjectScopeChange[] = [];
  const applied = await applyDirectoryOnce(caller, input, action, rescoped, upgrade);
  // The batches done are kept; the changes stay with the computer, which sends them again.
  if (!applied) throw new IntakeError(409, "conflict", "The firm is still moving its tasks, calendar, notes, Tabular Reviews and folder connections into Back Office. LegalWork tries again shortly.");
  // A project's record changed what it shares: its content follows, and its machines fetch it again.
  for (const change of rescoped) await touchProject(change.projectId, { withTasks: !await afterProjectScope(caller, change) });
  return applied;
}

async function applyDirectoryOnce(caller: DataCaller, input: z.infer<typeof BackOfficeSyncSchema>, action: string, rescoped: ProjectScopeChange[], upgrade: boolean) {
  return withBackOfficeRevisions(caller, action, async (tx) => {
    const actor = await directoryActor(caller);
    await tx
      .insert(backOfficeModels)
      .values({ orgId: caller.orgId, model: upgrade ? defaultBackOfficeModel() : BEFORE_PROJECT_CONTENT })
      .onConflictDoNothing();
    const [root] = await tx
      .select()
      .from(backOfficeModels)
      .where(eq(backOfficeModels.orgId, caller.orgId))
      .for("update");
    const previousModel = BackOfficeModelSchema.parse(root.model);
    const members = new Map<string, Promise<string | null>>();
    const memberOf = async (userId: string) => {
      const role = members.get(userId) ?? currentMemberRole(caller.orgId, userId);
      members.set(userId, role);
      return (await role) !== null;
    };
    // Who reads what before this batch, where it may change (access-changes.ts).
    const access = trackAccess(tx, caller.orgId);
    let model = upgrade ? upgradeBackOfficeModel(previousModel) : protocol1Model(previousModel),
      views = z.array(BackOfficeViewSchema).parse(root.views),
      cursor = root.cursor;
    // The upgraded model is written first: what moves into its types keeps the state it moved with as its first
    // version (migrations/0014), which a change from LegalWork before records is compared with.
    if (model !== previousModel) await tx.update(backOfficeModels).set({ model, revision: model.revision }).where(eq(backOfficeModels.orgId, caller.orgId));
    // Once the model has tasks: the projects without a record get one (record-sharing.ts), as their content
    // is theirs, and the tasks of intake_tasks become records (task-records.ts); then, with
    // calendar entries, the entries of project_calendars (calendar-records.ts), then with notes the rows of
    // project_items (project-item-records.ts), then with folder connections the rows of project_folders
    // (folder-connections.ts), in the time left.
    const until = Date.now() + BACKFILL.ms;
    if (await backfillPending(tx, caller.orgId, model, "tasks") && (await backfillProjects(tx, caller.orgId, model, cursor + 1)).length) cursor++;
    const tasks = await backfillTasks(tx, caller.orgId, model, cursor + 1, undefined, until);
    model = tasks.model;
    if (tasks.records.length) cursor++;
    const calendar = tasks.unfinished ? null : await backfillCalendar(tx, caller.orgId, model, cursor + 1, caller.userId, undefined, until);
    if (calendar?.records.length) cursor++;
    const items = !calendar || calendar.unfinished ? null : await backfillProjectItems(tx, caller.orgId, model, cursor + 1, caller.userId, undefined, until);
    if (items?.records.length) cursor++;
    const folders = !items || items.unfinished ? null : await backfillFolderConnections(tx, caller.orgId, model, cursor + 1, undefined, until);
    if (folders?.records.length) cursor++;
    // Then the billing state out of the records' keys (time-states.ts); readers take either, so nothing waits for it.
    if (folders && !folders.unfinished) await backfillTimeStates(tx, caller.orgId, until);
    const full = !input.page || previousModel !== model || input.changes.some(change => change.kind === "model");
    let records;
    if (full) {
      const rows = await tx.select({ data: recordData() }).from(backOfficeRecords).where(eq(backOfficeRecords.orgId, caller.orgId));
      records = rows.map(row => parseDirectoryRecord(row.data));
    } else {
      const changes = input.changes.flatMap(change => {
        if (change.kind !== "record") return [];
        const parsed = BackOfficeRecordSchema.safeParse(change.data);
        return parsed.success ? [parsed.data] : [];
      });
      const ids = changes.flatMap(record => [record.id, ...Object.values(record.values).flat().filter((id): id is string => typeof id === "string")]);
      records = await recordsById(tx, caller.orgId, ids);
      if (changes.some(record => record.objectId === "projectLinks")) {
        const links = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.objectId, "projectLinks")));
        const known = new Set(records.map(row => row.id));
        records.push(...links.map(row => BackOfficeRecordSchema.parse(row.data)).filter(row => !known.has(row.id)));
      }
      if (model.templateVersion >= 14 && changes.some(change => change.objectId === "folderLinks")) {
        const ids = new Set(records.map(r => r.id));
        const parentIds = records.concat(changes).flatMap(r => r.objectId === "folderLinks" && typeof r.values.record === "string" ? [r.values.record] : []);
        if (parentIds.length) {
          const links = await tx.select({ data: recordData() }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, caller.orgId),
            eq(backOfficeRecords.objectId, "folderLinks"), sql`EXISTS (SELECT 1 FROM back_office_record_relations l WHERE l.org_id = ${caller.orgId}
              AND l.record_id = ${backOfficeRecords.id} AND l.field_id = 'record' AND l.target_id = ANY(${sql.param(parentIds)}::text[]))`));
          records.push(...links.map(row => parseDirectoryRecord(row.data)).filter(r => !ids.has(r.id)));
        }
      }
      records.push(...await accessRecords(tx, caller.orgId, model, records));
    }
    for (const [index, previous] of records.entries()) {
      const record = upgradeBackOfficeRecord(previousModel, model, previous);
      if (record === previous) continue;
      cursor++;
      await tx.update(backOfficeRecords).set({
        data: sql`${JSON.stringify(record)}::jsonb || CASE WHEN ${backOfficeRecords.data} ? 'timesheet'
          THEN jsonb_build_object('timesheet', ${backOfficeRecords.data}->'timesheet') ELSE '{}'::jsonb END ||
          CASE WHEN ${backOfficeRecords.data} ? 'issuedInvoice'
          THEN jsonb_build_object('issuedInvoice', ${backOfficeRecords.data}->'issuedInvoice') ELSE '{}'::jsonb END ||
          CASE WHEN ${backOfficeRecords.data} ? 'invoiceCreateDigest'
          THEN jsonb_build_object('invoiceCreateDigest', ${backOfficeRecords.data}->'invoiceCreateDigest') ELSE '{}'::jsonb END`,
        revision: record.revision, seq: cursor,
      }).where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, record.id)));
      records[index] = record;
    }
    views = views.map(view => {
      const next = upgradeBackOfficeView(previousModel, model, view);
      if (next !== view) cursor++;
      return next;
    });
    if (tasks.unfinished || calendar?.unfinished || items?.unfinished || folders?.unfinished) {
      await tx.update(backOfficeModels).set({ model, views, revision: model.revision, cursor }).where(eq(backOfficeModels.orgId, caller.orgId));
      await access.finish(model, cursor);
      return null;
    }
    const accessibleProjects = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(projectVisible(caller));
    const projectIds = new Set(accessibleProjects.map((project) => project.id));
    const accepted: string[] = [],
      conflicts: { id: string; message: string }[] = [],
      reauthorized: string[] = [];
    for (const sent of input.changes) {
      let change = sent;
      await attributeToAgent(tx, change.agentId ?? null);
      const hash = createHash("sha256")
        .update(JSON.stringify(change))
        .digest("hex");
      const [receipt] = await tx
        .select()
        .from(backOfficeOperations)
        .where(
          and(
            eq(backOfficeOperations.orgId, caller.orgId),
            eq(backOfficeOperations.id, change.id),
          ),
        );
      if (receipt) {
        requirePermission(
          receipt.userId === caller.userId && receipt.hash === hash,
          "This operation ID was used for a different change.",
        );
        accepted.push(change.id);
        continue;
      }
      let reauthorize = false;
      try {
        if (change.kind !== "model" && change.schemaRevision > model.revision)
          throw new IntakeError(
            409,
            "conflict",
            "Apply the shared model before these records.",
          );
        if (change.kind === "model") {
          requirePermission(
            actor.model || actor.edit,
            "Model administrator permission is required.",
          );
          if (change.baseRevision !== model.revision)
            throw new IntakeError(
              409,
              "conflict",
              "The shared model changed. Refresh and review the change.",
            );
          // Older versions do not know access rules: a type they send without one keeps its own.
          // A change keeps the model's template: only an upgrade brings a built-in type.
          const candidate = withKnownAccessRules(model, { ...BackOfficeModelSchema.parse(change.data), templateVersion: model.templateVersion });
          // Who edits records may add the tables a project's earlier details need, nothing else.
          requirePermission(actor.model || projectDetailsModelAddition(model, candidate),
            "Model administrator permission is required.");
          requirePermission(!accessRulesChanged(model, candidate) || caller.orgRole === "org:admin",
            "Only firm administrators may change who sees new records.");
          requirePermission(!createProjectsChanged(model, candidate) || caller.orgRole === "org:admin",
            "Only firm administrators may change whether new matters get a project.");
          if (
            !input.orderedListFields &&
            (hasOrderedListFields(model) || hasOrderedListFields(candidate))
          )
            throw new IntakeError(409, "conflict", "Update LegalWork to edit this data model. It uses ordered list fields.");
          try {
            assertModelChange(model, candidate);
          } catch (error) {
            throw new IntakeError(
              400,
              "invalid_request",
              error instanceof Error ? error.message : "Check the model.",
            );
          }
          for (const record of records) {
            // Billing state shares the record table but has its own schema.
            if (isInternalBillingObject(record.objectId)) continue;
            const object = candidate.objects.find(
              (object) => object.id === record.objectId,
            );
            if (!object)
              throw new IntakeError(
                409,
                "conflict",
                `Archive populated object "${record.objectId}" instead of removing it.`,
              );
            try {
              // A time entry's project and worker from its time state (recordData) are no values of its own.
              validateBackOfficeValues(object, record.objectId !== "timeEntries" ? record.values : Object.fromEntries(Object.entries(record.values)
                .filter(([id]) => !TIME_STATE_VALUES.includes(id) || object.fields.some(field => field.id === id))));
            } catch (error) {
              throw new IntakeError(
                409,
                "conflict",
                error instanceof Error
                  ? error.message
                  : "A data migration is required.",
              );
            }
          }
          // A type that follows another relation now: who reads its records may change.
          const refollowed = new Set(candidate.objects.filter(object => canonicalBackOfficeAudit(backOfficeAccessRule(object).follow ?? null) !==
            canonicalBackOfficeAudit(backOfficeAccessRule(model.objects.find(item => item.id === object.id) ?? object).follow ?? null)).map(object => object.id));
          if (refollowed.size) await access.note(model, records.filter(record => refollowed.has(record.objectId)));
          model = {
            ...candidate,
            revision: model.revision + 1,
          };
        } else if (change.kind === "record") {
          // `erased` is the firm's to say (markErased), never a client's: what is sent is dropped.
          let { erased: _sent, ...candidate } = BackOfficeRecordSchema.parse(change.data);
          requirePermission(actor.edit || (model.templateVersion >= 14 && folderEntity(candidate.objectId)),
            "Directory editor permission is required.");
          requirePermission(
            !["feeAgreements", "billingItems", "invoices"].includes(
              candidate.objectId,
            ) || actor.finance,
            "Billing access is required for this object.",
          );
          const existing = records.find((record) => record.id === candidate.id);
          // The firm made this project's record meanwhile (backfillProjects): its owner's computer, making it too, adds what it lacks.
          if (existing?.objectId === "projects" && change.baseRevision === 0 && existing.ownerId === actor.userId)
            change = { ...change, baseRevision: existing.revision, changedMetadata: [], changedFields: Object.keys(candidate.values).filter(id => existing.values[id] == null) };
          if (isInternalBillingObject(candidate.objectId))
            throw new IntakeError(403, "forbidden", "Use billing settings to change timesheet rules.");
          const object = model.objects.find(
            (object) => object.id === candidate.objectId && !object.archived,
          );
          const role = existing ? directoryRole(existing, records, actor, model) : null;
          // A project's note, Tabular Review, earlier run (template 12) or folder connection (13).
          const item = object !== undefined && PROJECT_ITEMS.includes(object.id);
          // One the caller cannot read gets what any of them gets, whatever it is: only then what kind of record says more.
          if (existing && !role) {
            // A create under the id of one the caller cannot read is told what any stale create is: not whose it is.
            if (item && change.baseRevision === 0) throw new IntakeError(409, "conflict", STALE);
            throw new IntakeError(404, "not_found", "The record is unavailable.");
          }
          if (await erasedRecord(tx, caller.orgId, existing)) throw new IntakeError(409, "conflict", BACK_OFFICE_ERASED);
          if (existing && isInternalBillingObject(existing.objectId))
            throw new IntakeError(403, "forbidden", "Use billing settings to change timesheet rules.");
          // Billing state in its time state or still in the record's keys (time-states.ts).
          const billing = existing && ["invoices", "timeEntries"].includes(existing.objectId) ? await timeStateOf(tx, caller.orgId, candidate.id) : undefined;
          if (existing?.objectId === "invoices" && billing && "issuedInvoice" in billing)
            throw new IntakeError(409, "conflict", "Issued invoices are backed by signed billing revisions.");
          if (existing?.objectId === "timeEntries") {
            if (billing && "timesheet" in billing) throw new IntakeError(409, "conflict", "Edit this entry in the firm timesheet.");
            const contactId = existing.values.timekeeper;
            const [contact] = typeof contactId === "string" ? await recordsById(tx, caller.orgId, [contactId]) : [];
            const worker = verifiedTimekeeper(caller.orgId, contact) ?? existing.ownerId;
            requirePermission(worker === actor.userId, "Edit another timekeeper's entry through its assigned review.");
          }
          if (existing && change.changedMetadata) {
            const metadata = change.changedMetadata;
            candidate = { ...candidate,
              sourceId: metadata.includes("sourceId") ? candidate.sourceId : existing.sourceId,
              access: metadata.includes("sharing") ? candidate.access : existing.access,
              members: metadata.includes("sharing") ? candidate.members : existing.members,
              sharing: metadata.includes("sharing") ? candidate.sharing : existing.sharing,
              archivedAt: metadata.includes("archive") ? candidate.archivedAt : existing.archivedAt,
            };
          }
          if (
            !object ||
            (existing &&
              (!role ||
                existing.objectId !== object.id))
          )
            throw new IntakeError(
              404,
              "not_found",
              "The record is unavailable.",
            );
          if ((existing?.revision ?? 0) !== change.baseRevision)
            throw new IntakeError(409, "conflict", STALE);
          // Written by whoever may edit its project's record, any member (as a task is).
          if (item) {
            const projectId = (existing ?? candidate).values.project;
            const [project] = typeof projectId === "string" ? await recordsById(tx, caller.orgId, [projectId]) : [];
            const projectRole = project?.objectId === "projects" ? directoryRole(project, [project, ...await accessRecords(tx, caller.orgId, model, [project])], actor, model) : null;
            if (project && !projectRole) throw new IntakeError(400, "invalid_request", "Choose an accessible related record.");
            if (projectRole) requirePermission(backOfficeRoleAllows(projectRole, "edit"), "This project is shared with you to view only.");
          }
          // A task's, calendar entry's or project item's sharing is the firm's to derive from its values (below): what was sent is ignored.
          const derived = item || object.id === "tasks" || object.id === "calendarEntries";
          // The entries when sent. Older versions send `access` and `members` only: a change
          // of those replaces the entries; a new record of theirs at the default gets its type's rule.
          const legacyChange = existing && (existing.access !== candidate.access ||
            JSON.stringify(existing.members) !== JSON.stringify(candidate.members));
          const filing = model.templateVersion >= 14 && folderEntity(object.id);
          const asked = filing ? { entries: [], follows: true } : derived ? undefined : candidate.sharing ?? (existing ? (legacyChange ? backOfficeSharing(candidate) : existing.sharing)
            : candidate.access === "org" && !candidate.members.length ? backOfficeNewSharing(object) : backOfficeSharing(candidate));
          // A project's switches stay as they are when a version from before sends its people.
          const sent = asked && backOfficeSentSharing(asked, existing?.sharing);
          // A new record naming another member as its owner (put back after a restore): the sender owns it,
          // the named member manages it. Time entries keep their own owner rule (the timekeeper's).
          const named = !filing && !existing && candidate.ownerId !== actor.userId && object.id !== "timeEntries" && sent &&
            !sent.entries.some(entry => entry.kind === "user" && entry.id === candidate.ownerId && entry.role === "manage") &&
            await memberOf(candidate.ownerId);
          const manages: BackOfficeSharing["entries"][number] = { kind: "user", id: candidate.ownerId, role: "manage" };
          const sharing = named && sent ? { ...sent, entries: [...sent.entries.filter(entry => !(entry.kind === "user" && entry.id === candidate.ownerId)), manages] } : sent;
          const sharingChanged = Boolean(existing && sharing && !sameBackOfficeSharing(sharing, backOfficeSharing(existing)));
          if (sharingChanged)
            requirePermission(backOfficeMayShare(role, caller.orgRole === "org:admin"), "Only people who manage this record, or firm administrators, may change its sharing.");
          if (existing && (derived || Boolean(existing.archivedAt) !== Boolean(candidate.archivedAt) || (change.changedFields ?? Object.keys(candidate.values)).length))
            requirePermission(backOfficeRoleAllows(role, "edit"), "This record is shared with you to view only.");
          const firmOnly = firmOnlyChanges(object.id, change.changedFields ?? Object.keys(candidate.values), candidate.values, existing?.values);
          if (firmOnly.length)
            throw new IntakeError(409, "conflict", `Only the firm writes a task's ${firmOnly.join(", ")}. Send the change without them.`);
          if (backOfficeIcalMissing(object.id, change.changedFields ?? Object.keys(candidate.values)))
            throw new IntakeError(409, "conflict", "Change a calendar entry's title, description, kind, status, dates, time zone or reminders together with its iCal.");
          const values = { ...(existing ? existing.values : defaultBackOfficeValues(object)) };
          if (
            !input.orderedListFields &&
            !existing &&
            object.fields.some(field => field.required && !supportsLegacyField(field))
          )
            throw new IntakeError(409, "conflict", "Update LegalWork to create this record. It needs a required ordered list field.");
          for (const key of change.changedFields ??
            Object.keys(candidate.values)) {
            const field = object.fields.find((field) => field.id === key);
            // A cleared value of a removed field (validateBackOfficeValues) is not written.
            if (!field && (candidate.values[key] ?? null) === null) continue;
            if (!field)
              throw new IntakeError(
                409,
                "conflict",
                "Refresh the field definitions before sending this change.",
              );
            requirePermission(
              field.visibility !== "finance" || actor.finance,
              "Billing permission is required for this field.",
            );
            requirePermission(
              field.visibility !== "private" ||
                !existing ||
                existing.ownerId === actor.userId,
              "Private work notes belong to their author.",
            );
            if (!input.orderedListFields && !supportsLegacyField(field))
              throw new IntakeError(409, "conflict", "Update LegalWork to edit ordered list fields.");
            const value = candidate.values[key] ?? null;
            if (field.type === "file" && value !== null) {
              for (const file of BackOfficeFilesSchema.parse(value)) {
                const [storedFile] = await tx
                  .select()
                  .from(backOfficeFiles)
                  .where(
                    and(
                      eq(backOfficeFiles.orgId, caller.orgId),
                      eq(backOfficeFiles.id, file.id),
                    ),
                  );
                if (
                  !storedFile?.uploadedAt ||
                  (!existing && storedFile.createdBy !== actor.userId) ||
                  file.recordId !== candidate.id ||
                  file.fieldId !== field.id ||
                  storedFile.recordId !== candidate.id ||
                  storedFile.fieldId !== field.id ||
                  storedFile.objectId !== object.id ||
                  JSON.stringify(
                    BackOfficeFileSchema.parse(storedFile.data),
                  ) !== JSON.stringify(file)
                )
                  throw new IntakeError(
                    409,
                    "invalid_request",
                    "Upload and verify this attachment before linking it to the record.",
                  );
              }
            }
            if (field.type === "relation" && value)
              for (const id of Array.isArray(value) ? value : [value]) {
                // A link the record already has stays as it is, even to a record this caller cannot read.
                if (typeof id === "string" && backOfficeRelationIds(existing?.values[key]).includes(id)) continue;
                const related = records.find(
                  (record) =>
                    record.id === id &&
                    (record.objectId === field.target || model.templateVersion >= 14 && folderParentRelation(object.id, key)) &&
                    !record.archivedAt,
                );
                if (
                  !related ||
                  !canReadDirectoryRecord(related, records, actor, model)
                )
                  throw new IntakeError(
                    400,
                    "invalid_request",
                    "Choose an accessible related record.",
                  );
                if (!backOfficeMayLink(model, object.id, field.id, related, existing?.values[key], () => directoryRole(related, records, actor, model)))
                  throw new IntakeError(403, "forbidden", "You need edit access to the linked record to link it here.");
              }
            values[key] = value;
          }
          if (filing) {
            const parent = records.find(r => r.id === values.record);
            const error = folderWriteError(model, object.id, values, existing ?? null, actor, parent, parent ? directoryRole(parent, records, actor, model) : null);
            if (error) throw new IntakeError(409, "conflict", error);
            if (object.id === "folders") {
              const locator = parseFolderLocator(values.locator);
              requirePermission(!existing || existing.ownerId === actor.userId, "Only the owner can change a folder reference.");
              if (locator?.kind === "legal-storage") await folderFor(caller, locator.folderId, VIEWER);
            } else if (parent && !candidate.archivedAt) {
              const folder = records.find(r=>r.id===values.folder && r.objectId==="folders" && !r.archivedAt);
              const locator = parseFolderLocator(folder?.values.locator);
              if (!existing || existing.values.visibility !== values.visibility) {
                if (!locator || locator.kind === "device" && values.visibility !== "private")
                  throw new IntakeError(409,"conflict","Choose a valid folder. Local folders are private.");
                if (locator.kind === "legal-storage") await folderFor(caller,locator.folderId,VIEWER);
              }
              const target = model.objects.find(type => type.id === parent.objectId);
              const field = target && folderFields(target).find(f => f.id === values.fieldId);
              const peers = records.filter(r => r.objectId === "folderLinks" && !r.archivedAt && r.id !== candidate.id &&
                r.values.record === parent.id && r.values.fieldId === values.fieldId && r.values.visibility === values.visibility &&
                (values.visibility !== "private" || r.ownerId === actor.userId));
              if (peers.some(r => !field?.multiple || r.values.folder === values.folder || (values.primary && r.values.primary)))
                throw new IntakeError(409, "conflict", "This record already has that folder or a main folder. Refresh the record.");
            }
          }
          // A connection's folder as the firm takes it: one the writer may open, under its own name, or one of this firm's cloud storages.
          if (object.id === "folderConnections" && !candidate.archivedAt) Object.assign(values, await firmConnectionValues(caller, values));
          try {
            validateBackOfficeValues(object, values);
          } catch (error) {
            throw new IntakeError(
              400,
              "invalid_request",
              error instanceof Error
                ? error.message
                : "Check the record values.",
            );
          }
          if (item) {
            const lower = (value: unknown) => typeof value === "string" ? value.toLowerCase() : value;
            if (existing && lower(existing.values.project) !== lower(values.project))
              throw new IntakeError(409, "conflict", `${object.id === "folderConnections" ? "A folder connection" : "A note, Tabular Review or earlier run"} stays in its project.`);
            // Only an erased item has no key: a new one is checked as one not archived.
            const shape = backOfficeItemShapeError({ id: candidate.id, objectId: object.id, values, archivedAt: candidate.archivedAt })
              ?? (!existing && (object.id === "folderConnections" ? values.remote == null && values.legalStorageFolder == null : values.itemKey == null)
                ? backOfficeItemShapeError({ id: candidate.id, objectId: object.id, values, archivedAt: null }) : null);
            if (shape) throw new IntakeError(409, "conflict", shape);
            if (existing && object.id === "reviewRuns" && canonicalBackOfficeAudit(values) !== canonicalBackOfficeAudit(existing.values))
              throw new IntakeError(409, "conflict", "An earlier run is written once: only its archive changes.");
          }
          // An Intake task belongs to no one: in a project that keeps its tasks to itself no one would read it.
          if (derived && existing && existing.values.project !== values.project && await intakeWithoutReader(tx, caller.orgId, { ownerId: existing.ownerId, values }))
            throw new IntakeError(409, "conflict", "This task came in through Intake and belongs to no one. Move it only into a project that shares its tasks.");
          if (object.id === "projectLinks") {
            requirePermission(
              typeof values.projectId === "string" &&
                projectIds.has(values.projectId),
              "You must have access to the linked project.",
            );
            if (
              !values.matter ||
              records.some(
                (record) =>
                  !record.archivedAt &&
                  record.id !== candidate.id &&
                  record.objectId === "projectLinks" &&
                  record.values.projectId === values.projectId &&
                  record.values.matter === values.matter,
              )
            )
              throw new IntakeError(
                409,
                "duplicate",
                "This project and matter are already linked, or the matter is missing.",
              );
          }
          const now = new Date().toISOString();
          const parsed = BackOfficeRecordSchema.parse({
            ...candidate,
            values,
            sourceId:
              candidate.sourceId === undefined
                ? existing?.sourceId
                : candidate.sourceId,
            ownerId: existing?.ownerId ?? actor.userId,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            revision: change.baseRevision + 1,
            schemaRevision: model.revision,
          });
          const next = derived ? withBackOfficeSharing(parsed, await firmTaskSharing(tx, caller.orgId, object, parsed, existing))
            : sharing ? withBackOfficeSharing(parsed, sharing) : parsed;
          if (mayChangeAccess(model, existing, next)) await access.note(model, [next]);
          // A project's record and the project say the same (projects/record-sharing.ts).
          const record = await withProjectSharing(tx, caller.orgId, existing, next, rescoped);
          if (record !== next) await access.note(model, [record]);
          reauthorize = Boolean(existing && (existing.access !== record.access || existing.ownerId !== record.ownerId ||
            JSON.stringify(existing.members) !== JSON.stringify(record.members) ||
            !sameBackOfficeSharing(backOfficeSharing(existing), backOfficeSharing(record)) ||
            existing.values.matter !== record.values.matter || existing.values.projectId !== record.values.projectId)) ||
            changesFollowing(model, existing, record);
          if (reauthorize || (!existing && record.objectId === "projects")) reauthorized.push(record.id);
          await tx
            .insert(backOfficeRecords)
            .values({
              orgId: caller.orgId,
              id: record.id,
              objectId: record.objectId,
              data: record,
              revision: record.revision,
              seq: cursor + 1,
            })
            .onConflictDoUpdate({
              target: [backOfficeRecords.orgId, backOfficeRecords.id],
              set: { data: record, revision: record.revision, seq: cursor + 1 },
            });
          const index = records.findIndex((item) => item.id === record.id);
          if (index < 0) records.push(record);
          else records[index] = record;
          // A new project's record: the tasks of intake_tasks that waited for it become records.
          if (!existing && record.objectId === "projects") records.push(...(await backfillTasks(tx, caller.orgId, model, cursor + 1, { projectId: record.id })).records,
            ...(await backfillCalendar(tx, caller.orgId, model, cursor + 1, caller.userId, { projectId: record.id })).records,
            ...(await backfillProjectItems(tx, caller.orgId, model, cursor + 1, caller.userId, { projectId: record.id })).records,
            ...(await backfillFolderConnections(tx, caller.orgId, model, cursor + 1, { projectId: record.id })).records);
          // A connection changed: machines of LegalWork versions before records read the project's folders again (as the old route did).
          if (record.objectId === "folderConnections") await touchProject(String(record.values.project));
          // A calendar entry's attachments changed: its project's file list is read again (as the old calendar sync did).
          const paths = (item?: BackOfficeRecord) => item && !item.archivedAt ? item.values.attachmentPaths ?? null : null;
          const placed = record.objectId === "calendarEntries" && typeof record.values.project === "string" && /^[0-9a-f-]{36}$/i.test(record.values.project) ? record.values.project.toLowerCase() : null;
          if (placed && paths(existing) !== paths(record) && (await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, placed))).length)
            await nextFileSeq(tx, placed, 1, true);
          // A new matter gets its project with it (matter-projects.ts), unless that record is here or on its way.
          const inBatch = (id: string) => input.changes.some((other) => other.kind === "record" && z.object({ id: z.string() }).safeParse(other.data).data?.id === id);
          const project = existing ? null : backOfficeMatterProject(model, record, matterProjectId(record.id));
          if (project && !records.some((item) => item.id === project.id) && !inBatch(project.id) &&
              !(await recordsById(tx, caller.orgId, [project.id])).length) {
            const automatic = withBackOfficeSharing(BackOfficeRecordSchema.parse({ ...project, revision: 1, schemaRevision: model.revision,
              access: "members", members: [], ownerId: record.ownerId, createdAt: now, updatedAt: now, archivedAt: null }), project.sharing);
            await tx.insert(backOfficeRecords).values({ orgId: caller.orgId, id: automatic.id, objectId: automatic.objectId, data: automatic,
              revision: automatic.revision, seq: cursor + 1 }).onConflictDoNothing();
            records.push(automatic);
            // Its folders move with it, should the project be at the firm already (the old folder routes then use the records).
            records.push(...(await backfillFolderConnections(tx, caller.orgId, model, cursor + 1, { projectId: automatic.id })).records);
          }
          // Until someone opens it (a project here), it follows its matter's name and archive (backOfficeMatterProjectUpdate),
          // as a change of whoever changed the matter, unless the batch changes it too.
          const automaticId = existing && record.objectId === "matters" ? matterProjectId(record.id) : null;
          const automatic = automaticId && !inBatch(automaticId) ? records.find((item) => item.id === automaticId) ?? (await recordsById(tx, caller.orgId, [automaticId]))[0] : undefined;
          const opened = async (id: string) => (await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, caller.orgId), eq(projects.id, id))).limit(1)).length > 0;
          const update = existing && automatic && backOfficeRoleAllows(directoryRole(automatic, records, actor, model), "edit") &&
            backOfficeMatterProjectUpdate(model, existing, record, automatic, await opened(automatic.id));
          if (automatic && update) {
            const next = BackOfficeRecordSchema.parse({ ...automatic, values: { ...automatic.values, ...update.values }, revision: automatic.revision + 1,
              schemaRevision: model.revision, updatedAt: now, archivedAt: update.archived === undefined ? automatic.archivedAt : update.archived ? record.archivedAt : null });
            await tx.update(backOfficeRecords).set({ data: next, revision: next.revision, seq: cursor + 1 })
              .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, next.id)));
            const at = records.findIndex((item) => item.id === next.id);
            if (at < 0) records.push(next);
            else records[at] = next;
          }
        } else {
          requirePermission(
            actor.edit,
            "Directory editor permission is required.",
          );
          const patch = z.record(z.string(), z.unknown()).parse(change.data);
          const previous = views.find((view) => view.id === patch.id);
          const view = BackOfficeViewSchema.parse({ ...previous, ...patch });
          // The legacy editor sends its projected view as a full replacement.
          if (
            !input.orderedListFields &&
            (viewUsesOrderedLists(model, view) || (previous && viewUsesOrderedLists(model, previous)))
          )
            throw new IntakeError(409, "conflict", "Update LegalWork to edit this view. It uses ordered list fields.");
          try {
            validateBackOfficeView(model, view);
          } catch (error) {
            throw new IntakeError(
              400,
              "invalid_request",
              error instanceof Error
                ? error.message
                : "Check the view settings.",
            );
          }
          views = views.some((item) => item.id === view.id)
            ? views.map((item) => (item.id === view.id ? view : item))
            : [...views, view];
        }
        cursor++;
        await tx.insert(backOfficeOperations).values({
          orgId: caller.orgId,
          id: change.id,
          userId: caller.userId,
          hash,
          result: reauthorize ? { cursor, reauthorize: true } : { cursor },
        });
        accepted.push(change.id);
      } catch (error) {
        if (error instanceof IntakeError || error instanceof z.ZodError)
          conflicts.push({ id: change.id, message: error.message });
        else throw error;
        // An erased record stays erased: what depends on it is refused alike, the rest goes on.
        if (error.message === BACK_OFFICE_ERASED) continue;
        // Later changes may depend on this one, so keep the remaining batch queued.
        break;
      }
    }
    // The model and views are written once for the whole batch, as the member's.
    if (input.changes.length) await attributeToAgent(tx, null);
    // Projects that follow what changed: whoever gained or lost one gets it in their next pull.
    await touchFollowingProjects(tx, caller.orgId, reauthorized);
    if (accepted.length || model.revision !== root.revision || cursor !== root.cursor)
      await tx
        .update(backOfficeModels)
        .set({ model, views, revision: model.revision, cursor })
        .where(eq(backOfficeModels.orgId, caller.orgId));
    await access.finish(model, cursor);
    if (input.page) return { accepted, conflicts };
    const { model: projectedModel, previewFields } = syncProjection(model, input);
    const readableRecords = await markErased(tx, caller.orgId, directorySnapshotRecords(projectedModel, records, actor, projectIds, [], previewFields));
    const readableIds = new Set(readableRecords.map(record => record.id));
    const metadata = {
      protocol: 1,
      nativeLinks: true,
      orderedListFields: true,
      model: projectedModel,
      views: views.flatMap(view => { const readable = readableBackOfficeView(view, projectedModel, actor, readableIds); return readable ? [readable] : []; }),
      cursor,
      accepted,
      conflicts,
    };
    if (!input.recordBuckets) return { ...metadata, records: readableRecords };
    const buckets = directoryBuckets(readableRecords);
    const hashes = directoryBucketHashes(buckets, text => createHash("sha256").update(text).digest("hex"));
    const replaced = hashes.flatMap((hash, index) => hash === input.recordBuckets?.[index] ? [] : [index]);
    return { ...metadata, recordDelta: { replaced, records: replaced.flatMap(index => buckets[index]) } };
  });
}
