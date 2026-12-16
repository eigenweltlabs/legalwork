import type { Project, ProjectDetails } from "../types";
import { store } from "./store";

/** The member's projects: what an app offers when the member chooses where something belongs. */
export const projects = {
  list(): Promise<Project[]> {
    return store.projects.load();
  },
  /** The project the app is open in, with what the member filled in about it; null on a page of its own. */
  current(): Promise<ProjectDetails | null> {
    return store.project.load();
  },
};
