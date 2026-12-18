import { useEffect, useState } from "react";
import { FileAudio, Link2, Loader2, Mic, RefreshCw, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/sonner";
import { SectionHeading, Surface } from "@/react-app/design-system/surface";
import { isElectronRuntime } from "@/app/utils";
import type { AudioRecordingMeta } from "@legalwork/types/audio";
import { currentLocale, t } from "@/i18n";
import { RecordingRow } from "../recorder/recorder-pane";
import { recordingTranscriptTab } from "../recorder/recording-transcript-tabs";
import { useProjectItemDrag, useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { useRecorderStore } from "../recorder/recorder-store";
import { ConfirmModal } from "@/react-app/design-system/modals/confirm-modal";
import { useProjectSyncStore } from "./project-sync-store";

export function ProjectRecordingsPage(props: { projectId: string; onStartRecording: () => void }) {
  const request = useRequestPanelTab({ kind: "workspace", workspaceId: props.projectId });
  const open = (recording: AudioRecordingMeta, preview = false) => request(recordingTranscriptTab(recording), { preview, besideChat: true });
  return <div className="lw-project-page-content lw-project-page-top h-full min-h-0 overflow-y-auto pb-8">
    <ProjectRecordings {...props} onOpenRecording={recording => open(recording, true)} onKeepRecordingOpen={recording => open(recording)} />
  </div>;
}

export function ProjectRecordings(props: {
  projectId: string;
  onStartRecording: () => void;
  onOpenRecording: (recording: AudioRecordingMeta) => void;
  onKeepRecordingOpen: (recording: AudioRecordingMeta) => void;
}) {
  const startDrag = useProjectItemDrag();
  const recordings = useRecorderStore((state) => state.recordings);
  const active = useRecorderStore((state) => state.recording);
  const finalizing = useRecorderStore((state) => state.finalizing);
  const starting = useRecorderStore((state) => state.starting || Boolean(state.importing) || Boolean(state.recording && state.recording.id === state.dictationRecordingId));
  const [linkOpen, setLinkOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // In a shared project, removing a recording may take it from everyone: ask first.
  const shared = useProjectSyncStore((state) => state.shared[props.projectId] === true);
  const [removing, setRemoving] = useState<AudioRecordingMeta | null>(null);
  const desktop = isElectronRuntime();
  const linked = recordings.filter((item) => item.id !== active?.id && item.projectIds?.includes(props.projectId));
  const available = recordings.filter((item) => item.status !== "recording" && !item.projectIds?.includes(props.projectId) && item.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));

  useEffect(() => {
    if (!desktop) { setLoading(false); return; }
    void useRecorderStore.getState().refreshRecordings().catch(() => toast.error(t("projects.failed"))).finally(() => setLoading(false));
  }, [desktop]);

  const setLink = async (id: string, value: boolean) => {
    setPendingId(id);
    try {
      await useRecorderStore.getState().setRecordingProject(id, props.projectId, value);
      if (value) setLinkOpen(false);
    } catch {
      toast.error(t("recorder.link_failed"));
    } finally {
      setPendingId(null);
    }
  };
  const linkExisting = () => { setSearch(""); setLinkOpen(true); };
  const stop = () => { void useRecorderStore.getState().stopRecording().catch(() => toast.error(t("projects.failed"))); };
  const refresh = async () => {
    setLoading(true);
    try { await useRecorderStore.getState().refreshRecordings(); }
    catch { toast.error(t("projects.failed")); }
    finally { setLoading(false); }
  };

  return <>
    <ContextMenu>
    <ContextMenuTrigger render={<section aria-label={t("recorder.recordings_title")} />}>
    <SectionHeading title={t("recorder.recordings_title")} action={
      <Button variant="ghost" size="icon-sm" disabled={!desktop} aria-label={t("recorder.link_existing")} title={t("recorder.link_existing")} onClick={linkExisting}><Link2 className="size-4" /></Button>
    } />
    <div className="mt-3 space-y-2">
      {active?.projectIds?.includes(props.projectId) ? <ContextMenu>
      <ContextMenuTrigger render={<Surface className="flex flex-wrap items-center gap-3 rounded-xl px-4 py-3" />}>
        <span className="size-2 rounded-full bg-red-9" />
        <button type="button" className="min-w-0 flex-1 truncate text-left text-sm" onClick={() => props.onOpenRecording(active)}>{active.title}</button>
        <Button variant="outline" size="sm" disabled={finalizing} onClick={stop}><Square className="size-3 text-red-9" fill="currentColor" />{t(finalizing ? "recorder.finishing" : "recorder.stop_recording")}</Button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => props.onOpenRecording(active)}><FileAudio />{t("projects.open")}</ContextMenuItem>
        <ContextMenuItem disabled={finalizing} onClick={stop}><Square />{t("recorder.stop_recording")}</ContextMenuItem>
      </ContextMenuContent>
      </ContextMenu> : null}
      {linked.map((recording) => <RecordingRow key={recording.id} recording={recording} workspaceTargets={[]} busy={pendingId !== null} onUnlink={() => { if (shared) setRemoving(recording); else void setLink(recording.id, false); }} onOpen={() => props.onOpenRecording(recording)} onKeepOpen={() => props.onKeepRecordingOpen(recording)} onDragRecording={startDrag ? data => startDrag(data, recordingTranscriptTab(recording)) : undefined} />)}
      {!linked.length && !active?.projectIds?.includes(props.projectId) ? <Surface className="flex min-h-24 items-center gap-3 rounded-xl border-border/60 px-4 py-4 text-xs leading-5 text-muted-foreground shadow-none">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60"><FileAudio className="size-4" /></span>
        <p>{loading ? t("projects.loading") : desktop ? t("recorder.project_empty") : t("recorder.desktop_required_body")}</p>
      </Surface> : null}
    </div>
    </ContextMenuTrigger>
    <ContextMenuContent>
      <ContextMenuItem disabled={!desktop || starting || finalizing} onClick={props.onStartRecording}><Mic />{t(active ? "recorder.stop_recording" : "recorder.record")}</ContextMenuItem>
      <ContextMenuItem disabled={!desktop} onClick={linkExisting}><Link2 />{t("recorder.link_existing")}</ContextMenuItem>
      <ContextMenuItem disabled={!desktop || loading} onClick={() => { void refresh(); }}><RefreshCw />{t("common.refresh")}</ContextMenuItem>
    </ContextMenuContent>
    </ContextMenu>
    <Dialog open={linkOpen} onOpenChange={setLinkOpen}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>{t("recorder.link_existing")}</DialogTitle><DialogDescription>{t("recorder.link_existing_hint")}</DialogDescription></DialogHeader>
        <Input autoFocus value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("recorder.search_recordings")} aria-label={t("recorder.search_recordings")} />
        <div className="max-h-[50vh] overflow-y-auto">
          {available.length ? <ul className="divide-y divide-border">
            {available.map((recording) => <li key={recording.id}>
              <Button variant="ghost" disabled={pendingId !== null} className="h-auto w-full justify-start gap-3 px-3 py-3 text-left font-normal" onClick={() => { void setLink(recording.id, true); }}>
                <FileAudio className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{recording.title}</span><span className="block text-xs text-muted-foreground">{new Date(recording.createdAt).toLocaleDateString(currentLocale())}</span></span>
                {pendingId === recording.id ? <Loader2 className="size-4 animate-spin" /> : <Link2 className="size-4 text-muted-foreground" />}
              </Button>
            </li>)}
          </ul> : <p className="py-8 text-center text-sm text-muted-foreground">{t("recorder.no_recordings_to_link")}</p>}
        </div>
      </DialogContent>
    </Dialog>
    <ConfirmModal open={removing !== null} variant="danger" title={t("recorder.unlink_shared_title", { title: removing?.title ?? "" })} message={t("recorder.unlink_shared_body")}
      confirmLabel={t("recorder.unlink_project")} cancelLabel={t("common.cancel")} pending={pendingId !== null}
      onCancel={() => setRemoving(null)} onConfirm={() => { const recording = removing; if (recording) void setLink(recording.id, false).then(() => setRemoving(null)); }} />
  </>;
}
