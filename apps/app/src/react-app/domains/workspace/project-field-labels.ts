import * as shared from "@legalwork/types/workspace";
import type { ProjectField } from "@legalwork/types/workspace";
import { currentLocale } from "@/i18n";

/** A detail's name in the app's language: the details LegalWork knows by id are translated, the user's own names kept. */
export const projectFieldLabel = (field: ProjectField, locale = currentLocale()) => shared.projectFieldLabel(field, locale);
export const localizedProjectFields = (fields: ProjectField[], locale = currentLocale()) => shared.localizedProjectFields(fields, locale);
