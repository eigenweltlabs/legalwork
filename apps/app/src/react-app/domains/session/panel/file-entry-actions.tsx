import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Copy, Link2, MoreHorizontal, Pin } from "lucide-react";
import type { ProjectFileSource } from "@legalwork/types/project-files";
import { projectFileSourceKey, writeProjectFilesDrag } from "@/app/lib/project-file-drag";
import { Checkbox } from "@/components/ui/checkbox";
import { useFileSelectionItem } from "../../workspace/file-selection";
import type { WorkspaceFile } from "../../workspace/workspace-file-operation";
import { writeWorkspaceFileMove } from "@/app/lib/workspace-file-move";
import { ProjectFileTransfer } from "../../workspace/project-file-transfer";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { filePinKey, toggleFilePin, useFilePins, type FilePin } from "./file-pins";

type Action = { label: string; icon?: ReactNode; onClick: () => void; disabled?: boolean; destructive?: boolean } | "separator";

/** One action list serves both right-click and the visible, keyboard-accessible menu. */
export function FileEntryActions({ children, name, actions, pin, source, file, onOpen, className, toolbar = false, contextOnly = false }: {
  children?: ReactNode; name: string; actions: Action[]; pin?: FilePin; source?: ProjectFileSource; file?: WorkspaceFile; onOpen?: () => void; className?: string; toolbar?: boolean; contextOnly?: boolean;
}) {
  const key = pin ? filePinKey(pin) : source ? projectFileSourceKey(source) : undefined;
  const { selection, element, selected } = useFileSelectionItem(key && onOpen ? { key, name, pin, source, file, open: onOpen } : null);
  const [transfer, setTransfer] = useState<"copy" | "link" | null>(null);
  // An explicit label element: without one the checkbox looks for a <label> after every render (`element.labels`), per row.
  const labelId = useId();
  // A list row's checkbox and menu are mounted when the row is first pointed at or focused (or while files are
  // selected), not for every row scrolled past. A stand-in that took focus hands it to the real control.
  const [menuMounted, setMenuMounted] = useState(false);
  const focusTarget = useRef<string | null>(null);
  useEffect(() => {
    if (!menuMounted || !focusTarget.current) return;
    element.current?.querySelector<HTMLElement>(focusTarget.current)?.focus();
    focusTarget.current = null;
  }, [menuMounted, element]);
  const pins = useFilePins();
  const pinned = Boolean(pin && pins.some(item => filePinKey(item) === filePinKey(pin)));
  const fileActions: Action[] = [...(source ? [
    { label: t("project_files.copy_to_project"), icon: <Copy />, onClick: () => setTransfer("copy") },
    { label: t("project_files.link_to_project"), icon: <Link2 />, onClick: () => setTransfer("link") },
  ] : []), ...actions];
  const entries: Action[] = pin ? [
    { label: t(pinned ? "project_browser.unpin_file" : "project_browser.pin_file"), icon: <Pin />, onClick: () => toggleFilePin(pin) },
    "separator", ...fileActions,
  ] : fileActions;
  const content = (context: boolean) => {
    const Item = context ? ContextMenuItem : DropdownMenuItem;
    const Separator = context ? ContextMenuSeparator : DropdownMenuSeparator;
    return entries.map((entry, index) => entry === "separator" ? <Separator key={index} /> : <Item key={index} disabled={entry.disabled} variant={entry.destructive ? "destructive" : "default"} onClick={entry.onClick}>{entry.icon}{entry.label}</Item>);
  };
  const menuLabel = t("project_browser.file_actions", { name });
  const menu = <DropdownMenu><DropdownMenuTrigger render={<Button data-file-actions-trigger variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" aria-label={menuLabel}><MoreHorizontal className="size-4" /></Button>} /><DropdownMenuContent align="end">{content(false)}</DropdownMenuContent></DropdownMenu>;
  if (toolbar) return menu;
  const rowMenu = menuMounted ? menu : <Button variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" aria-label={menuLabel} aria-haspopup="menu" onFocus={() => { focusTarget.current = "[data-file-actions-trigger]"; }}><MoreHorizontal className="size-4" /></Button>;
  if (contextOnly) return <ContextMenu>
    <ContextMenuTrigger render={<div className={className} />}>{children}</ContextMenuTrigger>
    <ContextMenuContent>{content(true)}</ContextMenuContent>
  </ContextMenu>;
  return <><ContextMenu>
    <ContextMenuTrigger render={<div ref={element} className={cn("group/file-entry flex min-w-0 items-center rounded-lg hover:bg-muted/40", selected && "bg-primary/10 ring-1 ring-inset ring-primary/25", className)} />} onContextMenu={event => event.stopPropagation()}
      onPointerEnter={() => setMenuMounted(true)} onFocus={() => setMenuMounted(true)}
      onDragStart={event => {
        if (!selected || !selection || selection.items.length < 2) return;
        const sources = selection.items.flatMap(item => item.source ? [item.source] : []);
        if (sources.length !== selection.items.length) { event.preventDefault(); return; }
        writeProjectFilesDrag(event.dataTransfer, sources, selection.scope);
        const files = selection.items.flatMap(item => item.file ? [item.file] : []);
        const first = files[0];
        if (first && files.length === selection.items.length && files.every(file => file.workspaceId === first.workspaceId && file.client.baseUrl === first.client.baseUrl)) {
          writeWorkspaceFileMove(event.dataTransfer, { baseUrl: first.client.baseUrl, workspaceId: first.workspaceId, paths: files.map(file => file.path) });
        }
      }}>
      {selection && key && onOpen && <span id={labelId} hidden>{t("project_browser.select_item", { name })}</span>}
      {selection && key && onOpen && (menuMounted || selection.ids.length > 0
        ? <Checkbox className="ml-2 mr-1" aria-labelledby={labelId} checked={selected} onCheckedChange={(_checked, details) => selection.toggle(key, details.event instanceof MouseEvent && details.event.shiftKey, element.current)} />
        : <span role="checkbox" aria-checked="false" aria-labelledby={labelId} tabIndex={0} className="ml-2 mr-1 size-4 shrink-0 rounded-[5px] bg-input/90" onFocus={() => { focusTarget.current = '[data-slot="checkbox"]'; }} />)}
      <div className="min-w-0 flex-1" onClickCapture={event => {
        if (selection && key && onOpen && (event.metaKey || event.ctrlKey || event.shiftKey || selection.ids.length)) {
          event.preventDefault(); event.stopPropagation(); selection.toggle(key, event.shiftKey, element.current);
        }
      }} onDoubleClickCapture={event => { if (selection?.ids.length) { event.preventDefault(); event.stopPropagation(); } }}>{children}</div>
      {pinned && <Pin className="size-3 shrink-0 fill-current text-muted-foreground" aria-label={t("project_browser.pinned")} />}
      {rowMenu}
    </ContextMenuTrigger>
    <ContextMenuContent>{content(true)}</ContextMenuContent>
  </ContextMenu>{transfer && source && <ProjectFileTransfer sources={[source]} initialMode={transfer} folder="" onClose={() => setTransfer(null)} />}</>;
}
