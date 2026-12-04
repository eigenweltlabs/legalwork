import { appIssue, type AppIssue, type AppMountReport } from "@legalwork/types/apps";

/** starting: the frame has not rendered the app yet. failed: it reported an error, or nothing at all, before it did. */
export type AppMountPhase = "starting" | "ready" | "failed";

/** How long a frame may take to render its app before the mount counts as failed. */
export const APP_START_TIMEOUT_MS = 15_000;
/** A burst of issues becomes one report. */
const ISSUE_BURST_MS = 400;
/** A test mount that came up keeps running this long, so an error right after its first render is in its result. */
const CHECK_SETTLE_MS = 1_500;
/** AppMountReportSchema takes this many issues; repeats of one issue are counted, not listed. */
const REPORT_ISSUES = 50;

export type AppMountOptions = {
  mode: AppMountReport["mode"];
  /** Sends one result to the registry. */
  send: (result: Pick<AppMountReport, "ok" | "issues">) => Promise<unknown>;
  onPhase: (phase: AppMountPhase, issues: AppIssue[]) => void;
  /** The mount's first result was delivered (or could not be). */
  onSettled?: () => void;
  /** False while the frame is out of the document (its tab is in the background): it cannot start then, and is not late. */
  attached?: () => boolean;
  timeoutMs?: number;
  burstMs?: number;
  settleMs?: number;
};

/**
 * One mount of an app's frame, from the registry's side: what the frame
 * reported, and the results sent to the registry. A mount that comes up
 * reports once; issues after that report again, with everything seen so far.
 */
export function createAppMount(options: AppMountOptions) {
  const { mode, timeoutMs = APP_START_TIMEOUT_MS, burstMs = ISSUE_BURST_MS, settleMs = CHECK_SETTLE_MS } = options;
  const issues = new Map<string, AppIssue>();
  let phase: AppMountPhase = "starting";
  let pending: ReturnType<typeof setTimeout> | null = null;
  let sent = "";
  let settled = false;
  let disposed = false;

  const list = () => [...issues.values()];
  const publish = (next: AppMountPhase) => {
    phase = next;
    options.onPhase(phase, list());
  };
  const flush = () => {
    if (pending) clearTimeout(pending);
    pending = null;
    const result = { ok: phase === "ready" && !list().some((issue) => issue.severity === "error"), issues: list().slice(0, REPORT_ISSUES) };
    const signature = JSON.stringify(result);
    if (signature === sent) return;
    sent = signature;
    void options.send(result).catch(() => undefined).then(() => {
      if (settled) return;
      settled = true;
      options.onSettled?.();
    });
  };
  const schedule = (delay: number) => {
    if (pending) clearTimeout(pending);
    pending = setTimeout(flush, delay);
  };
  let timeout = setTimeout(late, timeoutMs);
  function late() {
    if (phase !== "starting") return;
    if (options.attached?.() === false) {
      timeout = setTimeout(late, timeoutMs);
      return;
    }
    issues.set("app_timeout", appIssue("error", "app_timeout", `The app did not start within ${Math.round(timeoutMs / 1000)} seconds.`, {
      hint: "Check that the entry module renders without waiting for anything, and register the app again.",
    }));
    publish("failed");
    flush();
  }

  return {
    /** The frame rendered the app. */
    ready() {
      if (disposed || phase === "ready") return;
      clearTimeout(timeout);
      issues.delete("app_timeout");
      publish("ready");
      if (mode === "check") schedule(settleMs);
      else flush();
    },
    /** The frame, or the app in it, reported a problem. */
    issue(issue: AppIssue) {
      if (disposed) return;
      const key = JSON.stringify([issue.severity, issue.code, issue.message, issue.file, issue.line]);
      const known = issues.get(key);
      issues.set(key, known ? { ...known, count: (known.count ?? 1) + (issue.count ?? 1) } : issue);
      publish(phase === "starting" && issue.severity === "error" ? "failed" : phase);
      // A test mount that came up is already waiting to report everything at once.
      if (!(mode === "check" && phase === "ready" && pending)) schedule(burstMs);
    },
    /** The frame is gone. What it reported in its last moment still reaches the registry. */
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeout);
      if (pending) flush();
    },
  };
}
