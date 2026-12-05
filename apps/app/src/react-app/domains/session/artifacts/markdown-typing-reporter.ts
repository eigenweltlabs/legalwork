/** Holds the latest edit while the user types and reports it once per pause, or at once when asked (`flush`). */
export function createTypingReporter<Edit>({ delay, report }: { delay: number; report: (edit: Edit) => void }) {
  let pending: { edit: Edit } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const held = pending;
    pending = null;
    if (held) report(held.edit);
  };
  return {
    /** A newer edit replaces the held one: only the latest state is reported. */
    edited(edit: Edit, wait: boolean) {
      pending = { edit };
      if (!wait) { flush(); return; }
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, delay);
    },
    flush,
  };
}
