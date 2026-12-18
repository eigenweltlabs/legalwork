import { useEffect, useRef, useState, type ComponentProps, type DragEvent } from "react";
import { ChevronDown, Folder, Plus } from "lucide-react";
import type { AssistantProfile } from "@legalwork/types/main-assistant";
import { AssistantAvatar } from "../sidebar/assistant-appearance";
import type { WorkspaceInfo } from "@/app/lib/desktop";
import type { ModelRef } from "@/app/types";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { ClassPicker, ModelPickerStartup } from "@/react-app/kernel/use-class-picker";
import { WelcomeSurface } from "@/components/chat/session-welcome";
import { MessageContent } from "@/components/ui/message";
import { PendingStatus } from "@/components/chat/pending-status";
import { ReactSessionComposer } from "../surface/composer/composer";
import { buildComposerDraft } from "../surface/composer/composer-draft";
import { encodeComposerMentionValue, type ComposerMentionKind } from "../surface/composer/mention-encoding";
import type { ComposerPastePart } from "../surface/composer-state-store";
import { useHomeComposerFocus } from "./home-focus";
import { activeHomeAttachments, hasHomeFileDrop, homeAttachmentToken, homeClipboardAttachment, readHomeFileReference, replaceHomeAttachmentTokens, stageHomeAttachment, type HomeDraftAttachment, type HomeFileReference } from "./home-attachments";
import { useProjectFiles } from "../../workspace/project-file-context";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import "./app-home.css";
import { useEngineStarting } from "@/react-app/shell/engine-readiness";

type HomeTarget = {
  inProject?: false;
  workspaces: WorkspaceInfo[];
  projectId: string | null;
  assistantProfile?: AssistantProfile;
  onProjectChange: (id: string | null) => void;
  onCreateProject: () => void;
} | {
  inProject: true;
  projectId: string;
};

/** What the draft's mentions (skills, connectors, files) and pasted text chips stand for. */
export type HomeDraftParts = { mentions: Record<string, ComposerMentionKind>; pasteParts: ComposerPastePart[] };
/** What the composer's / and plug menus and @ mentions offer: the project's. Without them they list nothing. */
export type HomeComposerTools = Partial<Pick<ComponentProps<typeof ReactSessionComposer>, "listCommands" | "searchFiles" | "integrationClient" |
  "integrationWorkspaceId" | "listSkills" | "listMcp" | "listImportedPlugins" | "onOpenSettingsSection">>;

export type AppHomeProps = HomeTarget & {
  onSend: (text: string, attachments: HomeDraftAttachment[], parts: HomeDraftParts) => Promise<void>;
  tools?: HomeComposerTools;
  disabled: boolean;
  providerConnectedCount: number;
  onConnect: () => void;
  classPicker?: ClassPicker | null;
  modelStartup?: ModelPickerStartup;
  selectedModel: ModelRef | null;
  modelLocked: boolean;
  onModelChange: (model: ModelRef) => void;
  modelVariant: string | null;
  modelVariantLabel: string;
  modelBehaviorOptions: { value: string | null; label: string }[];
  onModelVariantChange: (variant: string | null) => void;
};

const nothing = async () => [];
const none: never[] = [];
const noop = () => {};

/** Home's chat box: the New Chat composer. Sending starts the chat; files wait until then. */
export function AppHome(props: AppHomeProps) {
  const projectFiles = useProjectFiles();
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<HomeDraftAttachment[]>([]);
  const [mentions, setMentions] = useState<HomeDraftParts["mentions"]>({});
  const [pasteParts, setPasteParts] = useState<ComposerPastePart[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);
  const copiedFiles = useRef(new Map<string, File>());
  const project = !props.inProject && props.workspaces.find((workspace) => workspace.id === props.projectId);
  const assistantName = (!props.inProject && props.assistantProfile?.name) || t("assistant.title");
  const busy = props.disabled || sending;
  // While the AI engine starts, typing works and the send button waits.
  const engineStarting = useEngineStarting();
  const sendBlocked = props.disabled || engineStarting || Boolean(props.modelStartup);
  const focusPrompt = () => root.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
  useEffect(() => {
    if (!props.inProject && !props.disabled && !sending) focusPrompt();
  }, [props.inProject, props.disabled, sending]);
  // New chat (sidebar, Cmd/Ctrl+N) opens a Home and asks its composer for the cursor.
  useHomeComposerFocus(props.inProject ? props.projectId : "", root);

  const addAttachments = (incoming: (File | HomeFileReference)[]) => {
    if (busy || sendingRef.current) return;
    const staged = incoming.map(stageHomeAttachment);
    setAttachments((current) => [...current, ...staged.filter((item) => !current.some((existing) => existing.value === item.value))]);
    setText((current) => `${current}${current && !/\s$/.test(current) ? " " : ""}${staged.map(homeAttachmentToken).join(" ")} `);
    requestAnimationFrame(focusPrompt);
  };
  const sendText = async (message: string) => {
    if (sendBlocked || !message.trim() || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      // Keep the submitted view until navigation has a populated conversation.
      const active = await Promise.all(activeHomeAttachments(message, attachments).map(async attachment => {
        if (!attachment.clipboardSource) return attachment;
        if (!projectFiles) throw new Error(t("project_files.source_unavailable"));
        let file = copiedFiles.current.get(attachment.value);
        if (!file) {
          const saved = await projectFiles.readSaved(attachment.clipboardSource);
          file = new File([saved.data], saved.filename, { type: saved.contentType ?? "application/octet-stream" });
          copiedFiles.current.set(attachment.value, file);
        }
        return { ...attachment, source: file };
      }));
      await props.onSend(message, active, { mentions, pasteParts });
      // A project Home tab can stay mounted after the new chat opens.
      if (props.inProject) {
        setText("");
        setAttachments([]);
        setMentions({});
        setPasteParts([]);
        copiedFiles.current.clear();
        sendingRef.current = false;
        setSending(false);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : t("home.send_failed"));
      sendingRef.current = false;
      setSending(false);
    }
  };
  // Files dropped anywhere on the box wait in the draft, and none reaches the project's own drop zone behind it.
  const dropFiles = (event: DragEvent) => {
    if (event.defaultPrevented) { event.stopPropagation(); return; }
    if (!hasHomeFileDrop(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "dragover") { event.dataTransfer.dropEffect = busy ? "none" : "copy"; return; }
    const reference = readHomeFileReference(event.dataTransfer);
    addAttachments(reference ? [reference] : Array.from(event.dataTransfer.files));
  };

  const composer = (embedded: boolean) => <div data-chat-dropzone="" onDragOver={dropFiles} onDrop={dropFiles}><ReactSessionComposer
    embedded={embedded}
    draft={sending && !props.inProject ? "" : text}
    mentions={{ ...mentions, ...Object.fromEntries(attachments.map(({ value, kind }) => [value, kind])) }}
    onDraftChange={setText}
    onSend={() => sendText(text)}
    onSendDictation={sendText}
    onStop={noop}
    busy={false}
    queuedCount={0}
    disabled={sendBlocked || sending}
    inputDisabled={busy}
    engineStarting={engineStarting}
    modelPickerOpen={modelOpen}
    onModelPickerOpenChange={setModelOpen}
    classPicker={props.classPicker}
    modelStartup={props.modelStartup}
    selectedModel={props.selectedModel}
    modelLocked={props.modelLocked}
    onModelChange={props.onModelChange}
    modelVariant={props.modelVariant}
    modelVariantLabel={props.modelVariantLabel}
    modelBehaviorOptions={props.modelBehaviorOptions}
    onModelVariantChange={props.onModelVariantChange}
    attachments={none}
    onAttachFiles={addAttachments}
    onRemoveAttachment={noop}
    attachmentsEnabled={!busy}
    attachmentsDisabledReason={null}
    listCommands={props.tools?.listCommands ?? nothing}
    searchFiles={props.tools?.searchFiles ?? nothing}
    recentFiles={none}
    integrationClient={props.tools?.integrationClient}
    integrationWorkspaceId={props.tools?.integrationWorkspaceId}
    listSkills={props.tools?.listSkills}
    listMcp={props.tools?.listMcp}
    listImportedPlugins={props.tools?.listImportedPlugins}
    onOpenSettingsSection={props.tools?.onOpenSettingsSection}
    onInsertMention={(kind, value) => {
      setText(current => current.replace(/@([^\s@]*)$/, `@${encodeComposerMentionValue(value)} `));
      setMentions(current => ({ ...current, [value]: kind }));
    }}
    onRegisterMention={(kind, value) => setMentions(current => ({ ...current, [value]: kind }))}
    onPasteMentions={values => setAttachments(current => [...current, ...values.flatMap(value => {
      const attachment = homeClipboardAttachment(value);
      return attachment ? [attachment] : [];
    })])}
    onPasteText={pasted => {
      const id = `paste-${Math.random().toString(36).slice(2)}`;
      const lines = pasted.split(/\r?\n/).length;
      const part = { id, label: `${id.slice(-4)} · ${lines} lines`, text: pasted, lines };
      setPasteParts(current => [...current, part]);
      return part;
    }}
    pastedText={pasteParts}
    onExpandPastedText={id => {
      const part = pasteParts.find(item => item.id === id);
      if (!part) return;
      setText(current => current.replace(`[pasted text ${part.label}]`, () => part.text));
      setPasteParts(current => current.filter(item => item.id !== id));
    }}
    onUnsupportedFileLinks={links => setText(current => `${current}${current && !current.endsWith("\n") ? "\n" : ""}${links.join("\n")}`)}
    onDropWorkspaceFile={file => addAttachments([{ kind: "workspace", file }])}
    onDropStorageFile={file => addAttachments([{ kind: "storage", file }])}
    onDropLegalMemoryFile={file => addAttachments([{ kind: "memory", file }])}
    onDropLegalMemoryFolder={noop}
    isRemoteWorkspace={false}
    isSandboxWorkspace={false}
    draftScopeKey={props.projectId ?? "home"}
    topAccessory={!props.selectedModel && !props.classPicker && !props.modelStartup && props.providerConnectedCount === 0 ? (
      <div className="flex flex-wrap items-center gap-2.5 border-b border-dls-border px-4 py-3">
        <p className="min-w-0 flex-1 text-xs font-medium text-dls-text">{t("chat.no_model_title")}</p>
        <Button type="button" size="sm" disabled={busy} onClick={props.onConnect}>{t("task_suggestions.connect_provider")}</Button>
      </div>
    ) : undefined}
  /></div>;

  if (sending && !props.inProject) {
    const displayText = buildComposerDraft(replaceHomeAttachmentTokens(text, attachments, ({ source }) => source instanceof File ? source.name : source.file.name), [], mentions, pasteParts).resolvedText;
    return (
      <div ref={root} className="lw-home-sending lw-session-typography" data-testid="home-sending" aria-busy="true">
        <div className="lw-home-pending-transcript px-4 py-4 md:px-8">
          <div className="lw-session-column">
            <div className="flex w-full flex-col items-end gap-2" data-message-role="user">
              <MessageContent className={cn("text-foreground max-w-[85%] rounded-3xl px-5 py-2.5 whitespace-pre-wrap sm:max-w-[75%]", props.projectId ? "bg-foreground/[0.06]" : "bg-blue-3")}>{displayText?.trim()}</MessageContent>
            </div>
            <div className="mt-6"><PendingStatus label={t("home.sending_message")} /></div>
          </div>
        </div>
        <div className="lw-home-pending-composer">{composer(false)}</div>
      </div>
    );
  }

  const form = <form aria-label={t("home.start_chat")} aria-busy={sending} onSubmit={(event) => { event.preventDefault(); void sendText(text); }}>
    {composer(true)}
    {!props.inProject && <div className="lw-home-project-bar">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button type="button" variant="ghost" disabled={busy} className="lw-home-project-picker" />}>
          {project ? <Folder size={18} /> : <AssistantAvatar icon={props.assistantProfile?.icon} />}<span>{project ? project.displayName || project.name : assistantName}</span><ChevronDown size={14} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 min-w-64 overflow-y-auto">
          <DropdownMenuItem onClick={() => props.onProjectChange(null)}><AssistantAvatar icon={props.assistantProfile?.icon} />{assistantName}</DropdownMenuItem>
          <DropdownMenuItem onClick={props.onCreateProject}><Plus size={16} />{t("home.new_project")}</DropdownMenuItem>
          {props.workspaces.length ? <DropdownMenuSeparator /> : null}
          {props.workspaces.map((workspace) => <DropdownMenuItem key={workspace.id} onClick={() => props.onProjectChange(workspace.id)}><Folder size={16} /><span className="truncate">{workspace.displayName || workspace.name}</span></DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="lw-home-project-hint">{project ? t("home.existing_project_hint") : t("home.assistant_hint", { name: assistantName })}</span>
    </div>}
    {error ? <p role="alert" className="lw-home-error">{error}</p> : null}
    {sending && <p role="status" className="mt-2 text-center text-xs text-muted-foreground">{t("home.sending_message")}</p>}
  </form>;
  if (props.inProject) return <div ref={root} className="lw-project-composer">{form}</div>;
  return (
    <div ref={root} className="lw-app-home" data-testid="app-home">
      <div className="lw-app-home-content">
        <WelcomeSurface replayKey="app-home">{form}</WelcomeSurface>
      </div>
    </div>
  );
}
