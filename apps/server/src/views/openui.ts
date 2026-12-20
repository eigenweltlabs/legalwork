// Bundled into the packaged server, which has no workspace package links.
// Kept apart from schema.ts: the agent plugins import schema.ts, and the
// OpenUI catalog (with its own zod copy) must not load with every plugin import.
export { isLocalOpenUIProgram } from "@legalwork/openui/catalog";
export { dashboardProgramErrors, dashboardProgram, storedDashboardProgram, DASHBOARD_PROGRAM_HEADER } from "@legalwork/openui/validation";
