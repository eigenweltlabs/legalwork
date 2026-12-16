import { create } from "zustand";
import type { SessionInboxEntry } from "@legalwork/types/scheduled-tasks";

/** Projects of the most recent chats the inbox knows: they fill Recent chats. */
export const RECENT_CHATS_WITH_LISTS = 50;

/** Projects whose chat list is on screen in the sidebar (expanded). */
export const useSessionListDemand = create<{ shown: Record<string, true>; show: (workspaceId: string) => void }>(set => ({
  shown: {},
  show: workspaceId => set(state => state.shown[workspaceId] ? state : { shown: { ...state.shown, [workspaceId]: true } }),
}));

/** The window asks for a project's chat list only when it can be seen: the open
 * project, projects expanded in the sidebar, and the projects of the most
 * recent or pinned chats. The inbox covers unread state for all other projects. */
export function wantedSessionListIds<T extends { id: string }>(input: {
  workspaces: T[];
  serverId: (workspace: T) => string;
  selectedWorkspaceId: string;
  shown: Record<string, true>;
  entries: Record<string, SessionInboxEntry>;
  pinnedSessionIds: Iterable<string>;
}): Set<string> {
  const byServerId = new Map(input.workspaces.map(workspace => [input.serverId(workspace), workspace.id]));
  const wanted = new Set<string>();
  if (input.selectedWorkspaceId) wanted.add(input.selectedWorkspaceId);
  for (const id of Object.keys(input.shown)) wanted.add(id);
  const recent = Object.values(input.entries).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_CHATS_WITH_LISTS);
  const pinned = [...input.pinnedSessionIds].map(id => input.entries[id]).filter(entry => entry !== undefined);
  for (const entry of [...recent, ...pinned]) {
    const id = byServerId.get(entry.workspaceId);
    if (id) wanted.add(id);
  }
  return wanted;
}
