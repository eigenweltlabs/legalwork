import {
  BACK_OFFICE_FIELD_PREVIEW_LIMIT,
  BackOfficeLinkListSchema,
  BackOfficeTextListSchema,
  hasOrderedListFields,
  isOrderedListField,
  modelWithSupportedFields,
  defaultBackOfficeModel,
  upgradeBackOfficeModel,
  type BackOfficeField,
  type BackOfficeModel,
  type BackOfficeValue,
  type BackOfficeView,
} from "../contract/index.ts";

export type BackOfficeSyncCapabilities = { orderedListFields?: true; readOnlyFieldPreviews?: true };

/** The model before a project's tasks, calendar entries, notes and Tabular Reviews were records. */
export const BEFORE_PROJECT_CONTENT = defaultBackOfficeModel(8);
/**
 * The firm's model as protocol 1 upgrades it. LegalWork before records speaks it, always, and keeps a project's
 * content in the old tables: a firm with such computers alone keeps doing so. The first computer with a
 * newer LegalWork (protocol 2) upgrades the rest; the old routes then read and write the records (old-sync.ts).
 */
export const protocol1Model = (model: BackOfficeModel) => upgradeBackOfficeModel(model, BEFORE_PROJECT_CONTENT);

export function supportsLegacyField(field: BackOfficeField) {
  return !isOrderedListField(field.type);
}

export function syncProjection(model: BackOfficeModel, capabilities: BackOfficeSyncCapabilities) {
  if (capabilities.orderedListFields || !hasOrderedListFields(model))
    return { model, accessKey: null, previewFields: undefined };
  const projected = modelWithSupportedFields(model, supportsLegacyField);
  return {
    model: projected,
    accessKey: capabilities.readOnlyFieldPreviews ? "ordered-list-previews" : "omit-ordered-list-fields",
    previewFields: capabilities.readOnlyFieldPreviews
      ? new Map(model.objects.map(object => [object.id, object.fields.filter(field => !supportsLegacyField(field))]))
      : undefined,
  };
}

export function fieldPreview(field: BackOfficeField, value: BackOfficeValue | undefined) {
  const limit = BACK_OFFICE_FIELD_PREVIEW_LIMIT;
  const text = field.type === "textList" ? BackOfficeTextListSchema.safeParse(value) : null;
  const links = field.type === "linkList" ? BackOfficeLinkListSchema.safeParse(value) : null;
  const lines = text?.success ? text.data : links?.success ? links.data.slice(0, 9).map(link => `${link.label} (${link.url})`) : [];
  const preview = lines.slice(0, 8).join("\n");
  if (!preview) return null;
  return preview.length > limit || lines.length > 8 ? `${preview.slice(0, limit - 1)}…` : preview;
}

export function viewUsesOrderedLists(model: BackOfficeModel, view: BackOfficeView) {
  const fields = model.objects.find(object => object.id === view.objectId)?.fields ?? [];
  const referenced = new Set([
    ...view.columns,
    ...Object.keys(view.widths),
    ...Object.keys(view.filters),
    ...(view.filterCriteria?.conditions.map(condition => condition.fieldId) ?? []),
    view.sortField,
    view.groupField,
    view.dateField,
  ]);
  return fields.some(field => !supportsLegacyField(field) && referenced.has(field.id));
}
