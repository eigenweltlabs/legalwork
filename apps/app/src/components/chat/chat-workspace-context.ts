import type { FirstProjectSuggestion } from "@legalwork/types/workspace";
import { createContext } from "react";

export const ChatWorkspaceContext = createContext<"project" | "wiki" | "timekeeping">("project");

// Keep source references in memory and scoped to the first chat, outside project fields.
export type FirstProjectChat = {
  workspaceId: string;
  sessionId: string | null;
  project: FirstProjectSuggestion;
};
export const FirstProjectContext = createContext<FirstProjectChat | null>(null);
