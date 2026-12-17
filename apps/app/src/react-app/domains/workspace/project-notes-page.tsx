import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, StickyNote } from "lucide-react";
import { LegalworkServerError, type LegalworkServerClient, type LegalworkWorkspaceDirectoryEntry } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { ProjectNoteDialog, useProjectNotesFolder } from "./project-note-dialog";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog";
import { toast } from "@/components/ui/sonner";
import { SectionHeading, Surface } from "@/react-app/design-system/surface";
import { ProjectNoteTile } from "./project-note-tile";
import { deleteProjectNote } from "./delete-project-note";
import { noteTitle } from "./project-note-title";

export function useRefreshProjectNotes(workspaceId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["project-files", workspaceId] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", workspaceId] });
    void queryClient.invalidateQueries({ queryKey: ["workspace-files", workspaceId] });
  };
}

export function ProjectNotesPage(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  active: boolean;
  onOpenFile: (entry: LegalworkWorkspaceDirectoryEntry) => void;
  onBeforeDeleteNote: (entry: LegalworkWorkspaceDirectoryEntry) => boolean;
}) {
  const { client, workspaceId } = props;
  const queryClient = useQueryClient();
  const notesFolder = useProjectNotesFolder(client, workspaceId);
  const refreshNotes = useRefreshProjectNotes(workspaceId);
  const [noteOpen, setNoteOpen] = useState(false);
  const [deletingNote, setDeletingNote] = useState<LegalworkWorkspaceDirectoryEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const notes = useQuery({
    queryKey: ["project-notes", workspaceId, client.baseUrl, notesFolder],
    queryFn: async () => {
      const folder = notesFolder ?? "Notes";
      try {
        return await client.listWorkspaceDirectory(workspaceId, folder);
      } catch (error) {
        if (error instanceof LegalworkServerError && error.status === 404 && error.code === "dir_not_found")
          return { path: folder, entries: [], truncated: false };
        throw error;
      }
    },
    enabled: props.active && notesFolder !== undefined,
  });
  const noteEntries = (notes.data?.entries.filter((entry) => entry.kind === "file" && /\.md$/i.test(entry.name)) ?? [])
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const deleteNote = async () => {
    if (!deletingNote || deleting) return;
    if (!props.onBeforeDeleteNote(deletingNote)) return;
    setDeleting(true);
    try {
      await deleteProjectNote(client, queryClient, workspaceId, deletingNote.path);
      setDeletingNote(null);
      toast.success(t("projects.note_deleted"));
    } catch {
      toast.error(t("projects.note_delete_failed"));
    } finally { setDeleting(false); }
  };

  return <div className="lw-project-page-content lw-project-page-top h-full min-h-0 overflow-y-auto pb-8">
    <ContextMenu>
      <ContextMenuTrigger render={<section aria-label={t("projects.notes")} />}>
        <SectionHeading title={t("projects.notes")} action={<Button variant="ghost" size="icon-sm" aria-label={t("projects.add_note")} title={t("projects.add_note")} onClick={() => setNoteOpen(true)}><Plus className="size-4" /></Button>} />
        <div className="mt-3">
          {notes.isPending ? <Surface className="rounded-xl px-5"><p role="status" className="py-4 text-sm text-muted-foreground">{t("projects.loading")}</p></Surface>
            : notes.error ? <Surface className="rounded-xl px-5"><p role="alert" className="py-4 text-sm text-destructive">{t("projects.failed")}</p></Surface>
            : noteEntries.length ? (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3 pb-3 pt-1" aria-label={t("projects.notes")}>
                {noteEntries.map((entry) => (
                  <li key={entry.path} className="min-w-0">
                    <ProjectNoteTile client={client} workspaceId={workspaceId} entry={entry} onOpen={() => props.onOpenFile(entry)} onDelete={() => setDeletingNote(entry)} />
                  </li>
                ))}
              </ul>
            ) : (
              <Surface className="flex min-h-24 flex-wrap items-center gap-3 rounded-xl border-border/60 px-4 py-4 shadow-none">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-3/40 text-amber-11"><StickyNote className="size-4" /></span>
                <p className="min-w-36 flex-1 text-xs leading-5 text-muted-foreground">{t("projects.no_notes")}</p>
                <Button variant="ghost" size="sm" className="text-xs" onClick={() => setNoteOpen(true)}><Plus className="size-3.5" />{t("projects.add_note")}</Button>
              </Surface>
            )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => setNoteOpen(true)}><Plus />{t("projects.add_note")}</ContextMenuItem>
        <ContextMenuItem disabled={notes.isFetching} onClick={refreshNotes}><RefreshCw />{t("common.refresh")}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {noteOpen && notesFolder && <ProjectNoteDialog client={client} workspaceId={workspaceId} folder={notesFolder} onClose={() => setNoteOpen(false)} onSaved={refreshNotes} />}
    <AlertDialog open={deletingNote !== null} onOpenChange={(open) => { if (!open && !deleting) setDeletingNote(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("projects.delete_note")}</AlertDialogTitle>
          <AlertDialogDescription>{t("projects.delete_note_confirm", { name: deletingNote ? noteTitle(deletingNote.name) : "" })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>{t("common.cancel")}</AlertDialogCancel>
          <Button variant="destructive" disabled={deleting} onClick={() => { void deleteNote(); }}>{t("projects.delete_note")}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
