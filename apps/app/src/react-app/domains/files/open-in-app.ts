import type { StorageEntry, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopPath, openDesktopUrl } from "@/app/lib/desktop";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";

/**
 * Opens a file in its own app, such as Word. A Legal storage file opens from
 * its folder synced to this computer, as on a shared drive: saving it there
 * makes a new version. A file on a drive here opens where it is, one with a
 * web address there, and anything else as a copy that is not saved back.
 */
export async function openStorageFileInApp(client: Pick<LegalworkServerClient, "openLegalStorageFileHere" | "checkoutStorageFile">, workspaceId: string, root: StorageRoot, file: StorageEntry): Promise<void> {
  if (root.kind === "firm") {
    // The folder's first sync can take a moment.
    const id = toast(t("files.opening", { name: file.name }), { duration: Number.POSITIVE_INFINITY });
    try {
      const opened = await client.openLegalStorageFileHere(workspaceId, file.path);
      await openDesktopPath(opened.localPath);
      if (opened.readOnly) toast.info(t("files.opened_view_only", { name: file.name }), { id });
      else toast.success(t("files.opened_synced", { name: file.name }), { id });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t("storage.failed"), { id });
    }
    return;
  }
  try {
    // Files on this computer open where they are, so changes save in place.
    if (file.localPath) await openDesktopPath(file.localPath);
    else if (file.webUrl) await openDesktopUrl(file.webUrl);
    else {
      const copy = await client.checkoutStorageFile(workspaceId, root.id, file.path);
      await openDesktopPath(copy.absolutePath ?? copy.localPath);
      toast.info(t("files.opened_copy"));
    }
  } catch (cause) {
    toast.error(cause instanceof Error ? cause.message : t("storage.failed"));
  }
}
