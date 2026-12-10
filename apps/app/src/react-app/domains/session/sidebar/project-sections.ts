import type { WorkspaceSessionGroup } from "@/app/types";
import { workspaceLabel } from "./utils";

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** A–Z by the name the sidebar shows; "Matter 2" comes before "Matter 10". */
export function sortProjectGroupsByName(groups: WorkspaceSessionGroup[]): WorkspaceSessionGroup[] {
  return groups.toSorted((a, b) => byName.compare(workspaceLabel(a.workspace), workspaceLabel(b.workspace)));
}

export function projectSectionGroups(groups: WorkspaceSessionGroup[], roles: Record<string, "owner" | "member">, shared: boolean): WorkspaceSessionGroup[] {
  return groups.filter((group) => (roles[group.workspace.id] === "member") === shared);
}

/** Reordering one section must preserve the positions of all other projects. */
export function reorderProjectSection(allIds: string[], sectionIds: string[]): string[] {
  const included = new Set(sectionIds);
  let index = 0;
  return allIds.map((id) => included.has(id) ? sectionIds[index++] : id);
}
