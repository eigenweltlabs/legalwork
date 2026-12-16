import { useQuery, useQueryClient } from "@tanstack/react-query";
import { backOfficeTaskLinkFields, builtInBackOfficeObject, z, type BackOfficeRecord } from "@legalwork/types/back-office";
import { Button } from "twenty-ui/primitives/input";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { linkRecords, type BackOfficeDirectory } from "./api";
import { ReverseRelation } from "./reverse-relation";

const response = z.object({
  links: z.array(z.object({
    kind: z.enum(["task", "deadline"]),
    sourceId: z.string(),
    projectKey: z.string(),
    title: z.string(),
  })),
});

/** Each type has its own relation picker. Only show a row when the type can link to this record. */
export function NativeBacklinks({ client, state, record, localCopy, onOpen }: {
  client: LegalworkServerClient;
  state: BackOfficeDirectory;
  record: BackOfficeRecord;
  localCopy?: boolean;
  onOpen: (record: BackOfficeRecord) => void;
}) {
  const cache = useQueryClient();
  const sources = ["tasks", "calendarEntries"].flatMap(id => {
    const source = builtInBackOfficeObject(state.model, id);
    return source && backOfficeTaskLinkFields(source).some(field => field.target === record.objectId) ? [source] : [];
  });
  const query = useQuery({
    queryKey: ["native-directory", client.baseUrl, state.directoryId, state.permissions.userId, state.permissions.replicaId,
      "linked", record.id, Boolean(localCopy)],
    meta: { liveBackOffice: true },
    queryFn: async () => response.parse(await client.backOffice("/native-linked/" + record.id + (localCopy ? "?localCopy=1" : ""))).links,
    enabled: sources.length > 0,
    refetchInterval: 30000,
  });
  if (!sources.length) return null;
  if (query.isError) return <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>{t("back_office.history.retry")}</Button>;
  return <>{sources.map(source => {
    const kind = source.id === "tasks" ? "task" : "deadline";
    const links = (query.data ?? []).filter(link => link.kind === kind);
    const change = async (id: string, add: boolean) => {
      const projectKey = links.find(link => link.sourceId === id)?.projectKey ?? "";
      await linkRecords(client, state, kind, id, projectKey, add ? [record.id] : [], add ? [] : [record.id]);
    };
    return <ReverseRelation key={source.id} source={source} record={record}
      links={links.map(link => ({ id: link.sourceId, title: link.title }))}
      onOpen={localCopy ? undefined : onOpen} onChange={!localCopy && query.isSuccess ? change : undefined}
      refresh={() => cache.invalidateQueries({ queryKey: ["native-directory", client.baseUrl] })} />;
  })}</>;
}
