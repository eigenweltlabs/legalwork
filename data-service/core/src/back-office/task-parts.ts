// A task record's parts at the firm (LegalWork docs/back-office.md, "Tasks and calendar
// entries"): its notes and attachments, kept in intake_task_notes and intake_attachments
// under the record's id, and the submission Intake filed it from. Items, upload form,
// limits and error codes are those of the old `/api/intake/tasks/:id/…` routes; only the
// path and the access check differ. Reading takes read access to the task record, adding
// or removing `edit`, as the record store decides them; a task the caller cannot read is
// answered as one that does not exist. After a change of its notes or attachments the
// firm writes the record's counts, so record sync tells every computer that reads it.

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { BACK_OFFICE_ERASED, BackOfficeModelSchema, backOfficeRoleAllows, builtInBackOfficeObject } from "../contract/index.ts";
import { db } from "../db/client.ts";
import { backOfficeModels, dataDirTaskSources, intakeTaskNotes, intakeTasks } from "../db/schema.ts";
import { resolveIntakeCaller } from "../host/index.ts";
import { type DataCaller } from "../host/contract.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson, NO_STORE } from "../http/errors.ts";
import { parseOrThrow, readIntakeJson, readLimitedForm, UuidSchema } from "../http/request.ts";
import { deleteAttachment, getAttachment, listAttachments, putAttachment } from "../tasks/attachment-storage.ts";
import { TASK_NOTE_MAX_CHARS, TaskNoteSourceSchema } from "../tasks/schemas.ts";
import { loadSubmissions, loadTaskNotes } from "../tasks/wire.ts";
import { directoryRole } from "./permissions.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { accessRecords, erasedRecord, recordsById } from "./sync-page.ts";
import { taskCounts, writeTask } from "./task-records.ts";

type Params = { params: Promise<{ id: string; attachmentId?: string }> };

const MAX_FILES = 25;
/** The caps for a task that arrived at no address (filed from LegalWork), as the old route has them. */
const DESKTOP_CAPS = { maxAttachmentBytes: 25 * 1024 * 1024, maxSubmissionBytes: 25 * 1024 * 1024 };

const NoteSchema = z.object({
  id: UuidSchema,
  body: z.string().trim().min(1).max(TASK_NOTE_MAX_CHARS),
  createdAt: z.iso.datetime().optional(),
  source: TaskNoteSourceSchema.optional(),
});

/** The caller, the task record of the route and the attachment named, once the caller may read it (`write`: edit it). */
async function taskOf(req: Request, { params }: Params, write: boolean) {
  const caller = await resolveIntakeCaller(req);
  enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, write ? "write" : "read");
  const route = await params;
  const id = parseOrThrow(UuidSchema, route.id, "task id");
  const attachmentId = route.attachmentId === undefined ? undefined : parseOrThrow(UuidSchema, route.attachmentId, "attachment id");
  const actor = await directoryActor(caller);
  const found = await db.transaction(async (tx) => {
    const [root] = await tx.select({ model: backOfficeModels.model }).from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId));
    const [record] = await recordsById(tx, caller.orgId, [id]);
    if (!root || record?.objectId !== "tasks") return null;
    const model = BackOfficeModelSchema.parse(root.model);
    if (!builtInBackOfficeObject(model, "tasks")) return null;
    const role = directoryRole(record, [record, ...(await accessRecords(tx, caller.orgId, model, [record]))], actor, model);
    return role && { record, role, erased: write && await erasedRecord(tx, caller.orgId, record) };
  });
  if (!found) throw new IntakeError(404, "not_found", "no such task");
  if (found.erased) throw new IntakeError(409, "conflict", BACK_OFFICE_ERASED);
  if (write && !backOfficeRoleAllows(found.role, "edit")) throw new IntakeError(403, "forbidden", "This task is shared with you to view only.");
  return { caller, task: found.record, attachmentId };
}

/** The task's counts written as they are now, as the caller's signed change. */
function writeCounts(caller: DataCaller, taskId: string) {
  return withBackOfficeRevisions(caller, "tasks.parts", async (tx) => writeTask(tx, caller.orgId, taskId, await taskCounts(tx, caller.orgId, taskId)));
}

const answer = (run: () => Promise<Response>) => run().catch(intakeErrorResponse);
const item = (file: { id: string; filename: string; contentType: string; size: number }) =>
  ({ id: file.id, filename: file.filename, contentType: file.contentType, size: file.size });

/** `GET …/records/:id/notes`: the task's history, oldest first. */
export const listNotes = (req: Request, params: Params) => answer(async () => {
  const { caller, task } = await taskOf(req, params, false);
  return intakeJson({ notes: await loadTaskNotes(caller.orgId, task.id) });
});

/** `POST …/records/:id/notes` `{ id, body, createdAt }`: one note, once by its id; answers it. */
export const addNote = (req: Request, params: Params) => answer(async () => {
  const { caller, task } = await taskOf(req, params, true);
  const note = parseOrThrow(NoteSchema, await readIntakeJson(req), "note");
  await withBackOfficeRevisions(caller, "tasks.parts", async (tx) => {
    // The same note sent again (a retry after a lost answer) is one entry.
    await tx.insert(intakeTaskNotes).values({ id: note.id, orgId: caller.orgId, taskId: task.id, authorUserId: caller.userId, source: note.source ?? "member",
      body: note.body, ...(note.createdAt === undefined ? {} : { createdAt: new Date(note.createdAt) }) }).onConflictDoNothing();
    await writeTask(tx, caller.orgId, task.id, await taskCounts(tx, caller.orgId, task.id));
  });
  const stored = (await loadTaskNotes(caller.orgId, task.id)).find((entry) => entry.id === note.id);
  if (!stored) throw new IntakeError(409, "duplicate", "This note id is taken.");
  return intakeJson(stored);
});

/** `GET …/records/:id/attachments`: the task's attachments, without their bytes. */
export const listTaskAttachments = (req: Request, params: Params) => answer(async () => {
  const { task } = await taskOf(req, params, false);
  return intakeJson({ attachments: (await listAttachments(task.id)).map(item) });
});

/**
 * `POST …/records/:id/attachments` (multipart `files[]`, optionally one file under the client's
 * `id`): bounded by the task's address's caps as at ingest; the same id again answers the
 * attachment that exists.
 */
export const addAttachments = (req: Request, params: Params) => answer(async () => {
  const { caller, task } = await taskOf(req, params, true);
  const endpointId = task.values.intakeEndpointId;
  let caps = DESKTOP_CAPS;
  if (typeof endpointId === "string") {
    const [endpoint] = await db.select({ maxAttachmentBytes: dataDirTaskSources.maxAttachmentBytes, maxSubmissionBytes: dataDirTaskSources.maxSubmissionBytes })
      .from(dataDirTaskSources).where(eq(dataDirTaskSources.endpointId, endpointId)).limit(1);
    if (!endpoint) throw new IntakeError(404, "not_found", "no such endpoint");
    caps = endpoint;
  }
  const form = await readLimitedForm(req, caps.maxSubmissionBytes);
  const files = [...form.getAll("files[]"), ...form.getAll("files")].filter((entry): entry is File => entry instanceof File);
  if (files.length === 0) throw new IntakeError(400, "invalid_request", "no files in the upload");
  if (files.length > MAX_FILES) throw new IntakeError(413, "too_large", `at most ${MAX_FILES} attachments per upload`);
  const requested = form.get("id");
  const attachmentId = requested === null ? undefined : parseOrThrow(UuidSchema, requested, "attachment id");
  if (attachmentId !== undefined && files.length !== 1) throw new IntakeError(400, "invalid_request", "an attachment id names exactly one file");
  const existing = (await listAttachments(task.id)).find((file) => file.id === attachmentId);
  const stored = existing ? [item(existing)] : [];
  for (const file of existing ? [] : files) {
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength > caps.maxAttachmentBytes)
      throw new IntakeError(413, "too_large", `attachment "${file.name}" exceeds this endpoint's ${caps.maxAttachmentBytes}-byte limit`);
    stored.push(item(await putAttachment({ ...(attachmentId === undefined ? {} : { id: attachmentId }), taskId: task.id,
      filename: file.name || "attachment", contentType: file.type || "application/octet-stream", bytes })));
  }
  // Also after a retry: an earlier try may have stopped before the counts.
  await writeCounts(caller, task.id);
  return intakeJson({ attachments: stored }, existing ? 200 : 201);
});

/** `GET …/records/:id/attachments/:attachmentId`: its bytes, as a download (the old route's headers). */
export const readTaskAttachment = (req: Request, params: Params) => answer(async () => {
  const { task, attachmentId } = await taskOf(req, params, false);
  const file = attachmentId === undefined ? null : await getAttachment(attachmentId);
  // The attachment must be one of THIS task's: the id alone never opens a client's document.
  if (!file || file.taskId !== task.id) throw new IntakeError(404, "not_found", "no such attachment");
  return new Response(new Uint8Array(file.bytes), { headers: { ...NO_STORE, "Content-Type": file.contentType, "Content-Length": String(file.size),
    "Content-Disposition": `attachment; filename="${file.filename.replace(/["\\]/g, "_")}"`, "X-Content-Type-Options": "nosniff", ETag: `"${file.sha256}"` } });
});

/** `DELETE …/records/:id/attachments/:attachmentId`: gone already is fine. */
export const deleteTaskAttachment = (req: Request, params: Params) => answer(async () => {
  const { caller, task, attachmentId } = await taskOf(req, params, true);
  const existing = (await listAttachments(task.id)).find((file) => file.id === attachmentId);
  if (existing) await deleteAttachment(existing.id);
  await writeCounts(caller, task.id);
  return intakeJson({ ok: true });
});

/** `GET …/records/:id/intake`: the submission Intake filed the task from; 404 for any other task. */
export const readIntake = (req: Request, params: Params) => answer(async () => {
  const { caller, task } = await taskOf(req, params, false);
  const [row] = await db.select({ submissionId: intakeTasks.submissionId }).from(intakeTasks)
    .where(and(eq(intakeTasks.orgId, caller.orgId), eq(intakeTasks.id, task.id)));
  const submission = row?.submissionId ? (await loadSubmissions(caller.orgId, [row.submissionId])).get(row.submissionId) : undefined;
  if (submission === undefined) throw new IntakeError(404, "not_found", "Not an intake task.");
  return intakeJson({ submission });
});
