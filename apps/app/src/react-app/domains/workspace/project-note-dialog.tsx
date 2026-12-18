import { useRequestPanelTab } from "@/react-app/domains/session/panel/panel-tab-destination";
import { projectErrorMessage } from "./project-errors";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { t } from "@/i18n";

/**
 * Where a project's notes are: `Notes` in its folder, or, for a project with
 * folder connections, the Notes folder beside its engine files, by its
 * absolute path (a relative one would land in the main folder).
 */
export function useProjectNotesFolder(client: LegalworkServerClient, workspaceId: string) {
  const setup = useQuery({ queryKey: ["project-notes-folder", client.baseUrl, workspaceId], queryFn: () => client.projectSetup(workspaceId), staleTime: Infinity, retry: false });
  return setup.data ? setup.data.notesFolder ?? "Notes" : setup.error ? "Notes" : undefined;
}

export function ProjectNoteDialog(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  /** The project's notes folder (useProjectNotesFolder). */
  folder: string;
  /** The side panel control it opens out of. */
  flyout?: HTMLElement | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const requestPanelTab = useRequestPanelTab();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const name =
        title
          .trim()
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
          .slice(0, 80)
          .replace(/[. ]+$/g, "") || "Note";
      // A new note: under an erased note's name the server gives it the next free one (`path`).
      const requested = `${props.folder}/${name}-${crypto.randomUUID().slice(0, 8)}.md`;
      const { path } = await props.client.writeWorkspaceFile(props.workspaceId, {
        path: requested,
        content: `# ${title.trim()}\n\n`,
        createOnly: true,
      });
      requestPanelTab({
        id: `file:${path.toLowerCase()}`,
        type: "artifact",
        label: path === requested ? `${name}.md` : path.split("/").at(-1) ?? path,
        preview: "markdown",
        value: path,
      });
      props.onSaved();
      props.onClose();
    } catch (error) {
      setError(projectErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogContent flyout={props.flyout} className="sm:max-w-xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t("projects.add_note")}</DialogTitle>
          <DialogDescription>
            {t("projects.note_editor_hint")}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            autoFocus
            required
            maxLength={200}
            aria-label={t("projects.note_title")}
            placeholder={t("projects.note_title")}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            disabled={busy}
          />
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={props.onClose}
            >
              {t("projects.cancel")}
            </Button>
            <Button type="submit" disabled={busy || !title.trim()}>
              {busy ? t("projects.saving") : t("projects.add_note")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
