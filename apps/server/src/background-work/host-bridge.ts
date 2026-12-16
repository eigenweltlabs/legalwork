import type { ChannelMessage, WorkMessage } from "../host-channel.js";
import { backgroundWork, type BackgroundJob, type BackgroundWork, type JobSnapshot } from "./scheduler.js";

type FromHost = Extract<WorkMessage, { type: "workStart" | "workProgress" | "workFinish" | "workInput" }>;

/**
 * Serves this process's scheduler to the desktop main process when the server runs in its own utility process
 * (host-process.ts). Main's jobs (transcription of imports) become jobs here under the id main gave them; main
 * learns every change from one state message, sent only when the scheduler's state changed. Main applies the
 * pace to its own worker processes itself, so no pid crosses the process border.
 */
export function serveBackgroundWork(post: (message: ChannelMessage) => void, work: BackgroundWork = backgroundWork()) {
  const jobs = new Map<string, BackgroundJob>();
  const hostIds = new Map<string, string>();
  let last = "";
  let holding = false;

  function publish() {
    if (holding) return;
    const snapshot: JobSnapshot[] = work.snapshot().map(job => {
      const id = hostIds.get(job.id);
      return id ? { ...job, id } : job;
    });
    const key = JSON.stringify(snapshot);
    if (key === last) return;
    last = key;
    post({ type: "workState", limits: { transcription: work.limits.transcription }, jobs: snapshot });
  }

  function receive(message: FromHost) {
    switch (message.type) {
      case "workStart": {
        if (jobs.has(message.id)) return;
        const { id, kind, origin, label, cancellable } = message;
        // The scheduler reports the new job before it has main's id; publish once the id is known.
        holding = true;
        let job: BackgroundJob;
        try {
          job = work.start({ kind, origin, label, ...cancellable ? { cancel: () => post({ type: "workCancel", id }) } : {} });
        } finally { holding = false; }
        jobs.set(id, job);
        hostIds.set(job.id, id);
        publish();
        return;
      }
      case "workProgress":
        jobs.get(message.id)?.progress(message.done, message.total);
        return;
      case "workFinish": {
        const job = jobs.get(message.id);
        if (!job) return;
        jobs.delete(message.id);
        hostIds.delete(job.id);
        job.finish();
        return;
      }
      case "workInput":
        work.noteInput();
        return;
    }
  }

  const unsubscribe = work.subscribe(publish);
  // At once, so main has the limits before its first transcription.
  publish();
  return { receive, close: unsubscribe };
}
