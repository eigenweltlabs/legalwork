import { LegalworkServerError } from "@/app/lib/legalwork-server";
import { usePanelTabStore, type PanelTab } from "../panel/panel-tab-store";

/** The server refused a save because the note was erased (docs/back-office.md, "Erase"): the editor stops saving. */
export const noteErased = (error: unknown) => error instanceof LegalworkServerError && error.status === 409 && error.code === "note_erased";

/**
 * After a save: the note got another name because an erased note had its name (the server wrote to `written`), so its
 * open tabs follow it. Answers whether they did.
 */
export function followRenamedNote(requested: string, written: string): boolean {
  if (written === requested) return false;
  const state = usePanelTabStore.getState();
  const name = written.split("/").at(-1) ?? written;
  for (const session of Object.values(state.sessions))
    for (const tab of session.tabs)
      if (tab.type === "artifact" && tab.value === requested) {
        const moved: PanelTab = { ...tab, id: `file:${written.toLowerCase()}`, value: written, label: name };
        state.replaceTab(tab.id, moved);
      }
  return true;
}
