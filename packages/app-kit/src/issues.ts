import type { AppIssue } from "@legalwork/types/apps";
import { notify } from "./bridge";
import { ISSUE_FILE_MAX, ISSUE_MESSAGE_MAX } from "./protocol";

const reported = new Set<string>();

/** The issue within what the contract lets a notice carry: the host drops a notice that does not fit. */
export function clipIssue(issue: AppIssue): AppIssue {
  const { file, line, hint, ...rest } = issue;
  return {
    ...rest,
    message: issue.message.slice(0, ISSUE_MESSAGE_MAX) || "The app ran into a problem.",
    ...(file ? { file: file.slice(0, ISSUE_FILE_MAX) } : {}),
    ...(line && Number.isInteger(line) && line > 0 ? { line } : {}),
    ...(hint ? { hint: hint.slice(0, ISSUE_MESSAGE_MAX) } : {}),
  };
}

/** Tells LegalWork about a problem of the running app, once per distinct problem. */
export function reportIssue(issue: AppIssue): void {
  const clipped = clipIssue(issue);
  const key = JSON.stringify([clipped.severity, clipped.code, clipped.message, clipped.file, clipped.line]);
  if (reported.has(key)) return;
  reported.add(key);
  if (typeof window !== "undefined") notify({ notice: "issue", issue: clipped });
}

/** The app uses the kit in a way that cannot work as written. Shown to whoever builds it, not to its users. */
export function reportUsage(code: string, message: string, hint?: string): void {
  reportIssue({ severity: "warning", code, message, ...(hint ? { hint } : {}) });
}
