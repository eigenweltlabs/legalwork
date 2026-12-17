import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { checkFolderPlan, folderError, type FolderTarget } from "../files/folder-plan";
import type { FolderFiling, FolderCheck } from "../files/folder-browser";
import { FolderPickerDialog, type useFolderPlaces } from "../workspace/project-folder-picker";

export function needsFilingClient(cause: unknown) {
  return cause instanceof LegalworkServerError && cause.code === "folder_client_required";
}

export function RecordFolderPicker(props: {
  client: LegalworkServerClient;
  title?: string;
  clientStep?: { required: boolean; dialog: ReactNode };
  places: ReturnType<typeof useFolderPlaces>;
  target: FolderTarget;
  draft?: FolderFiling["draft"];
  busy: boolean;
  error: string;
  clearError: () => void;
  onClose: () => void;
  onSave: FolderFiling["onSave"];
  linked?: FolderCheck;
}) {
  const { client, places, target, onClose, onSave } = props;
  const workspaceId = places.workspaceId ?? "";
  const initial = useQuery({
    queryKey: ["record-folder-preview", client.baseUrl, workspaceId, target],
    enabled: Boolean(workspaceId) && !props.clientStep?.required,
    retry: false, gcTime: 0, staleTime: Infinity, networkMode: "always",
    queryFn: () => checkFolderPlan(client, workspaceId, target),
  });
  if (props.clientStep && (props.clientStep.required || needsFilingClient(initial.error))) return props.clientStep.dialog;
  return <FolderPickerDialog title={props.title} client={client} places={places} onClose={onClose} chooserError={props.error} linked={props.linked}
    filing={initial.data && {
      initial: initial.data, draft: props.draft, target, workspaceId, busy: props.busy, error: props.error, clearError: props.clearError,
      retry: () => void initial.refetch(), refreshing: initial.isFetching, onSave,
    }}
    onPick={folder => {
      if (folder.input.kind === "local") onSave({ ...target, action: "attach", selection: { localPath: folder.input.path } }, workspaceId);
    }}
    content={initial.isPending ? <div role="status" className="flex justify-center p-6"><Loader2 className="size-5 animate-spin" /></div>
      : initial.error ? <>
        <p role="alert" className="text-sm text-destructive">{folderError(initial.error)}</p>
        <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
          <Button type="button" variant="ghost" onClick={onClose}>{t("common.close")}</Button>
          <Button type="button" onClick={() => void initial.refetch()}>{t("back_office.history.retry")}</Button>
        </DialogFooter>
      </> : undefined} />;
}
