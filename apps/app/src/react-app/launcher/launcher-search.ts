import { matchesSearch, type ContentSearchKind, type ContentSearchResult } from "@legalwork/types/search";
import { isTimekeepingProject } from "@legalwork/types/session-visibility";
import type { LegalworkServerClient, LegalworkWorkspaceInfo } from "@/app/lib/legalwork-server";
import { rankSearchResults } from "../shell/search-ranking";

export type Filter = "all" | ContentSearchKind | "recordings";
const prefixes = new Map<string, Filter>([
  ["p", "projects"], ["c", "sessions"], ["t", "tasks"], ["f", "files"], ["r", "recordings"],
]);

export function parseQuery(text: string, selected: Filter) {
  const match = /^([pctfr])\s+/i.exec(text);
  const filter = match && prefixes.get(match[1].toLowerCase());
  return { filter: filter || selected, query: (match ? text.slice(match[0].length) : text).trim() };
}

export function visibleProjects(items: Pick<LegalworkWorkspaceInfo, "id" | "preset" | "name" | "displayName">[], hidden: Set<string>) {
  return items.filter(item => !isTimekeepingProject(item) && item.preset !== "wiki" &&
    item.preset !== "main-assistant" && !hidden.has(item.id))
    .map(item => ({ id: item.id, title: item.displayName?.trim() || item.name }));
}

type Project = { id: string; title: string };
export function projectMatches(projects: Project[], query: string): ContentSearchResult[] {
  return projects.filter(project => !query || matchesSearch(project.title, query)).map(project => ({
    ...project, kind: "projects", workspaceId: project.id, updatedAt: 0, excerpt: "",
  }));
}

export type SearchUpdate = { items: ContentSearchResult[]; partial: boolean; pending: boolean };
const limit = 40;

/** Same endpoints as the command palette. Disk searches have their own smaller pool. */
export async function searchLauncher(
  search: LegalworkServerClient["searchContents"], projects: Project[], filter: Filter, query: string,
  signal: AbortSignal, publish: (update: SearchUpdate) => void,
) {
  if (signal.aborted || query.length < 2 || filter === "recordings" || filter === "projects") return;
  let partial = false;
  let items: ContentSearchResult[] = [];
  const run = async (id: string, kind: "tasks" | "files" | "sessions") => {
    try {
      const result = await search(id, kind, query, signal);
      if (signal.aborted) return;
      partial ||= Boolean(result.limited || result.skipped || result.unprepared || result.preparing || result.incomplete);
      if (!result.items.length) return;
      partial ||= items.length + result.items.length > limit;
      items = rankSearchResults(items.concat(result.items), query).slice(0, limit);
      publish({ items, partial, pending: true });
    } catch {
      partial = true;
    }
  };
  const pool = (kind: "files" | "sessions", count: number) => {
    if (filter !== "all" && filter !== kind) return [];
    let next = 0;
    return Array.from({ length: Math.min(count, projects.length) }, async () => {
      while (next < projects.length && !signal.aborted) await run(projects[next++].id, kind);
    });
  };
  await Promise.all([
    filter === "all" || filter === "tasks" ? run("", "tasks") : undefined,
    ...pool("sessions", 3), ...pool("files", 2),
  ]);
  if (!signal.aborted) publish({ items, partial, pending: false });
}
