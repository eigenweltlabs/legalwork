import { availableParallelism, cpus } from "node:os";

function cores() {
  // Bun can return undefined from availableParallelism after PDF processing (see agent-sandbox/resources.ts).
  const count = availableParallelism();
  return Number.isInteger(count) && count > 0 ? count : Math.max(1, cpus().length);
}

/** The only place for the numbers that bound LegalWork's heavy background work (OCR and document preparation,
 * local transcription, sandbox boot). The scheduler applies them; workers and the recorder read them from here. */
export const backgroundBudgets = {
  /** The app counts as busy for this long after the last key, click or scroll in one of its windows, and after a
   * chat turn ended. Long enough to span the pauses between typed words. */
  quietMs: 2_000,
  /** A chat turn whose engine sent nothing for this long counts as finished, so a lost end event or a turn that
   * waits for a long tool cannot hold background work back for good. A streaming turn sends events all the time. */
  turnStaleMs: 2 * 60_000,
  /** Longest pause in one piece while the user works or a chat turn runs. Then the job runs throttled for
   * `sliceMs`, so it never starves: a job the user waits for loses at most 5 s in every 7 s, other work at
   * most 30 s in every 32 s. Work for the running chat turn itself is never paused. */
  maxPauseMs: { interactive: 0, user: 5_000, background: 30_000 },
  sliceMs: 2_000,
  /** OCR and layout models (QF20): at most 2 compute threads, and 2 cores left for the window, chats and the
   * engine (1 thread on 2 cores). The worker stays loaded this long after its last page. */
  ocr: { threads: Math.min(2, Math.max(1, cores() - 2)), workerIdleMs: 120_000 },
  /** Local speech models (QF16): 2 decode threads; loaded on first use and released after 5 idle minutes; an
   * import counts as stalled when its worker has sent nothing for 3 minutes. */
  transcription: { threads: 2, idleUnloadMs: 5 * 60_000, stallMs: 3 * 60_000 },
};

export type BackgroundBudgets = typeof backgroundBudgets;
