import { useState } from "react";
import { ArrowLeft, Check, ChevronRight, Plus, Search } from "lucide-react";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { t } from "@/i18n";
import type { BackOfficeState } from "../back-office/api";
import { displayBackOfficeObject } from "../back-office/labels";
import { RecordCreateForm } from "../back-office/record-create-form";
import { RecordCreationProvider } from "../back-office/record-creation-context";
import { creatableRecordObject } from "../back-office/record-creation-values";
import { BackOfficeTheme } from "../back-office/twenty-controls";
import { matterPickerOptions } from "./matter-picker-options";

/**
 * Where a new project's folder goes in firm storage, as the Files page shows it:
 * in a matter's folder (found under Matters, or under its client), or under Projects.
 */
export type FirmPlace = { kind: "projects" } | { kind: "matter"; matterId: string; clientId?: string };
type Level = { kind: "root" } | { kind: "matters" } | { kind: "clients" } | { kind: "client"; clientId: string };

export function matterClientIds(matter: BackOfficeRecord | undefined): string[] {
  const value = matter?.values.clients;
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" && value ? [value] : [];
}

const recordName = (state: BackOfficeState | undefined, id: string) => String(state?.records.find((record) => record.id === id)?.values.name ?? "");

/** The place as a Files page path: "Firm storage › Clients › Northstar › Commercial dispute". */
export function firmPlaceLabel(state: BackOfficeState | undefined, place: FirmPlace, projectName: string): string {
  const firm = t("files.firm_storage");
  if (place.kind === "projects") return [firm, t("files.projects"), projectName || t("folders.new_folder")].join(" › ");
  const matter = recordName(state, place.matterId);
  return (place.clientId ? [firm, t("files.clients"), recordName(state, place.clientId), matter] : [firm, t("files.matters"), matter]).join(" › ");
}

export function FirmPlacePicker(props: {
  client: LegalworkServerClient | null;
  state: BackOfficeState | undefined;
  projectName: string;
  value: FirmPlace;
  onClose: () => void;
  onChoose: (place: FirmPlace) => void;
}) {
  const { state } = props;
  const [level, setLevel] = useState<Level>(() => props.value.kind === "projects" ? { kind: "root" }
    : props.value.clientId ? { kind: "client", clientId: props.value.clientId } : { kind: "matters" });
  const [selected, setSelected] = useState<FirmPlace>(props.value);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState<"matters" | "clients" | null>(null);
  const ready = Boolean(state?.directoryId);
  const matterObject = creatableRecordObject(state, "matters");
  const clientObject = creatableRecordObject(state, "clients");
  const open = (next: Level) => { setLevel(next); setQuery(""); setCreating(null); };
  const words = query.trim().toLocaleLowerCase();
  const clients = (state?.records ?? []).filter((record) => record.objectId === "clients" && !record.archivedAt)
    .filter((record) => [record.values.name, record.values.clientNumber].join(" ").toLocaleLowerCase().includes(words))
    .sort((left, right) => String(left.values.name).localeCompare(String(right.values.name)));
  const matters = level.kind === "matters" || level.kind === "client"
    ? matterPickerOptions(state?.records ?? [], query, []).filter(({ record }) => level.kind !== "client" || matterClientIds(record).includes(level.clientId))
    : [];
  const clientId = level.kind === "client" ? level.clientId : undefined;
  const crumbs = [t("files.firm_storage"), ...(level.kind === "matters" ? [t("files.matters")] : level.kind === "clients" ? [t("files.clients")]
    : level.kind === "client" ? [t("files.clients"), recordName(state, level.clientId)] : [])];
  const back = () => open(level.kind === "client" ? { kind: "clients" } : { kind: "root" });
  const isSelected = (place: FirmPlace) => place.kind === selected.kind && (place.kind === "projects" || (selected.kind === "matter" && place.matterId === selected.matterId));
  const choose = (place: FirmPlace) => props.onChoose(place);
  const newObject = level.kind === "clients" ? clientObject : level.kind === "matters" || level.kind === "client" ? matterObject : undefined;

  return <Dialog open onOpenChange={(value) => { if (!value) props.onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-3rem)] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-xl sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("folders.place_title")}</DialogTitle>
        <DialogDescription>{t("folders.place_hint")}</DialogDescription>
      </DialogHeader>
      <div className="overflow-hidden rounded-xl border border-border">
        <div className="flex h-12 items-center gap-2 border-b border-border px-3 text-sm">
          {level.kind !== "root" && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.remote.back")} onClick={back}><ArrowLeft /></Button>}
          <span className="min-w-0 truncate px-1" title={crumbs.join(" › ")}>{crumbs.join(" › ")}</span>
          {newObject && !creating && <Button type="button" variant="ghost" size="sm" className="ml-auto shrink-0 text-muted-foreground" onClick={() => setCreating(level.kind === "clients" ? "clients" : "matters")}>
            <Plus />{t(level.kind === "clients" ? "files.new_client" : "files.new_matter")}
          </Button>}
        </div>
        {creating && newObject ? <div className="max-h-96 overflow-y-auto p-3">
          <RecordCreationProvider client={props.client} state={state}>
            <BackOfficeTheme>
              <RecordCreateForm object={displayBackOfficeObject(newObject)} name={creating === "matters" ? props.projectName : query.trim()}
                initialValues={creating === "matters" && clientId ? { clients: [clientId] } : undefined}
                persistenceNotice={t(creating === "matters" ? "projects.matters.saved_separately" : "projects.connections.saved_separately")}
                onCancel={() => setCreating(null)}
                onCreated={async (record) => {
                  setCreating(null);
                  // A new client opens, to pick or add its matter; a new matter is the place.
                  if (record.objectId === "clients") open({ kind: "client", clientId: record.id });
                  else setSelected({ kind: "matter", matterId: record.id, ...(clientId ? { clientId } : {}) });
                }} />
            </BackOfficeTheme>
          </RecordCreationProvider>
        </div> : <>
          {level.kind !== "root" && <div className="border-b border-border p-2">
            <InputGroup className="h-9 rounded-lg">
              <InputGroupAddon><Search /></InputGroupAddon>
              <InputGroupInput autoFocus aria-label={t("folders.place_search")} placeholder={t("folders.place_search")} value={query} onChange={(event) => setQuery(event.target.value)} />
            </InputGroup>
          </div>}
          <div role="listbox" aria-label={crumbs.join(" › ")} className="min-h-48 max-h-72 overflow-y-auto p-2">
            {level.kind === "root" && <>
              <PlaceRow name={t("files.clients")} detail={ready ? undefined : t("folders.place_no_back_office")} disabled={!ready} onOpen={() => open({ kind: "clients" })} />
              <PlaceRow name={t("files.matters")} detail={ready ? undefined : t("folders.place_no_back_office")} disabled={!ready} onOpen={() => open({ kind: "matters" })} />
              <PlaceRow name={t("files.projects")} detail={t("folders.place_projects_hint")} selected={isSelected({ kind: "projects" })}
                onSelect={() => setSelected({ kind: "projects" })} onChoose={() => choose({ kind: "projects" })} />
            </>}
            {level.kind === "clients" && clients.map((record) => <PlaceRow key={record.id} name={String(record.values.name)}
              detail={typeof record.values.clientNumber === "string" && record.values.clientNumber ? record.values.clientNumber : undefined} onOpen={() => open({ kind: "client", clientId: record.id })} />)}
            {matters.map(({ record, clientNames, reference }) => {
              const place: FirmPlace = { kind: "matter", matterId: record.id, ...(clientId ? { clientId } : {}) };
              return <PlaceRow key={record.id} name={String(record.values.name)} detail={[reference, level.kind === "matters" ? clientNames.join(", ") : ""].filter(Boolean).join(" · ") || undefined}
                selected={isSelected(place)} onSelect={() => setSelected(place)} onChoose={() => choose(place)} />;
            })}
            {level.kind !== "root" && !(level.kind === "clients" ? clients : matters).length &&
              <p className="p-3 text-sm text-muted-foreground">{t(words ? "folders.place_no_matches" : "folders.place_empty")}</p>}
          </div>
        </>}
      </div>
      <p className="-mt-2 truncate text-xs text-muted-foreground" title={firmPlaceLabel(state, selected, props.projectName)}>{firmPlaceLabel(state, selected, props.projectName)}</p>
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button type="button" variant="ghost" onClick={props.onClose}>{t("projects.cancel")}</Button>
        <Button type="button" disabled={Boolean(creating)} onClick={() => choose(selected)}>{t("folders.place_choose")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** A folder to open (a section or client), or a place to pick (a matter, or Projects). */
function PlaceRow(props: { name: string; detail?: string; disabled?: boolean; selected?: boolean; onOpen?: () => void; onSelect?: () => void; onChoose?: () => void }) {
  return <button type="button" role={props.onSelect ? "option" : undefined} aria-selected={props.onSelect ? Boolean(props.selected) : undefined} disabled={props.disabled}
    className={cn("flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left text-sm hover:bg-muted/60 disabled:pointer-events-none disabled:opacity-50", props.selected && "bg-muted")}
    onClick={props.onOpen ?? props.onSelect} onDoubleClick={props.onChoose}>
    <FolderIcon className="size-5 shrink-0" />
    <span className="min-w-0 flex-1">
      <span className="block truncate">{props.name || t("projects.reference.unavailable")}</span>
      {props.detail && <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>}
    </span>
    {props.onOpen ? <ChevronRight className="size-4 shrink-0 text-muted-foreground" /> : props.selected ? <Check className="size-4 shrink-0" /> : null}
  </button>;
}
