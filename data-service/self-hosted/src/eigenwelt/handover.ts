// Tasks intake handed over (docs/data-service.md): filed here with their files, then
// confirmed to Eigenwelt, which keeps nothing of them after that.

import type { HandoverItem } from "@teameigenweltlabs/data-service-core/contract";
import { sql } from "drizzle-orm";
import { fileIntakeTask, fileMissingAttachments } from "@teameigenweltlabs/data-service-core/api";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { log } from "../log";
import * as platform from "./client";
import type { ServiceState } from "./state";

/** Files one task intake handed over, once: a retry after a crash finds it filed. */
export async function fileHandover(state: ServiceState, item: HandoverItem): Promise<void> {
  const files = await Promise.all(item.files.map(async (file) => ({
    filename: file.filename,
    contentType: file.contentType,
    bytes: await platform.handoverFile(state.platformUrl, item.id, file.idx),
  })));
  const { task, submission } = item.payload;
  await withServiceDatabase("data-service/handover", async () => {
    const existing = await db.execute(sql`SELECT 1 FROM intake_tasks WHERE id = ${task.id}`);
    // Filed before, perhaps without all its files (storage failed in between): complete it.
    if (existing.rows.length > 0) {
      const filed = await fileMissingAttachments(task.id, files);
      if (filed > 0) log("data_service_task_completed", { taskId: item.id, files: filed });
      return;
    }
    if (submission) {
      await db.execute(sql`INSERT INTO data_dir_submissions
          (id, org_id, channel, sender_email, auth_results, raw_payload, permission_decision, permission_reason, received_at)
        VALUES (${submission.id}, ${state.orgId}, ${submission.channel}, ${submission.senderEmail},
          ${submission.authResults === undefined ? null : JSON.stringify(submission.authResults)}::jsonb,
          ${JSON.stringify(submission.rawPayload ?? {})}::jsonb, ${submission.permissionDecision}, ${submission.permissionReason},
          ${new Date(submission.receivedAt)})
        ON CONFLICT (id) DO NOTHING`);
    }
    // An address the directory does not know yet would fail the foreign key; the task keeps no address then.
    const known = task.endpointId === null ? [] : (await db.execute(sql`SELECT 1 FROM data_dir_task_sources WHERE endpoint_id = ${task.endpointId}`)).rows;
    await fileIntakeTask({
      ...task,
      endpointId: known.length > 0 ? task.endpointId : null,
      dueDate: task.dueDate === null ? null : new Date(task.dueDate),
    }, files);
  });
  await platform.acknowledgeHandover(state.platformUrl, item.id);
  log("data_service_task_filed", { taskId: item.id, files: files.length });
}
