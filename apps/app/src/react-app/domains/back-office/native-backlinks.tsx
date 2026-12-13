import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackOfficeNavigate } from "./back-office-navigation";
import { backOfficeTaskLinkFields, builtInBackOfficeObject, z } from "@legalwork/types/back-office";
import { Button, Input } from "twenty-ui/primitives/input";
import { ListItem } from "twenty-ui/primitives/navigation";
import { Plus, X } from "lucide-react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { toast } from "@/components/ui/sonner";
import { linkRecords, type BackOfficeDirectory } from "./api";
import { DirectoryMenu, DirectorySelect } from "./twenty-controls";
import type { NativeKind } from "./native-model";
import { queryRecords, recordsPrefix, useDebounced, useRecordSource } from "./record-pages";

const edge = z.object({
  kind: z.enum(["task", "deadline"]),
  sourceId: z.string(),
  projectKey: z.string(),
  title: z.string(),
});
/** The tasks and deadlines (calendar entries) that link to a record by their link fields, and a way to link more. */
export function NativeBacklinks({
  client,
  state,
  id,
  objectId,
}: {
  client: LegalworkServerClient;
  state: BackOfficeDirectory;
  id: string;
  objectId: string;
}) {
  // A task or deadline links to a record of this type only through a link field for it.
  const linkable = (type: string) => backOfficeTaskLinkFields(builtInBackOfficeObject(state.model, type)).some((f) => f.target === objectId);
  const taskLinkable = linkable("tasks"), deadlineLinkable = linkable("calendarEntries");
  const [open, setOpen] = useState(false),
    [kind, setKind] = useState<NativeKind>(taskLinkable ? "task" : "deadline"),
    [search, setSearch] = useState(""),
    [busy, setBusy] = useState(false);
  const navigate = useBackOfficeNavigate(),
    cache = useQueryClient();
  const query = useQuery({
    queryKey: [
      "native-directory",
      client.baseUrl,
      state.directoryId,
      state.permissions.userId,
      state.permissions.replicaId,
      "linked",
      id,
    ],
    meta: { liveBackOffice: true },
    queryFn: async () =>
      z.object({ links: z.array(edge) }).parse(await client.backOffice("/native-linked/" + id)).links,
    refetchInterval: 30000,
  });
  const source = useRecordSource(), searched = useDebounced(search.trim());
  const type = kind === "task" ? "tasks" : "calendarEntries";
  const linkables = useQuery({
    queryKey: [...(source ? recordsPrefix(source) : []), "linkable", type, searched],
    enabled: Boolean(source) && open,
    queryFn: ({ signal }) => source ? queryRecords(source, { objectId: type, query: searched, limit: 100 }, signal) : null,
  });
  const choices = (linkables.data?.records ?? []).map((record) => ({ key: record.id, sourceId: record.id, workspaceId: "", name: String(record.values.name ?? "") }));
  const links = query.isError ? [] : query.data ?? [];
  const toggle = async (k: NativeKind, sourceId: string, projectKey: string, add: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      await linkRecords(client, state, k, sourceId, projectKey, add ? [id] : [], add ? [] : [id]);
      await cache.invalidateQueries({ queryKey: ["native-directory", client.baseUrl] });
      setOpen(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("back_office.create.failed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bo-native-links">
      <div className="bo-schema-heading">
        <strong>{t("native.linked_work")}</strong>
        {(taskLinkable || deadlineLinkable) && (
          <DirectoryMenu
            type="picker"
            open={open}
            onOpenChange={(v) => {
              setOpen(v);
              setSearch("");
            }}
            trigger={
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("native.linked_work")}
                startIcon={<Plus size={14} />}
              />
            }
          >
            <DirectorySelect
              label={t("native.linked_work")}
              value={kind}
              onChange={(v) => setKind(v === "deadline" ? "deadline" : "task")}
              options={[
                // Any member links tasks and deadlines.
                ...(taskLinkable ? [{ value: "task", label: t("tasks.title") }] : []),
                ...(deadlineLinkable ? [{ value: "deadline", label: t("native.deadlines") }] : []),
              ]}
            />
            <Input
              size="sm"
              aria-label={t("back_office.search_records")}
              placeholder={t("back_office.search_records")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="bo-choices">
              {choices
                .filter((r) => r.name.toLowerCase().includes(search.trim().toLowerCase()))
                .slice(0, 100)
                .map((r) => {
                  const selected = links.some((l) => l.kind === kind && l.sourceId === r.sourceId);
                  return (
                    <ListItem
                      key={r.key}
                      render={<button disabled={busy} />}
                      selected={selected}
                      indicator="check"
                      onClick={() => void toggle(kind, r.sourceId, r.workspaceId, !selected)}
                    >
                      {r.name}
                    </ListItem>
                  );
                })}
            </div>
          </DirectoryMenu>
        )}
      </div>
      {links.map((l) => (
        <div className="bo-native-link" key={JSON.stringify([l.kind, l.projectKey, l.sourceId])}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => navigate("/back-office/" + (l.kind === "task" ? "tasks" : "calendarEntries") + "?record=" + encodeURIComponent(l.sourceId))}
          >
            {l.title}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={t("common.remove") + ": " + l.title}
            startIcon={<X size={12} />}
            onClick={() => void toggle(l.kind, l.sourceId, l.projectKey, false)}
          />
        </div>
      ))}
    </div>
  );
}
