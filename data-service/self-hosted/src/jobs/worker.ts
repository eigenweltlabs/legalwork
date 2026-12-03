// The data service's own background work, as the platform's /api/jobs/sync
// does it for hosted firms: deleting objects whose rows went, and queueing
// calendar reminders that are due.

import { collectCloudCalendarReminders, processObjectDeletions } from "@teameigenweltlabs/data-service-core/api";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import "../host/host";
import { log } from "../log";


export async function runJobsOnce(): Promise<void> {
  await withServiceDatabase("data-service/jobs", async () => {
    const [storage, reminders] = await Promise.allSettled([processObjectDeletions(), collectCloudCalendarReminders()]);
    for (const [job, result] of [["object_deletions", storage], ["calendar_reminders", reminders]] as const) {
      if (result.status === "rejected") log("data_service_job_failed", { job, error: result.reason instanceof Error ? result.reason.message : String(result.reason) });
    }
  });
}

export function startJobs(everyMs = 60_000): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async () => {
    await runJobsOnce();
    if (!stopped) timer = setTimeout(tick, everyMs);
  };
  timer = setTimeout(tick, everyMs);
  return () => { stopped = true; clearTimeout(timer); };
}
