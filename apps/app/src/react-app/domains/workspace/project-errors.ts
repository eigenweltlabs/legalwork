import { LegalworkServerError } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { z } from "@legalwork/types/back-office";

export function projectErrorMessage(error: unknown, creating = false): string {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    if (issue?.path.includes("filters")) return t("projects.reference.filters_incomplete");
    if (issue?.path.includes("options")) return t("projects.field_options_invalid");
    if (issue?.message === "Choose one of the field's options.") return t("projects.options_value_missing");
    if (issue?.message === "Number fields need a numeric value.") return t("projects.field_number_invalid");
    if (issue?.message === "Enter a valid calendar date.") return t("projects.field_date_invalid");
    if (issue?.code === "too_big" && issue.path.includes("value")) return t("projects.content_too_long");
    if (issue?.code === "too_big" && issue.path.length === 0) return t("projects.fields_limit");
    return t("projects.metadata_invalid");
  }
  if (error instanceof LegalworkServerError) {
    if (error.code === "first_project_ambiguous") return t("onboarding.back_office_ambiguous");
    if (error.code === "invalid_first_project" || (creating && error.code.startsWith("back_office_"))) return t("onboarding.back_office_failed");
    if (error.code === "project_templates_conflict") return t("projects.templates.conflict");
    if (error.code === "invalid_project_template") return t("projects.templates.invalid");
    if (error.code === "project_changed") return t("projects.conflict");
    if (error.code === "project_folder_unavailable") return t(creating ? "projects.create_folder_failed" : "projects.folder_unavailable");
    if (error.code === "invalid_project_metadata") return t("projects.metadata_invalid");
    if (error.code === "legal_storage_native_folder") return t("folders.native_legal_storage");
    if (error.code === "project_folder_overlaps") return t("folders.overlaps");
    if (error.code === "project_shared_folder_missing") return t("folders.drive_missing");
    if (error.code === "project_shared_folder_mismatch") {
      const address = typeof error.details === "object" && error.details && "address" in error.details ? String(error.details.address) : "";
      return t("folders.mismatch", { address });
    }
    if (error.code === "project_already_initialized") return t("projects.matters.existing_folder");
    if (error.code === "project_reference_directory_changed" || error.code === "project_reference_filter_mismatch") return t("projects.matters.selection_changed");
    if (error.status === 401 || error.status === 403) return t("projects.access_error");
  }
  return t("projects.failed");
}
