import { eq } from "drizzle-orm";

import { db } from "../../../../../db/client.ts";
import { dataDirTaskSources } from "../../../../../db/schema.ts";
import { listAttachments, putAttachment } from "../../../../../tasks/attachment-storage.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../../host/index.ts";
import { refuseOldTaskSync } from "../../../../../back-office/task-records.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../../../http/errors.ts";
import { loadVisibleTask } from "../../../../../tasks/wire.ts";
import { parseOrThrow, readLimitedForm, UuidSchema } from "../../../../../http/request.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

const MAX_FILES = 25;

/**
 * The caps for a task that arrived at no endpoint (filed from LegalWork): the
 * desktop's own upload limit, so a file it accepted is never refused here.
 */
const DESKTOP_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DESKTOP_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Attach files to a task — a member adding the scan that arrived by post, or
 * the desktop pushing what an agent produced.
 *
 * Visibility-filtered like every other task route, and bounded by the SAME
 * per-endpoint caps as ingest: a member cannot use a task to put a file into
 * the database that the endpoint would have refused at the door. A single
 * file may carry the client's own `id`; the same id pushed again (a retry
 * after a lost answer) returns the attachment that already exists.
 */
async function POSTWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await refuseOldTaskSync(caller.orgId);
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");

    const task = await loadVisibleTask(caller, id);
    if (task === null) throw new IntakeError(404, "not_found", "no such task");

    let caps = { maxAttachmentBytes: DESKTOP_MAX_ATTACHMENT_BYTES, maxSubmissionBytes: DESKTOP_MAX_UPLOAD_BYTES };
    if (task.endpointId !== null) {
      const [endpoint] = await db
        .select({
          maxAttachmentBytes: dataDirTaskSources.maxAttachmentBytes,
          maxSubmissionBytes: dataDirTaskSources.maxSubmissionBytes,
        })
        .from(dataDirTaskSources)
        .where(eq(dataDirTaskSources.endpointId, task.endpointId))
        .limit(1);
      if (!endpoint) throw new IntakeError(404, "not_found", "no such endpoint");
      caps = endpoint;
    }

    const form = await readLimitedForm(req, caps.maxSubmissionBytes);
    const files = [...form.getAll("files[]"), ...form.getAll("files")].filter(
      (entry): entry is File => entry instanceof File,
    );
    if (files.length === 0) throw new IntakeError(400, "invalid_request", "no files in the upload");
    if (files.length > MAX_FILES) {
      throw new IntakeError(413, "too_large", `at most ${MAX_FILES} attachments per upload`);
    }

    const requestedId = form.get("id");
    let attachmentId: string | undefined;
    if (requestedId !== null) {
      if (files.length !== 1) {
        throw new IntakeError(400, "invalid_request", "an attachment id names exactly one file");
      }
      attachmentId = parseOrThrow(UuidSchema, requestedId, "attachment id");
      const existing = (await listAttachments(task.id)).find((file) => file.id === attachmentId);
      if (existing) {
        return intakeJson({
          attachments: [
            { id: existing.id, filename: existing.filename, contentType: existing.contentType, size: existing.size },
          ],
        });
      }
    }

    const stored = [];
    for (const file of files) {
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.byteLength > caps.maxAttachmentBytes) {
        throw new IntakeError(
          413,
          "too_large",
          `attachment "${file.name}" exceeds this endpoint's ${caps.maxAttachmentBytes}-byte limit`,
        );
      }
      const meta = await putAttachment({
        ...(attachmentId === undefined ? {} : { id: attachmentId }),
        taskId: task.id,
        filename: file.name || "attachment",
        contentType: file.type || "application/octet-stream",
        bytes,
      });
      stored.push({
        id: meta.id,
        filename: meta.filename,
        contentType: meta.contentType,
        size: meta.size,
      });
    }
    return intakeJson({ attachments: stored }, 201);
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
