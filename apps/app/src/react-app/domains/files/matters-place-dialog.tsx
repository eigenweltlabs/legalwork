import { useState, type ReactNode } from "react";
import { Check, FolderSearch, Loader2 } from "lucide-react";
import type { MattersPlace, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { DriveMark, driveHint, driveName } from "./drive-mark";

const sameRoot = (place: MattersPlace | null, root: StorageRoot) =>
  root.kind === "firm" ? !place || place.kind === "legalwork" : root.kind === "projects" ? place?.kind === "local" : place?.kind === "folder" && place.path === root.localPath;

/**
 * "Where do your matters live?": LegalWork storage, a drive on this computer
 * (a network drive, a SharePoint or Google Drive folder), another folder here,
 * or only on this computer. New projects go there.
 */
export function MattersPlaceDialog(props: { client: LegalworkServerClient; roots: StorageRoot[]; value: MattersPlace | null; onClose: () => void; onSaved: (place: MattersPlace) => void }) {
  const [place, setPlace] = useState<MattersPlace | null>(props.value ?? { kind: "legalwork" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const drives = props.roots.filter((root) => root.kind === "firm" || root.kind === "disk" || root.kind === "projects");
  const custom = place?.kind === "folder" && !drives.some((root) => sameRoot(place, root)) ? place.path : null;
  const choose = (root: StorageRoot) => setPlace(root.kind === "firm" ? { kind: "legalwork" } : root.kind === "projects" ? { kind: "local" } : root.localPath ? { kind: "folder", path: root.localPath } : null);
  const pick = async () => {
    const path = await pickDirectory({ title: t("files.place_pick_folder") }).catch(() => null);
    if (typeof path === "string" && path) setPlace({ kind: "folder", path });
  };
  const save = async () => {
    if (!place) return;
    setBusy(true); setError("");
    try {
      props.onSaved((await props.client.saveMattersPlace(place)).place);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) props.onClose(); }}>
    <DialogContent className="rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("files.place_title")}</DialogTitle>
        <DialogDescription>{t("files.place_description")}</DialogDescription>
      </DialogHeader>
      <div role="radiogroup" aria-label={t("files.place_title")} className="space-y-1">
        {drives.map((root) => <Option key={root.id} selected={sameRoot(place, root)} onSelect={() => choose(root)} mark={<DriveMark root={root} />}
          name={driveName(root)} detail={root.kind === "firm" ? t("files.place_legalwork_hint") : root.kind === "projects" ? t("files.place_local_hint") : driveHint(root)} />)}
        {isDesktopRuntime() && <Option selected={Boolean(custom)} onSelect={() => void pick()} mark={<span className="flex size-6 items-center justify-center text-muted-foreground"><FolderSearch className="size-4" /></span>}
          name={custom ? custom.split(/[\\/]/).filter(Boolean).at(-1) ?? custom : t("files.place_other_folder")} detail={custom ?? t("files.place_other_folder_hint")} />}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
        <Button disabled={busy || !place} onClick={() => void save()}>{busy && <Loader2 className="animate-spin" />}{t("files.place_save")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function Option(props: { selected: boolean; onSelect: () => void; mark: ReactNode; name: string; detail: string }) {
  return <button type="button" role="radio" aria-checked={props.selected} onClick={props.onSelect}
    className={cn("flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left hover:bg-muted/50", props.selected ? "border-primary/50 bg-primary/5" : "border-transparent")}>
    {props.mark}
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{props.name}</span>
      <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>
    </span>
    {props.selected && <Check className="size-4 shrink-0 text-primary" />}
  </button>;
}
