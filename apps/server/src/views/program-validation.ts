import type { ViewInput } from "@legalwork/types/views";
import { ApiError } from "../errors.js";
import { dashboardProgram, dashboardProgramErrors, storedDashboardProgram } from "./openui.js";
import { copyViewFile as copyFile } from "./schema.js";

/** Validate exactly the program that will be persisted, with the strict 1.x catalog. */
export function currentViewInput(input: ViewInput, allowLegacyLayout: boolean): ViewInput {
  const program = storedDashboardProgram(input.program, allowLegacyLayout);
  if (program === null) throw new ApiError(400, "invalid_view_program", "Unsupported dashboard program format.");
  if (program.length > 100_000) throw new ApiError(413, "view_too_large", "The upgraded program exceeds 100,000 characters.");
  const current = { ...input, program };
  validateDashboardProgram(current);
  return current;
}

/** Snapshot transfer and same-owner copies use the same importer as first open. */
export function copyViewFile(bytes: Uint8Array, keepQueries = false): Uint8Array {
  return copyFile(bytes, undefined, keepQueries, input => currentViewInput(input, true));
}

export function sameDashboardProgram(left: string, right: string) {
  if (left === right) return true;
  const source = dashboardProgram(left);
  return source !== null && source === dashboardProgram(right);
}

export function dashboardDiagnostics(input: ViewInput, allowLegacyLayout = false) {
  const bindings = [...Object.keys(input.queries), ...Object.keys(input.datasets ?? {})];
  const issues = dashboardProgramErrors(input.program, bindings, allowLegacyLayout);
  if (issues.length) return { issues: issues.slice(0, 20), issueCount: issues.length };
}

export function validateDashboardProgram(input: ViewInput, allowLegacyLayout = false) {
  const diagnostics = dashboardDiagnostics(input, allowLegacyLayout);
  if (!diagnostics) return;
  const summary = diagnostics.issues.slice(0, 8).map(issue =>
    [issue.statementId, issue.component, issue.message, issue.hint].filter(Boolean).join(" ")
  ).join("\n");
  throw new ApiError(400, "invalid_view_program",
    "Correct the dashboard program and retry the same tool and target.\n" + summary, diagnostics);
}
