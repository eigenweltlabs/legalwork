import { pickDirectory } from "@/app/lib/desktop";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";

/** Only local connections use this picker. Keep the native mount out of
 * pending choices too, before a project, wiki or drive form is saved. */
export async function pickConnectionFolder(title: string): Promise<string | null> {
  try {
    const picked = await pickDirectory({ title, forConnection: true });
    if (typeof picked === "string" || picked === null) return picked;
    if (Array.isArray(picked)) return picked[0] ?? null;
    toast.info(t("folders.native_legal_storage"));
  } catch (error) {
    toast.error(error instanceof Error ? error.message : t("projects.folder_unavailable"));
  }
  return null;
}
