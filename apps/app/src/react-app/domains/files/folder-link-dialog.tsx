import { useState, type ReactNode } from "react";
import { Building2, Check, Loader2, Search, UserRound } from "lucide-react";
import type { FolderLink, StorageRoot } from "@legalwork/types/file-storage";
import { Visibility } from "../back-office/record-folders";
import { folderFieldLabel } from "../back-office/labels";
import {folderFields,isInternalBackOfficeObject,type FolderField,type BackOfficeRecord } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { matterPickerOptions } from "../workspace/matter-picker-options";
import { useProjectBackOffice } from "../workspace/project-record-field";
import { useDebounced, useRecordsById, useSearchedRecords } from "../back-office/record-pages";

/** Names the Back Office client, or the matter, a folder belongs to: one of them, so choosing one replaces the other. */
export function FolderLinkDialog(props: {
  client: LegalworkServerClient; workspaceId: string; root: StorageRoot; path: string; name: string;
  kind: FolderLink["objectId"] | "any"; current?: FolderLink; onClose: () => void; onSaved: () => void;
}) {
  const directory = useProjectBackOffice(props.client);
  const model = directory.data?.model;
  const modern = Boolean(model && model.templateVersion>=14);
  const types = model?.objects.filter(o=>!o.archived&&!isInternalBackOfficeObject(o.id,model)&&folderFields(o).length) ?? [];
  const [objectId,setObjectId] = useState<string>(props.kind==="any" ? "matters" : props.kind);
  const [fieldId,setFieldId] = useState("");
  const fields = types.find(o=>o.id===objectId);
  const options = fields ? folderFields(fields) : [];
  const field = options.find(f=>f.id===fieldId) ?? options[0];
  const [visibility,setVisibility] = useState<FolderField["visibility"]>();
  const [query, setQuery] = useState("");
  // The folder's link of this kind; one of the other kind is replaced by the one chosen here.
  const current = props.current?.objectId === props.kind ? props.current : undefined;
  const replaced = useRecordsById(directory.source, props.current?.objectId, props.current && !current ? [props.current.recordId] : []).data?.records[0];
  const clientsOnly = objectId !== "matters";
  const [selected, setSelected] = useState(current?.recordId ?? null), [picked, setPicked] = useState<BackOfficeRecord>();
  const pick = (item: BackOfficeRecord) => { setSelected(item.id); setPicked(item); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The first page of clients or matters, searched as you type (a matter's clients come with it, by title).
  const searched = useDebounced(query.trim());
  const found = useSearchedRecords(directory.source, { objectId, query: searched }, !clientsOnly);
  const clients = clientsOnly ? found.rows : [];
  const matters = clientsOnly ? [] : matterPickerOptions(found.rows, searched, [], found.linked);
  const record = picked;
  const save = async (next: BackOfficeRecord | null) => {
    const directoryId = directory.data?.directoryId;
    if (next && !directoryId) return;
    setBusy(true); setError("");
    try {
      if (next && directoryId && modern && field) {
        await props.client.folderFields(props.workspaceId,{action:"attach",directoryId,expectedUserId:directory.data!.permissions.userId,recordId:next.id,fieldId:field.id,
          selection:{storageId:props.root.id,path:props.path},visibility:visibility ?? field.visibility});
      } else {
        const link: FolderLink | null = next && directoryId && props.kind !== "any" ? { directoryId, objectId: props.kind, recordId: next.id } : null;
        if (next && !link) throw new Error(t("folders.place_no_back_office"));
        await props.client.setStorageFolderLink(props.workspaceId, props.root.id, props.path, link);
      }
      toast.success(next ? t("files.link_saved", { name: props.name }) : t("files.link_removed", { name: props.name }));
      props.onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) props.onClose(); }}>
    <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{modern ? t("filing.record")+" "+props.name : t(clientsOnly ? "files.link_client_title" : "files.link_matter_title", { name: props.name })}</DialogTitle>
        <DialogDescription>{modern ? t("filing.hint") : t(clientsOnly ? "files.link_client_description" : "files.link_matter_description")}
          {!modern && replaced ? ` ${t("files.link_replaces", { name: String(replaced.values.name ?? "") })}` : null}</DialogDescription>
      </DialogHeader>
      {modern && <div className="flex flex-wrap gap-2 text-sm">
        <select className="rounded border border-border bg-background p-1" aria-label={t("filing.record")} value={objectId}
          onChange={event=>{setObjectId(event.target.value); setFieldId(""); setVisibility(undefined); setPicked(undefined); setSelected(null); setQuery("");}}>
          {types.map(type=><option key={type.id} value={type.id}>{type.plural}</option>)}
        </select>
        {options.length>1 && <select className="bg-background" value={field?.id} aria-label={t("filing.field")} onChange={e=>{setFieldId(e.target.value);setVisibility(undefined);}}>
          {options.map(f=><option key={f.id} value={f.id}>{folderFieldLabel(f)}</option>)}</select>}
        {field && <Visibility value={props.root.kind==="disk"?"private":visibility ?? field.visibility} disabled={props.root.kind==="disk"} onChange={setVisibility}/>}
      </div>}
      <InputGroup className="h-10 rounded-lg">
        <InputGroupAddon><Search /></InputGroupAddon>
        <InputGroupInput autoFocus aria-label={t(modern ? "filing.search" : clientsOnly ? "files.link_client_search" : "files.link_matter_search")} placeholder={t(modern ? "filing.search" : clientsOnly ? "files.link_client_search" : "files.link_matter_search")} value={query} onChange={(event) => setQuery(event.target.value)} />
      </InputGroup>
      <div role="listbox" aria-label={t(modern ? "filing.search" : clientsOnly ? "files.link_client_search" : "files.link_matter_search")} className="max-h-72 min-h-40 overflow-y-auto rounded-xl border border-border p-1">
        {directory.isPending || found.pending ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
          : !directory.data?.directoryId ? <p className="p-3 text-sm text-muted-foreground">{t("folders.place_no_back_office")}</p> : <>
            {clients.map((item) => <Row key={item.id} icon={<UserRound className="size-4" />} name={String(item.values.name ?? "")} selected={selected === item.id} onSelect={() => pick(item)} />)}
            {matters.map(({ record: item, clientNames, reference }) => <Row key={item.id} icon={<Building2 className="size-4" />} name={String(item.values.name ?? "")}
              detail={[reference, clientNames.join(", ")].filter(Boolean).join(" · ")} selected={selected === item.id} onSelect={() => pick(item)} />)}
            {!clients.length && !matters.length && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_no_matches")}</p>}
          </>}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        {current && <Button variant="ghost" className="mr-auto text-muted-foreground" disabled={busy} onClick={() => void save(null)}>{t("files.link_remove")}</Button>}
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
        <Button disabled={busy || !record || (modern ? !field : record.id === current?.recordId)} onClick={() => void save(record ?? null)}>{busy && <Loader2 className="animate-spin" />}{t("files.link_save")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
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
