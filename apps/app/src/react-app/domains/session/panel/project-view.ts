import { t } from "@/i18n";

const projectViewLabels = {
  home: "workspace.overview",
  calendar: "calendar.title",
  tasks: "projects.tasks",
  reviews: "projects.tab_review",
  files: "projects.files",
  sessions: "projects.sessions",
  notes: "projects.notes",
  recordings: "recorder.recordings_title",
  dashboards: "views.dashboards",
  "back-office": "sidebar.backOffice",
} as const;

export type ProjectView = keyof typeof projectViewLabels;

export function isProjectView(value: unknown): value is ProjectView {
  return typeof value === "string" && Object.hasOwn(projectViewLabels, value);
}

export function projectViewLabel(view: ProjectView) {
  return t(projectViewLabels[view]);
}
