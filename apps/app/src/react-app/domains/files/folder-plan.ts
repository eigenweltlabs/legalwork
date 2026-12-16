import type { FolderCreationPlan, FolderFieldRequest, FolderLocation, StorageEntry } from "@legalwork/types/file-storage";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { toast } from "@/components/ui/sonner";
import type { QueryClient } from "@tanstack/react-query";

export type FolderTarget = Omit<Extract<FolderFieldRequest, { action: "preview" }>, "action" | "destination">;
export type CheckedFolder = FolderCreationPlan & { location: FolderLocation };
export type FilingDecision = Extract<FolderFieldRequest, { action: "provision" | "attach" }>;

export function folderError(cause: unknown) {
  if (cause instanceof LegalworkServerError && cause.code === "folder_plan_changed") return t("filing.path_changed");
  return cause instanceof Error && cause.message ? cause.message : t("storage.failed");
}

export async function checkFolderPlan(client: LegalworkServerClient, workspaceId: string, target: FolderTarget, destination?: FolderLocation): Promise<CheckedFolder> {
  const { preview } = await client.folderFields(workspaceId, { ...target, action: "preview", destination });
  if (!preview?.status) throw new Error(t("storage.failed"));
  const location = preview.locations[preview.targetIndex];
  if (!location) throw new Error(t("filing.already_linked"));
  return { ...preview, location };
}

/** Using an existing parent as a container never gives the client a link by itself. */
export function offerClientFolder(
  client: LegalworkServerClient, workspaceId: string, target: Pick<FolderTarget, "directoryId" | "expectedUserId" | "localCopy">,
  parent: CheckedFolder["existingClient"], cache?: QueryClient,
) {
  if (!parent) return;
  const { directoryId, expectedUserId, localCopy } = target;
  const { recordId, fieldId, location: selection, name } = parent;
  const address = { directoryId, expectedUserId, localCopy, recordId, fieldId };
  toast.info(t("filing.offer_parent", { name }), {
    id: JSON.stringify(["client-folder", directoryId, recordId, selection]),
    description: folderCrumbs(selection.path).map(c => c.name).join(" / "),
    duration: 15000,
    action: { label: t("files.link_save"), onClick: async () => {
      try {
        const current = await client.folderFields(workspaceId, { ...address, action: "list" });
        if (current.entries.length || current.legacy?.length) {
          toast.info(t("filing.already_linked"));
          return;
        }
        await client.folderFields(workspaceId, { ...address, action: "attach", selection });
        for (const key of ["storage-children", "record-folders", "back-office"]) void cache?.invalidateQueries({ queryKey: [key] });
        toast.success(t("files.link_saved", { name }));
      } catch (error) {
        toast.error(folderError(error));
      }
    } },
  });
}

export function folderNameError(value: string) {
  if (!value.trim()) return t("filing.enter_name");
  if (value !== value.trim() || /\s{2,}/.test(value)) return t("filing.invalid_spaces");
  if (value.endsWith(".")) return t("filing.invalid_period");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value) || /^~lw~[A-Za-z0-9_-]+~/.test(value)) return t("filing.reserved_name");
  if (/[/\\:*?"<>|\x00-\x1f\x7f]/.test(value)) return t("filing.invalid_characters");
  return "";
}

export const validFolderName = (name: string) => !folderNameError(name);
export function folderCrumbs(path: string) {
  const parts = path.split("/").filter(Boolean);
  return parts.map((part, index) => ({ name: part.replace(/^~lw~[A-Za-z0-9_-]+~/, ""), path: parts.slice(0, index + 1).join("/") }));
}

/** A storage-only picker has no Back Office target. Check every page, including files and limited entries. */
export async function folderMatch(client: LegalworkServerClient, workspaceId: string, storageId: string, parent: string, name: string) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  let match: StorageEntry | undefined;
  do {
    const page = await client.storageChildren(workspaceId, storageId, parent, cursor);
    for (const entry of page.entries) {
      const current = entry.name.normalize("NFC");
      if (current === name) return entry;
      if (current.toLowerCase() === name.toLowerCase()) {
        if (match) throw new Error(t("filing.ambiguous"));
        match = entry;
      }
    }
    cursor = page.nextCursor;
    if (page.truncated || (cursor && seen.has(cursor))) throw new Error(t("storage.failed"));
    if (cursor) seen.add(cursor);
  } while (cursor);
  return match ?? null;
}
