import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, Link2, MoreHorizontal, Pin } from "lucide-react";
import type { ProjectFileSource } from "@legalwork/types/project-files";
import { ProjectFileTransfer } from "../../workspace/project-file-transfer";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { filePinKey, toggleFilePin, useFilePins, type FilePin } from "./file-pins";

type Action = { label: string; icon?: ReactNode; onClick: () => void; disabled?: boolean; destructive?: boolean } | "separator";

/** One action list serves both right-click and the visible, keyboard-accessible menu. */
export function FileEntryActions({ children, name, actions, pin, source, className, toolbar = false, contextOnly = false, eager = false }: {
  children?: ReactNode; name: string; actions: Action[]; pin?: FilePin; source?: ProjectFileSource; className?: string; toolbar?: boolean; contextOnly?: boolean; eager?: boolean;
}) {
  const [transfer, setTransfer] = useState<"copy" | "link" | null>(null);
  // Long lists defer mounting until hover or focus. Short lists can keep the trigger ready for the first tap.
  // A stand-in that took focus hands it to the real control.
  const element = useRef<HTMLDivElement>(null);
  const [menuMounted, setMenuMounted] = useState(eager);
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
    <ContextMenuTrigger render={<div ref={element} className={cn("group/file-entry flex min-w-0 items-center rounded-lg hover:bg-muted/40", className)} />} onContextMenu={event => event.stopPropagation()}
      onPointerEnter={() => setMenuMounted(true)} onFocus={() => setMenuMounted(true)}>
      <div className="min-w-0 flex-1">{children}</div>
      {pinned && <Pin className="size-3 shrink-0 fill-current text-muted-foreground" aria-label={t("project_browser.pinned")} />}
      {rowMenu}
    </ContextMenuTrigger>
    <ContextMenuContent>{content(true)}</ContextMenuContent>
  </ContextMenu>{transfer && source && <ProjectFileTransfer sources={[source]} initialMode={transfer} folder="" onClose={() => setTransfer(null)} />}</>;
}
