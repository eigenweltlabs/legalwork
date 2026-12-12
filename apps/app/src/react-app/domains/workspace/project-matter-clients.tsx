import { useNavigate } from "react-router-dom";
import type { ProjectField } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { ObjectIcon } from "../back-office/object-icon";
import { displayBackOfficeObject } from "../back-office/labels";
import { projectMatterIds, relatedRecords } from "./project-connections";
import { useProjectBackOffice } from "./project-record-field";

/** The project's matters with a few of their own fields, read-only: such details live on the matter. */
export function ProjectMatterClients({ client, fields, projectId }: { client: LegalworkServerClient; fields: ProjectField[]; projectId?: string }) {
  const { data, error } = useProjectBackOffice(client);
  const navigate = useNavigate();
  if (error && fields.some(field => field.type === "backoffice")) return <p role="alert" className="mt-2 text-xs text-destructive">{t("projects.connections.unavailable")}</p>;
  const records = data?.records ?? [];
  const record = records.find(record => record.id === projectId && record.objectId === "projects");
  const matters = relatedRecords(projectMatterIds(fields, record, data?.directoryId), records, "matters");
  const object = data?.model.objects.find(object => object.id === "matters");
  const fileNumber = object && displayBackOfficeObject(object).fields.find(field => field.id === "fileNumber");
  if (!matters.length) return null;
  const open = (objectId: string, id: string) => navigate(`/back-office/${objectId}?record=${id}`);
  return <div className="mt-3 space-y-1 border-t border-border/60 pt-3">
    <p className="text-xs text-muted-foreground">{t("projects.connections.matter_details")}</p>
    {matters.map(matter => <div key={matter.id} className="flex flex-wrap items-center gap-x-3 text-xs">
      <Button variant="ghost" size="sm" className="h-auto gap-1.5 px-0 py-1 text-xs" onClick={() => open("matters", matter.id)}><ObjectIcon id="matters" size={13} />{String(matter.values.name)}</Button>
      {fileNumber && typeof matter.values.fileNumber === "string" && matter.values.fileNumber && <span className="text-muted-foreground">{fileNumber.label}: {matter.values.fileNumber}</span>}
      {relatedRecords(matter.values.clients, records, "clients").map(client =>
        <Button key={client.id} variant="ghost" size="sm" className="h-auto gap-1.5 px-0 py-1 text-xs" onClick={() => open("clients", client.id)}><ObjectIcon id="clients" size={13} />{String(client.values.name)}</Button>)}
    </div>)}
  </div>;
}
