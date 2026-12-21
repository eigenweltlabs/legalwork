import { and, eq } from "drizzle-orm";

import { db } from "../../../../../../db/client.ts";
import { intakeTasks } from "../../../../../../db/schema.ts";
import { deleteAttachment, getAttachment, listAttachments } from "../../../../../../tasks/attachment-storage.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../../../host/index.ts";
import { refuseOldTaskSync } from "../../../../../../back-office/task-records.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson, NO_STORE } from "../../../../../../http/errors.ts";
import { loadVisibleTask } from "../../../../../../tasks/wire.ts";
import { parseOrThrow, UuidSchema } from "../../../../../../http/request.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string; attId: string }> };

/**
 * Download one attachment's bytes.
 *
 * TWO checks, and both are load-bearing: the task must be visible to this
 * caller (the SQL filter), and the attachment must belong to THAT task. Without
 * the second, any attachment id would be readable by anyone who could see any
 * one task — attachments carry a firm's client documents, so the id must never
 * be the only thing standing in front of them.
 *
 * Served as an attachment download: the bytes are sender-controlled, and a
 * client's HTML or SVG rendered inline would run on our origin.
 */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    await refuseOldTaskSync(caller.orgId);
    const route = await params;
    const taskId = parseOrThrow(UuidSchema, route.id, "task id");
    const attachmentId = parseOrThrow(UuidSchema, route.attId, "attachment id");

    const task = await loadVisibleTask(caller, taskId);
    if (task === null) throw new IntakeError(404, "not_found", "no such task");

    const file = await getAttachment(attachmentId);
    if (!file || file.taskId !== task.id) {
      throw new IntakeError(404, "not_found", "no such attachment");
    }

    // A quoted filename with the quotes and backslashes escaped: the name came
    // from the sender, and an unescaped one would break out of the header.
    const safeName = file.filename.replace(/["\\]/g, "_");
    return new Response(new Uint8Array(file.bytes), {
      headers: {
        ...NO_STORE,
        "Content-Type": file.contentType,
        "Content-Length": String(file.size),
        "Content-Disposition": `attachment; filename="${safeName}"`,
        // Belt and braces with the disposition above.
        "X-Content-Type-Options": "nosniff",
        ETag: `"${file.sha256}"`,
      },
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

/**
 * Remove one attachment. The same two checks as the download — visible task,
 * attachment of THAT task — and the task's `updatedAt` moves so a synced
 * machine sees the shorter list on its next pull. Already gone is fine: a
 * retried delete must not fail.
 */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await refuseOldTaskSync(caller.orgId);
    const route = await params;
    const taskId = parseOrThrow(UuidSchema, route.id, "task id");
    const attachmentId = parseOrThrow(UuidSchema, route.attId, "attachment id");

    const task = await loadVisibleTask(caller, taskId);
    if (task === null) throw new IntakeError(404, "not_found", "no such task");

    const existing = (await listAttachments(task.id)).find((file) => file.id === attachmentId);
    if (existing) {
      await deleteAttachment(existing.id);
      await db
        .update(intakeTasks)
        .set({ updatedAt: new Date() })
        .where(and(eq(intakeTasks.id, task.id), eq(intakeTasks.orgId, caller.orgId)));
    }
    return intakeJson({ ok: true });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
