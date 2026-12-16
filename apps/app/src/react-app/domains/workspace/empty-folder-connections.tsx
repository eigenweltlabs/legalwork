import { FolderPlus, X } from "lucide-react";
import { portableFolderConnection } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { t } from "@/i18n";
import { driveOf, FolderKindIcon, useFolderPicker, type PickedFolder } from "./project-folder-picker";

export type FolderDraft = { folder: PickedFolder; shared: boolean; fixed?: "device" | "personal" | "viewer" };

/** Picking only drafts a link. The Share dialog saves it alongside the audience and the other switches. */
export function EmptyFolderConnections(props: {
  client: LegalworkServerClient;
  workspaceId: string | null;
  field?: string;
  draft?: FolderDraft;
  onChange: (draft?: FolderDraft) => void;
  canShare: boolean;
  disabled: boolean;
  readOnly?: boolean;
}) {
  const { draft, disabled, onChange } = props;
  const picker = useFolderPicker({
    client: props.client, workspaceId: props.workspaceId, enabled: !props.readOnly,
    onPick: folder => {
      const input = folder.input;
      const drive = input.kind === "local" ? driveOf(picker.places.drives, input.path) : undefined;
      const fixed = input.kind === "cloud" && !portableFolderConnection(input.connectionId) ? "personal"
        : input.kind === "local" && (!drive || drive.service === "This computer") ? "device"
        : !props.canShare ? "viewer" : undefined;
      onChange({ folder, fixed, shared: !fixed && !input.private });
    },
  });
  return (
    <div className="px-4 pb-3 pt-1.5 text-sm">
      {props.field && <p className="mb-1 text-xs font-medium">{props.field}</p>}
      {draft ? (
        <div className="flex items-center gap-3">
          <FolderKindIcon kind={draft.folder.kind} className="size-5" />
          <span className="min-w-0 flex-1">
            <span className="block truncate">{draft.folder.name}</span>
            <span className="block truncate text-xs text-muted-foreground">{draft.folder.location}</span>
          </span>
          {draft.fixed ? (
            <span className="text-xs text-muted-foreground">{t(draft.fixed === "device" ? "filing.device_only" : draft.fixed === "personal" ? "filing.personal_only" : "filing.private")}</span>
          ) : (
            <Switch checked={draft.shared} disabled={disabled} aria-label={t("filing.share_named", { name: draft.folder.name })}
              onCheckedChange={shared => onChange({ ...draft, shared })} />
          )}
          <Button size="icon-sm" variant="ghost" disabled={disabled} aria-label={t("project_folders.remove_named", { name: draft.folder.name })} onClick={() => onChange()}><X /></Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="text-muted-foreground">{t("filing.no_links")}</span>
          {!props.readOnly && <Button variant="link" size="sm" className="h-auto px-0" disabled={disabled || !picker.available}
            onClick={() => void picker.choose()}><FolderPlus />{t("filing.link_or_create")}</Button>}
        </div>
      )}
      {picker.dialog}
    </div>
  );
}
