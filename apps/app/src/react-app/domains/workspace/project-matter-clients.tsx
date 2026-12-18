import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import type { ProjectField } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { ObjectIcon } from "../back-office/object-icon";
import { displayBackOfficeObject } from "../back-office/labels";
import { RestrictedChip } from "../back-office/record-values";
import { projectLinkedIds, recordIds, relatedRecords } from "./project-connections";
import { useProjectBackOffice } from "./project-record-field";
import { pageRecords, useRecord, useRecordsById } from "../back-office/record-pages";

/** The project's matters with a few of their own fields, read-only: such details live on the matter. */
export function ProjectMatterClients({ client, fields, projectId, linksOnly, empty = null, onOpenRecord }: {
  client: LegalworkServerClient;
  fields: ProjectField[];
  projectId?: string;
  /** One row per matter and client, as in the project's details sidebar. */
  linksOnly?: boolean;
  /** Shown in place of the rows when the project has no matter or client. */
  empty?: ReactNode;
  onOpenRecord?: (objectId: string, id: string, name: string) => void;
}) {
  const { data, error, source } = useProjectBackOffice(client);
  const navigate = useNavigate();
  // The project's record, then its matters by id: their clients come with them, by title.
  const project = useRecord(source, projectId ?? null, "projects").data;
  const record = project?.records.find(record => record.id === projectId && record.objectId === "projects");
  const matterIds = projectLinkedIds(fields, record, data?.directoryId, "matters");
  const directIds = linksOnly ? projectLinkedIds(fields, record, data?.directoryId, "clients") : [];
  const { data: matterPage, isError: matterError } = useRecordsById(source, "matters", matterIds);
  const { data: clientPage, isError: clientError } = useRecordsById(source, "clients", directIds);
  if ((error && fields.some(field => field.type === "backoffice")) || matterError || clientError)
    return <p role="alert" className="mt-2 text-xs text-destructive">{t("projects.connections.unavailable")}</p>;
  const records = pageRecords(matterPage);
  const matters = relatedRecords(matterIds, records, "matters");
  // Matters and clients this user cannot read still show, as Restricted.
  const unreadable = new Set([...project?.restricted ?? [], ...matterPage?.restricted ?? [], ...clientPage?.restricted ?? []]);
  const restricted = (value: unknown) => recordIds(value).filter(id => unreadable.has(id));
  const hiddenMatters = restricted(matterIds);
  const open = (objectId: string, id: string, name: string) => onOpenRecord ? onOpenRecord(objectId, id, name) : navigate(`/back-office/${objectId}?record=${id}`);
  if (linksOnly) {
    const clientIds = new Set([...directIds, ...matters.flatMap(matter => recordIds(matter.values.clients))]);
    const linked = [...matters, ...relatedRecords([...clientIds], [...pageRecords(clientPage), ...records], "clients")];
    const unique = new Map(linked.filter(item => !unreadable.has(item.id)).map(item => [item.id, item]));
    const hidden = [...hiddenMatters, ...restricted([...clientIds])];
    if (!unique.size && !hidden.length) return empty;
    return <div className="flex flex-col gap-0.5">
      {[...unique.values()].map(item => <button type="button" key={item.id} className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-[13.5px] hover:bg-muted"
        onClick={() => open(item.objectId, item.id, String(item.values.name))}>
        <ObjectIcon id={item.objectId} size={15} /><span className="min-w-0 flex-1 truncate">{String(item.values.name)}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{t(item.objectId === "clients" ? "back_office.clients.singular" : "back_office.matters.singular")}</span>
      </button>)}
      {hidden.length > 0 && <div className="flex flex-wrap gap-1 px-2 pt-1">{hidden.map(id => <RestrictedChip key={id} />)}</div>}
    </div>;
  }
  const object = data?.model.objects.find(object => object.id === "matters");
  const fileNumber = object && displayBackOfficeObject(object).fields.find(field => field.id === "fileNumber");
  if (!matters.length && !hiddenMatters.length) return null;
  return <div className="mt-3 space-y-1 border-t border-border/60 pt-3">
    <p className="text-xs text-muted-foreground">{t("projects.connections.matter_details")}</p>
    {matters.map(matter => <div key={matter.id} className="flex flex-wrap items-center gap-x-3 text-xs">
      <Button variant="ghost" size="sm" className="h-auto gap-1.5 px-0 py-1 text-xs" onClick={() => open("matters", matter.id, String(matter.values.name))}><ObjectIcon id="matters" size={13} />{String(matter.values.name)}</Button>
      {fileNumber && typeof matter.values.fileNumber === "string" && matter.values.fileNumber && <span className="text-muted-foreground">{fileNumber.label}: {matter.values.fileNumber}</span>}
      {relatedRecords(matter.values.clients, records, "clients").map(client =>
        <Button key={client.id} variant="ghost" size="sm" className="h-auto gap-1.5 px-0 py-1 text-xs" onClick={() => open("clients", client.id, String(client.values.name))}><ObjectIcon id="clients" size={13} />{String(client.values.name)}</Button>)}
      {restricted(matter.values.clients).map(id => <RestrictedChip key={id} />)}
    </div>)}
    {hiddenMatters.map(id => <div key={id} className="flex flex-wrap items-center gap-x-3 text-xs"><RestrictedChip /></div>)}
  </div>;
}
