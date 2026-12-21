import { followRenamedNote, noteErased } from "./note-save";
import { ViewHostProvider } from "../../views/view-host";
import { useMarkdownStreams } from "./markdown-stream";
import { useDocumentAgentControl, useDocumentRuntimeEntry } from "./document-runtime";
import { useDocumentControlSessions } from "../../../shell/control/document-control-sessions";
import { usePanelTabStore } from "../panel/panel-tab-store";
import { keepHandoffCopy } from "./document-handoff-copy";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, ExternalLink, FolderOpen, X } from "lucide-react";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { attachmentFilename } from "@/app/lib/attachment-filename";
import { openDesktopPath, openDesktopUrl, revealDesktopItemInDir } from "@/app/lib/desktop";
import { resolveLocalFilePath } from "@/app/lib/local-file-path.impl.js";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { ArtifactFrame } from "./artifact-frame";
import { ArtifactIcon } from "./artifact-icon";
import { MarkdownPreview, PreviewError, PreviewLoading } from "./preview";
import { ArtifactMarkdownEditor } from "./artifact-markdown-editor";
import { artifactDocumentKey, documentIsInFront, registerDocumentShutdown, registerUnsavedDocument } from "./docx-document-state";
import { loadMarkdownDraft, savedMarkdownDraft, replaceMarkdownText, type MarkdownDraft } from "./markdown-draft";
import { useControlSurface, type LegalworkControlAction, type LegalworkControlSurface } from "../../../shell/control/control-provider";
import { classifyOpenTarget, isMarkdownFileLink, markdownFileLinkPaths, type OpenTarget } from "./open-target";
import { parseTaskLink } from "../../tasks/task-reference";
import { parseViewReference, viewPanelTab } from "../../views/view-reference";
import { openUnsavedArtifact } from "./document-shutdown-navigation";
import { useRequestOpenTask, useRequestPanelTab } from "../panel/panel-tab-destination";
import { projectFileTab } from "../../workspace/project-file-tab";
import { useProjectFiles } from "../../workspace/project-file-context";
import { parseWikiPageUrl } from "@legalwork/types/wiki";
import { wikiPanelTab } from "../../wiki/wiki-tabs";
import { DocumentAccessBanner, useDocumentOwnership } from "./use-document-ownership";
import { t } from "@/i18n";
import { projectFileDisplayName } from "../../workspace/project-note-title";
import { Switch } from "@/components/ui/switch";
import { useDocumentPreferences } from "./document-preferences";
import { useTextAutosave } from "./use-text-autosave";

/** The file changed in the same place meanwhile: what is there now (the write route's 409). */
function overlapOf(details: unknown): { content: string; updatedAt: number } | null {
  if (typeof details !== "object" || details === null || !("reason" in details) || details.reason !== "overlap" || !("current" in details)) return null;
  const current = details.current;
  if (typeof current !== "object" || current === null || !("content" in current) || !("updatedAt" in current)) return null;
  return typeof current.content === "string" && typeof current.updatedAt === "number" ? { content: current.content, updatedAt: current.updatedAt } : null;
}

/** `Notes/Hallo-ee006b29.md` → `Notes/Hallo-ee006b29 (my version, 2026-09-27 14.03).md`, as sync names its copies. */
function copyPathOf(path: string, label: string, at: Date): string {
  const extension = /\.[^./]+$/.exec(path)?.[0] ?? "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())}`;
  return `${path.slice(0, path.length - extension.length)} (${label}, ${stamp})${extension}`;
}

type Props = {
  sessionId: string;
  client: LegalworkServerClient;
  workspaceId: string;
  workspaceRoot: string;
  isRemoteWorkspace?: boolean;
  target: OpenTarget;
  localReadOnly?: boolean;
  saveActions?: (persist: () => Promise<boolean>, busy: boolean) => ReactNode;
  /** Opens the file in its own app instead of the working copy, such as a Legal storage file from its synced folder. */
  openExternal?: () => Promise<void>;
  onClose: () => void;
};

export function ArtifactMarkdownPanel(props: Props) {
  return <ViewHostProvider client={props.client} owner={{ kind: "workspace", id: props.workspaceId }} readOnly={props.localReadOnly}>
    <ArtifactMarkdownContent {...props} />
  </ViewHostProvider>;
}

function ArtifactMarkdownContent({ sessionId, client, workspaceId, workspaceRoot, isRemoteWorkspace, target, localReadOnly: sourceReadOnly = false, saveActions, openExternal, onClose }: Props) {
  const requestPanelTab = useRequestPanelTab();
  const requestOpenTask = useRequestOpenTask();
  const projectFiles = useProjectFiles();
  const runtimeEntry = useDocumentRuntimeEntry();
  const openEditorLink = useCallback((href: string) => {
    const task = parseTaskLink(href);
    if (task) { requestOpenTask(task.taskId); return; }
    const view = parseViewReference(href);
    if (view) { requestPanelTab(viewPanelTab(client.baseUrl, view)); return; }
    const wiki = parseWikiPageUrl(href);
    if (wiki) { requestPanelTab(wikiPanelTab(client.baseUrl, wiki.wikiId, { kind: "page", path: wiki.path }, wiki.path.split("/").at(-1) ?? wiki.path)); return; }
    if (/^(https?:|mailto:|tel:)/i.test(href)) { void openDesktopUrl(href); return; }
    if (!isMarkdownFileLink(href)) return;
    void (async () => {
      for (const candidate of markdownFileLinkPaths(href, target.value)) {
        const file = await client.statWorkspaceFile(workspaceId, candidate);
        if (!file.exists) continue;
        if (file.kind !== "file") break;
        const name = attachmentFilename(file.path);
        const source = projectFiles?.identify(client, workspaceId, { path: file.path, name });
        if (source) { requestPanelTab(projectFileTab(source)); return; }
        // Persistent editors render outside ProjectFileProvider and already have an owning workspace.
        if (runtimeEntry) {
          requestPanelTab({ id: `file:${file.path.toLowerCase()}`, type: "artifact", label: name,
            value: file.path, preview: classifyOpenTarget(file.path, "file"), source: runtimeEntry.props.tab.source });
          return;
        }
        break;
      }
      toast.error(t("project_files.source_unavailable"));
    })().catch(() => toast.error(t("project_files.source_unavailable")));
  }, [client, requestOpenTask, requestPanelTab, projectFiles, runtimeEntry, target.value, workspaceId]);
  const panel = useRef<HTMLDivElement>(null);
  const streams = useMarkdownStreams(state => state.items);
  const stream = Object.values(streams).findLast(item => item.workspaceId === workspaceId && item.path === target.value);
  const writing = stream?.status === "writing";
  const controlSessionIds = useDocumentControlSessions(sessionId);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<MarkdownDraft | null>(null);
  const draftRef = useRef<MarkdownDraft | null>(null);
  // The editor reports typing once per pause; whatever reads the draft (save, dirty checks, close, agents) takes the rest first.
  const flushEditor = useRef<(() => void) | null>(null);
  const typed = useCallback(() => { flushEditor.current?.(); return draftRef.current; }, []);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const pendingSave = useRef<Promise<boolean> | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [clash, setClash] = useState<{ content: string; updatedAt: number } | null>(null);
  // The note was erased while open: nothing more is saved.
  const [erased, setErased] = useState(false);
  const autosaveKey = JSON.stringify([workspaceId, target.value]);
  const canAutosave = !sourceReadOnly && !saveActions && target.kind === "file";
  const autosave = useDocumentPreferences(state => canAutosave && state.autosave[autosaveKey] !== false);
  const imageUrls = useRef(new Map<string, string>());
  const update = useCallback((fn: (current: MarkdownDraft | null) => MarkdownDraft | null) => {
    flushEditor.current?.();
    draftRef.current = fn(draftRef.current);
    setDraft(draftRef.current);
  }, []);
  const query = useQuery({
    queryKey: ["markdown-editor", workspaceId, target.value, client.baseUrl, runtimeEntry?.generation],
    queryFn: () => client.readWorkspaceFile(workspaceId, target.value),
    enabled: !writing,
    retry: stream ? false : undefined,
    refetchOnWindowFocus: true,
    refetchInterval: sourceReadOnly ? 2000 : false,
  });
  const access = useDocumentOwnership({
    enabled: !sourceReadOnly && !writing && target.kind === "file",
    isLocalWorkspace: !isRemoteWorkspace,
    client, workspaceId, path: target.value,
    refresh: async () => {
      const loaded = await query.refetch();
      if (loaded.error) throw loaded.error;
      if (loaded.data) update(current => loadMarkdownDraft(current, loaded.data.content, loaded.data.updatedAt ?? null));
    },
    revision: () => typed()?.content ?? "",
    dirty: () => { const current = typed(); return Boolean(current && current.content !== current.baseline); },
    discard: async () => {
      const current = typed();
      if (!current) throw new Error(t("markdown.still_loading"));
      const copy = await keepHandoffCopy(client, workspaceId, target.value, current.content);
      update(() => ({ ...current, content: current.baseline }));
      setClash(null); setSaveError(null);
      toast.info(t("document_access.copy_kept", { path: copy }));
    },
    flush: async () => {
      if (pendingSave.current && !await pendingSave.current) return false;
      return save();
    },
    drain: async () => { await pendingSave.current; },
  });
  const streamingPreview = stream && (stream.status !== "complete" || !draft);
  const localReadOnly = sourceReadOnly || Boolean(streamingPreview) || !access.ownsFile || erased;
  useEffect(() => {
    if (stream?.status === "complete") void query.refetch();
  }, [stream?.id, stream?.status]);
  useEffect(() => {
    if (query.data) update((current) => loadMarkdownDraft(current, query.data.content, query.data.updatedAt ?? null));
  }, [query.data, update]);
  const dirty = Boolean(draft && draft.content !== draft.baseline);
  useEffect(() => { if (dirty) usePanelTabStore.getState().keepTab(sessionId, target.id); }, [dirty, sessionId, target.id]);
  const onChange = useCallback((content: string) => {
    if (!localReadOnly) {
      setSaveError(null);
      update((current) => current ? { ...current, content } : current);
    }
  }, [update, localReadOnly]);

  useEffect(() => registerUnsavedDocument(artifactDocumentKey(workspaceId, sessionId, target.id), target.name,
    () => { const current = typed(); return Boolean(current && current.content !== current.baseline); }),
  [sessionId, workspaceId, target.id, target.name, typed]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      const current = typed();
      if (!current || current.content === current.baseline) return;
      event.preventDefault(); event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [typed]);

  const doSave = useCallback(async () => {
    if (localReadOnly || savingRef.current || !draftRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    try {
      // Let the rich-text editor finish its current transaction before saving.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const snapshot = typed();
      if (!snapshot || snapshot.content === snapshot.baseline) return true;
      access.assertWrite();
      const write = (withBase: boolean) => client.writeWorkspaceFile(workspaceId, { path: target.value, content: snapshot.content, baseUpdatedAt: snapshot.updatedAt, ...(withBase ? { baseContent: snapshot.baseline } : {}) });
      // The text is sent once. Only when the file changed since it was loaded (a colleague's edit synced in) is
      // the loaded text sent along, so the change is merged rather than refused.
      const result = await write(false).catch((error: unknown) => {
        if (error instanceof LegalworkServerError && error.status === 409 && error.code === "conflict" && !overlapOf(error.details)) return write(true);
        throw error;
      });
      const written = result.content ?? snapshot.content;
      update((current) => {
        if (!current) return current;
        if (current.content === snapshot.content) return { content: written, baseline: written, updatedAt: result.updatedAt ?? null };
        // Typed on while saving: that stays, and behind the file, so the next save merges again.
        return result.merged ? { ...current, baseline: snapshot.content } : savedMarkdownDraft(current, snapshot.content, result.updatedAt ?? null);
      });
      queryClient.setQueryData(["markdown-editor", workspaceId, target.value, client.baseUrl], { ...result, content: written });
      void queryClient.invalidateQueries({ queryKey: ["artifact-panel", workspaceId, target.id] });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", workspaceId] });
      if (result.merged) toast.info(t("markdown.merged_changes"));
      // An erased note had its name: it is under its new name now, and its tab follows.
      followRenamedNote(target.value, result.path);
      access.saved();
      automaticSave.saved();
      setSaveError(null);
      setClash(null);
      return true;
    } catch (error) {
      const overlap = error instanceof LegalworkServerError && error.status === 409 ? overlapOf(error.details) : null;
      if (overlap) {
        setClash(overlap);
        return false;
      }
      if (noteErased(error)) {
        setErased(true);
        update((current) => current ? { ...current, baseline: current.content } : current);
        setSaveError(t("markdown.note_erased"));
        toast.error(t("markdown.note_erased"));
        return false;
      }
      const message = error instanceof Error ? error.message : t("markdown.save_failed");
      setSaveError(message);
      toast.error(t("markdown.save_failed_toast"), { description: `${t("markdown.edits_still_here")} ${message}` });
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [client, workspaceId, target.value, target.id, queryClient, update, localReadOnly]);

  const save = useCallback((): Promise<boolean> => {
    if (pendingSave.current) return pendingSave.current;
    const operation = doSave().finally(() => { pendingSave.current = null; });
    pendingSave.current = operation;
    return operation;
  }, [doSave]);

  const automaticSave = useTextAutosave({
    enabled: autosave,
    suspended: !access.editable || localReadOnly,
    content: draft?.content ?? "",
    isDirty: () => { const current = typed(); return Boolean(current && current.content !== current.baseline); },
    save,
  });

  /** Changed in the same place elsewhere: keep both (mine as a copy beside it), take theirs, or keep mine over it. */
  const resolveClash = async (choice: "both" | "theirs" | "mine") => {
    const theirs = clash;
    const mine = typed();
    if (!theirs || !mine) return;
    setClash(null);
    if (choice === "mine") {
      // Written over what is there now, which it no longer conflicts with.
      update((current) => current ? { ...current, baseline: theirs.content, updatedAt: theirs.updatedAt } : current);
      await save();
      return;
    }
    if (choice === "both") {
      const copy = copyPathOf(target.value, t("markdown.my_version"), new Date());
      try {
        await client.writeWorkspaceFile(workspaceId, { path: copy, content: mine.content });
      } catch (error) {
        setClash(theirs);
        toast.error(t("markdown.save_failed_toast"), { description: error instanceof Error ? error.message : undefined });
        return;
      }
      toast.success(t("markdown.saved_as_copy", { name: projectFileDisplayName(copy, copy.split("/").at(-1) ?? copy) }));
      void queryClient.invalidateQueries({ queryKey: ["project-notes", workspaceId] });
    }
    update(() => ({ content: theirs.content, baseline: theirs.content, updatedAt: theirs.updatedAt }));
    queryClient.setQueryData(["markdown-editor", workspaceId, target.value, client.baseUrl], { content: theirs.content, updatedAt: theirs.updatedAt });
  };

  useEffect(() => registerDocumentShutdown(artifactDocumentKey(workspaceId, sessionId, target.id), {
    save,
    discard: () => {
      update(current => current ? { ...current, content: current.baseline } : current);
      setClash(null); setSaveError(null);
    },
    isBusy: () => savingRef.current,
    open: navigate => openUnsavedArtifact(sessionId, workspaceId, runtimeEntry?.props.tab ?? { id: target.id, type: "artifact", label: target.name, value: target.value, preview: target.preview }, navigate),
    isVisible: () => documentIsInFront(panel.current),
  }), [workspaceId, sessionId, target.id, target.name, target.value, target.preview, save, update, runtimeEntry]);

  const imageUpload = useCallback(async (file: File) => {
    if (localReadOnly) throw new Error(t("storage.read_only"));
    const directory = target.value.split("/").slice(0, -1).join("/");
    const relative = `_assets/${crypto.randomUUID()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const result = await client.writeWorkspaceBinaryFile(workspaceId, { path: directory ? `${directory}/${relative}` : relative, data: await file.arrayBuffer() });
    if (!result.ok) throw new Error(t("markdown.image_upload_failed"));
    return relative;
  }, [client, workspaceId, target.value, localReadOnly]);
  const imagePreview = useCallback(async (source: string) => {
    if (/^(https?:|data:|blob:)/i.test(source)) return source;
    const cached = imageUrls.current.get(source);
    if (cached) return cached;
    const directory = target.value.split("/").slice(0, -1).join("/");
    const result = await client.downloadWorkspaceFile(workspaceId, directory ? `${directory}/${source}` : source);
    const url = URL.createObjectURL(new Blob([result.data], { type: result.contentType ?? "application/octet-stream" }));
    imageUrls.current.set(source, url);
    return url;
  }, [client, workspaceId, target.value]);
  useEffect(() => () => { for (const url of imageUrls.current.values()) URL.revokeObjectURL(url); }, []);

  const surface = useMemo<LegalworkControlSurface>(() => ({
    id: target.id, kind: "document", format: "md",
    sessionId, workspaceId, name: target.name, path: target.value, editable: Boolean(draft) && !localReadOnly && access.editable, agentEditsTracked: false,
  }), [target.id, target.name, target.value, sessionId, workspaceId, Boolean(draft), localReadOnly, access.editable]);
  useControlSurface(surface);
  const action = useMemo<LegalworkControlAction>(() => ({
    id: "markdown.agent_tool", label: `Edit ${target.name}`, sideEffect: "mutation", requiresArgs: true,
    args: [{ name: "sessionId", type: "string", required: true }, { name: "path", type: "string", required: true }, { name: "toolName", type: "string", required: true }, { name: "args", type: "object" }],
    execute: async (args) => {
      if (!args || typeof args !== "object" || !controlSessionIds.includes(Reflect.get(args, "sessionId")) || Reflect.get(args, "path") !== target.value) return { ok: false, error: t("markdown.select_file_first") };
      const current = typed();
      if (!current) return { ok: false, error: t("markdown.still_loading") };
      const tool = Reflect.get(args, "toolName");
      if (tool === "read") return { ok: true, data: { markdown: current.content, unsavedChanges: current.content !== current.baseline } };
      if (localReadOnly || !access.editable) return { ok: false, error: t("storage.read_only") };
      if (tool === "prepare_file_edit") {
        if (pendingSave.current && !await pendingSave.current) return { ok: false, saved: false };
        const current = typed();
        const saved = current !== null && (current.content === current.baseline || await save());
        return { ok: saved, saved };
      }
      if (savingRef.current) return { ok: false, error: t("markdown.save_in_progress") };
      if (tool === "save") { const saved = await save(); return { ok: saved, saved }; }
      const values: unknown = Reflect.get(args, "args");
      if (tool !== "replace_text" || !values || typeof values !== "object") return { ok: false, error: t("markdown.unknown_tool") };
      const search: unknown = Reflect.get(values, "search");
      const replacement: unknown = Reflect.get(values, "replacement");
      if (typeof search !== "string" || typeof replacement !== "string") return { ok: false, error: t("markdown.search_replace_required") };
      try {
        onChange(replaceMarkdownText(current.content, search, replacement));
        const saved = await save();
        return { ok: saved, saved, ...(saved ? {} : { error: t("markdown.edit_remains") }) };
      } catch (error) { return { ok: false, error: error instanceof Error ? error.message : t("markdown.edit_failed") }; }
    },
  }), [target.name, target.value, controlSessionIds, sessionId, save, onChange, localReadOnly, access.editable]);
  useDocumentAgentControl(surface, action, () => Boolean(draftRef.current) && access.status !== "checking", () => { const current = typed(); return Boolean(current && current.content !== current.baseline); });

  const download = () => {
    const content = streamingPreview ? stream.content : typed()?.content;
    if (content === undefined) return;
    const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = target.name; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const absolutePath = resolveLocalFilePath(workspaceRoot, target.value);
  const runFileAction = async (action: () => Promise<unknown>) => {
    try { await action(); } catch (error) { toast.error(error instanceof Error ? error.message : t("markdown.open_file_failed")); }
  };
  return <div ref={panel} className="h-full min-h-0" onKeyDownCapture={(event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); event.stopPropagation(); if (access.editable) void save(); }
  }}>
    <ArtifactFrame expandable title={projectFileDisplayName(target.value, target.name)} icon={<ArtifactIcon type="markdown" className="size-5" />}
      meta={<span role="status">{writing ? t("markdown.agent_writing") : streamingPreview ? t("markdown.generation_stopped") : saving ? t("common.saving") : automaticSave.error ? t("artifact.autosave_paused") : dirty ? t("common.unsaved_changes") : t("common.saved")}</span>}
      actions={<>
        {canAutosave && !streamingPreview && access.editable && <label className="me-3 flex shrink-0 items-center gap-1.5 text-xs" title={t("artifact.autosave_description")}>
          <Switch size="sm" checked={autosave} onCheckedChange={enabled => useDocumentPreferences.getState().setAutosave(autosaveKey, enabled)} />
          {t("artifact.autosave")}
        </label>}
        {saveActions ? access.editable && !streamingPreview && saveActions(save, saving || !draft) : <Button size="sm" disabled={localReadOnly || !draft || !dirty || saving} onClick={() => void save()}>{t("common.save")}</Button>}
        <Button variant="ghost" size="icon-sm" aria-label={t("artifact.download")} title={t("artifact.download_markdown")} onClick={download} disabled={!draft && !stream}><Download /></Button>
        {!isRemoteWorkspace && <>
          <Button variant="ghost" size="icon-sm" aria-label={t("artifact.show_in_folder")} title={t("artifact.show_in_folder")} onClick={() => void runFileAction(() => revealDesktopItemInDir(absolutePath))}><FolderOpen /></Button>
          <Button variant="ghost" size="icon-sm" aria-label={t("markdown.open_externally")} title={t("markdown.open_externally")} onClick={() => void runFileAction(async () => {
            if (localReadOnly || await save()) {
              if (typed()?.content !== draftRef.current?.baseline) return;
              await (openExternal ?? (() => openDesktopPath(absolutePath)))();
            }
          })}><ExternalLink /></Button>
        </>}
        <Button variant="ghost" size="icon-sm" aria-label={t("artifact.close")} title={t("artifact.close")} onClick={onClose} disabled={saving}><X /></Button>
      </>}
    >
      {!streamingPreview && <DocumentAccessBanner access={access} />}
      {streamingPreview && <div role="status" className="border-b border-border bg-muted px-4 py-2 text-xs">{writing ? t("markdown.stream_read_only") : stream.status === "complete" && !query.isError ? t("common.saving") : t("markdown.stream_failed")}</div>}
      {clash ? <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-border bg-muted px-4 py-2 text-xs">
          <span className="min-w-0 flex-1">{t("markdown.conflict_body")}</span>
          <Button size="sm" variant="outline" disabled={saving} onClick={() => void resolveClash("both")}>{t("markdown.keep_both")}</Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void resolveClash("theirs")}>{t("markdown.use_theirs")}</Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void resolveClash("mine")}>{t("markdown.keep_mine")}</Button>
        </div> : saveError && <div role="alert" className="border-b border-border bg-muted px-4 py-2 text-xs">
          {t("markdown.edits_still_here_download", { error: saveError })}
        </div>}
      <div className="min-h-0 flex-1 overflow-hidden" inert={access.status === "offering" || access.status === "releasing"}>
        {streamingPreview ? <div className="lw-document-scroll h-full overflow-auto" aria-label={t("markdown.agent_writing")}><MarkdownPreview content={stream.content} /></div> : draft ? <ArtifactMarkdownEditor value={draft.content} baseline={draft.baseline} readOnly={localReadOnly} onChange={onChange} flushRef={flushEditor} imageUpload={imageUpload} imagePreview={imagePreview} onOpenLink={openEditorLink} openLinkOnClick={isMarkdownFileLink} />
          : query.isError ? <PreviewError message={query.error instanceof Error ? query.error.message : t("markdown.open_failed")} /> : <PreviewLoading />}
      </div>
    </ArtifactFrame>
  </div>;
}
