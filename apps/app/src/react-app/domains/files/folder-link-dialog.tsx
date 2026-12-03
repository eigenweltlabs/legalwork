import { useState, type ReactNode } from "react";
import { Building2, Check, Loader2, Search, UserRound } from "lucide-react";
import type { FolderLink, StorageRoot } from "@legalwork/types/file-storage";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { matterPickerOptions } from "../workspace/matter-picker-options";
import { useProjectBackOffice } from "../workspace/project-record-field";

/**
 * Names a folder's Back Office client or matter. Projects made in the folder
 * get that record. In LegalWork storage the Back Office decides who gets them:
 * they are shared as the record is, which the dialog says before saving.
 */
export function FolderLinkDialog(props: {
  client: LegalworkServerClient; workspaceId: string; root: StorageRoot; path: string; name: string;
  current?: FolderLink; onClose: () => void; onSaved: () => void;
}) {
  const directory = useProjectBackOffice(props.client);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(props.current?.recordId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const records = directory.data?.records ?? [];
  const words = query.trim().toLocaleLowerCase();
  const clients = records.filter((record) => record.objectId === "clients" && !record.archivedAt && String(record.values.name ?? "").toLocaleLowerCase().includes(words))
    .sort((left, right) => String(left.values.name).localeCompare(String(right.values.name))).slice(0, 50);
  const matters = matterPickerOptions(records, query, []).slice(0, 50);
  const record = records.find((item) => item.id === selected);
  const save = async (next: BackOfficeRecord | null) => {
    const directoryId = directory.data?.directoryId;
    if (next && !directoryId) return;
    setBusy(true); setError("");
    try {
      const link: FolderLink | null = next && directoryId ? { directoryId, objectId: next.objectId === "clients" ? "clients" : "matters", recordId: next.id } : null;
      const { shared } = await props.client.setStorageFolderLink(props.workspaceId, props.root.id, props.path, link);
      toast.success(next ? t("files.link_saved", { name: props.name }) : t("files.link_removed", { name: props.name }), shared ? { description: t("files.link_shared_projects", { count: shared }) } : undefined);
      props.onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) props.onClose(); }}>
    <DialogContent className="gap-5 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-xl font-semibold tracking-tight">{t("files.link_title", { name: props.name })}</DialogTitle>
        <DialogDescription>{t("files.link_description")}</DialogDescription>
      </DialogHeader>
      <InputGroup className="h-10 rounded-lg">
        <InputGroupAddon><Search /></InputGroupAddon>
        <InputGroupInput autoFocus aria-label={t("files.link_search")} placeholder={t("files.link_search")} value={query} onChange={(event) => setQuery(event.target.value)} />
      </InputGroup>
      <div role="listbox" aria-label={t("files.link_search")} className="max-h-72 min-h-40 overflow-y-auto rounded-xl border border-border p-1">
        {directory.isPending ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
          : !directory.data?.directoryId ? <p className="p-3 text-sm text-muted-foreground">{t("folders.place_no_back_office")}</p> : <>
            {clients.length > 0 && <p className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{t("files.clients")}</p>}
            {clients.map((item) => <Row key={item.id} icon={<UserRound className="size-4" />} name={String(item.values.name ?? "")} selected={selected === item.id} onSelect={() => setSelected(item.id)} />)}
            {matters.length > 0 && <p className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{t("files.matters")}</p>}
            {matters.map(({ record: item, clientNames, reference }) => <Row key={item.id} icon={<Building2 className="size-4" />} name={String(item.values.name ?? "")}
              detail={[reference, clientNames.join(", ")].filter(Boolean).join(" · ")} selected={selected === item.id} onSelect={() => setSelected(item.id)} />)}
            {!clients.length && !matters.length && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_no_matches")}</p>}
          </>}
      </div>
      {record && <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm text-muted-foreground">{linkNotice(props.root, record, directory.data?.scope ?? "local")}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        {props.current && <Button variant="ghost" className="mr-auto text-muted-foreground" disabled={busy} onClick={() => void save(null)}>{t("files.link_remove")}</Button>}
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
        <Button disabled={busy || !record || record.id === props.current?.recordId} onClick={() => void save(record ?? null)}>{busy && <Loader2 className="animate-spin" />}{t("files.link_save")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** What linking means for who gets the folder's projects. */
function linkNotice(root: StorageRoot, record: BackOfficeRecord, scope: string): string {
  if (root.kind === "disk") return t("files.link_notice_drive");
  if (scope === "local") return t("files.link_notice_local");
  return record.access === "org" ? t("files.link_notice_firm") : t("files.link_notice_people", { count: record.members.length });
}

function Row(props: { icon: ReactNode; name: string; detail?: string; selected: boolean; onSelect: () => void }) {
  return <button type="button" role="option" aria-selected={props.selected} onClick={props.onSelect}
    className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted/60", props.selected && "bg-muted")}>
    <span className="text-muted-foreground">{props.icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate">{props.name}</span>
      {props.detail && <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>}
    </span>
    {props.selected && <Check className="size-4 shrink-0" />}
  </button>;
}
