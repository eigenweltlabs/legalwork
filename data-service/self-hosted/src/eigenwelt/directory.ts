// The firm's directory as Eigenwelt sends it with the poll (docs/data-service.md): its
// members, their names and the task sources, kept in the data_dir_* tables the
// firm-data code reads instead of the platform's own.

import type { DataDirectory } from "@teameigenweltlabs/data-service-core/contract";
import { sql } from "drizzle-orm";
import { removeMemberFromFirmData } from "@teameigenweltlabs/data-service-core/api";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { log } from "../log";

/** A directory that would drop this share of the firm at once is held back as implausible. */
const MAX_MEMBER_DROP = 0.5;
/** ... until Eigenwelt has sent it unchanged this long: a glitch upstream does not last, a real change does. */
const HOLD_BACK_MS = 30 * 60 * 1000;
let heldBack: { hash: string; since: number } | null = null;

/** Test seam: forget a held-back directory, as a restart does. */
export function resetHeldBackForTest(): void {
  heldBack = null;
}

/**
 * Brings the directory tables to what Eigenwelt sent. People who left keep
 * their names (old tasks and notes still show them); members who left are
 * taken off the firm's projects, as the platform does. Answers whether it
 * took all of it: removals held back are asked for again at the next poll.
 */
export async function applyDirectory(orgId: string, directory: DataDirectory, hash: string): Promise<boolean> {
  return await withServiceDatabase("data-service/directory", async () => {
    const current = await db.execute<{ user_id: string }>(sql`SELECT user_id FROM data_dir_members WHERE org_id = ${orgId}`);
    const next = new Set(directory.members.map((member) => member.userId));
    const leaving = current.rows.map((row) => row.user_id).filter((userId) => !next.has(userId));
    // A firm always has a member; an empty or decimated list is a glitch upstream, not a decision,
    // unless Eigenwelt keeps sending it for half an hour.
    let plausible = next.size > 0 && (current.rows.length < 4 || leaving.length / current.rows.length <= MAX_MEMBER_DROP);
    if (plausible) heldBack = null;
    else if (next.size > 0 && heldBack?.hash === hash && Date.now() - heldBack.since >= HOLD_BACK_MS) {
      plausible = true;
      heldBack = null;
      log("data_service_directory_applied_after_hold", { members: next.size, leaving: leaving.length });
    } else if (heldBack?.hash !== hash) {
      heldBack = { hash, since: Date.now() };
      log("data_service_directory_held_back", { members: next.size, leaving: leaving.length });
    }

    await db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO data_dir_firms (org_id, name) VALUES (${orgId}, ${directory.firm.name})
        ON CONFLICT (org_id) DO UPDATE SET name = excluded.name`);
      for (const user of directory.users) {
        await tx.execute(sql`INSERT INTO data_dir_users (user_id, name, email) VALUES (${user.userId}, ${user.name}, ${user.email})
          ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, email = excluded.email`);
      }
      for (const member of directory.members) {
        await tx.execute(sql`INSERT INTO data_dir_members (org_id, user_id, role) VALUES (${orgId}, ${member.userId}, ${member.role})
          ON CONFLICT (org_id, user_id) DO UPDATE SET role = excluded.role`);
      }
      if (plausible) {
        for (const userId of leaving) {
          await tx.execute(sql`DELETE FROM data_dir_members WHERE org_id = ${orgId} AND user_id = ${userId}`);
        }
      }
      for (const source of directory.taskSources) {
        await tx.execute(sql`INSERT INTO data_dir_task_sources
            (endpoint_id, org_id, name, visibility, initial_status, max_attachment_bytes, max_submission_bytes)
          VALUES (${source.endpointId}, ${orgId}, ${source.name}, ${source.visibility}, ${source.initialStatus},
            ${source.maxAttachmentBytes}, ${source.maxSubmissionBytes})
          ON CONFLICT (endpoint_id) DO UPDATE SET name = excluded.name, visibility = excluded.visibility,
            initial_status = excluded.initial_status, max_attachment_bytes = excluded.max_attachment_bytes,
            max_submission_bytes = excluded.max_submission_bytes`);
      }
      // An address that went away leaves its tasks with the firm (they keep no address).
      const kept = directory.taskSources.map((source) => source.endpointId);
      await tx.execute(kept.length
        ? sql`DELETE FROM data_dir_task_sources WHERE org_id = ${orgId} AND NOT (endpoint_id = ANY(${sql.param(kept)}::uuid[]))`
        : sql`DELETE FROM data_dir_task_sources WHERE org_id = ${orgId}`);
      await tx.execute(sql`INSERT INTO data_dir_task_settings (org_id, desktop_visibility) VALUES (${orgId}, ${directory.firm.desktopVisibility})
        ON CONFLICT (org_id) DO UPDATE SET desktop_visibility = excluded.desktop_visibility`);
    });
    if (plausible) for (const userId of leaving) await removeMemberFromFirmData(orgId, userId);
    return plausible;
  });
}
