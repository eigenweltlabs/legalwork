import type { Project } from "../types";
import { store } from "./store";

/** The member's projects: what an app offers when the member chooses where something belongs. */
export const projects = {
  list(): Promise<Project[]> {
    return store.projects.load();
  },
};
