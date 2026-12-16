import { z } from "zod";
import { BackOfficeFilterCriteriaSchema, backOfficeFilterError } from "./back-office-filters.js";
import { BackOfficeMoneySchema } from "./back-office-money.js";
import { CalendarValueSchema } from "./calendar.js";
export * from "./back-office-filters.js";
export * from "./back-office-money.js";
export { z } from "zod";

export const BACK_OFFICE_PROTOCOL = 1;
export const BACK_OFFICE_TEMPLATE = 14;
export const DEFAULT_INTERNAL_PERSON_TYPES = ["Partner", "Counsel", "Associate", "Assistant", "Operations", "Freelancer", "Other team member"];
const identifier = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
export const BackOfficeFieldSchema = z.object({
  id: identifier,
  label: z.string().trim().min(1).max(120),
  type: z.enum([
    "text",
    "email",
    "number",
    "currency",
    "date",
    "datetime",
    "boolean",
    "select",
    "multiselect",
    "textList",
    "linkList",
    "relation",
    "file",
  ]),
  protected: z.boolean().default(false),
  required: z.boolean().default(false),
  target: identifier.optional(),
  multiple: z.boolean().default(false),
  options: z.array(z.string().min(1).max(120)).max(100).default([]),
  visibility: z.enum(["normal", "finance", "private"]).default("normal"),
});
/**
 * Access (docs/back-office.md, "Access"). A record's sharing: entries, each a person,
 * a group or everyone in the firm with a role, and whether the record also follows
 * its linked records. A type's rule says what a new record of it gets.
 */
export const BackOfficeAccessKindSchema = z.enum(["user", "group", "firm"]);
export const BackOfficeAccessRoleSchema = z.enum(["view", "edit", "manage"]);
export const BackOfficeAccessEntrySchema = z.union([
  z.object({ kind: z.literal("firm"), role: BackOfficeAccessRoleSchema }),
  z.object({ kind: z.enum(["user", "group"]), id: z.string().min(1).max(200), role: BackOfficeAccessRoleSchema }),
]);
export const BackOfficeSharingSchema = z.object({
  entries: z.array(BackOfficeAccessEntrySchema).max(500),
  follows: z.boolean(),
}).refine(sharing => new Set(sharing.entries.map(entry => entry.kind === "firm" ? "firm" : `${entry.kind}:${entry.id}`)).size === sharing.entries.length,
  "Name each person, group or the firm once.");
/** `everyone`: a new record is the firm's to edit; `creator`: only its owner's; `linked`: it follows `follow`. */
export const BackOfficeAccessRuleSchema = z.object({
  newRecords: z.enum(["everyone", "creator", "linked"]),
  /** The relation a record follows: its own field, or the field of `objectId` that names it. */
  follow: z.object({ fieldId: identifier, objectId: identifier.optional() }).optional(),
});
/**
 * "Apply to existing": every record of the type gets what its rule gives a new one,
 * keeping its owner. `apply: false` only counts. `rule` is the rule the caller saw.
 */
export const BackOfficeAccessRuleApplySchema = z.object({ objectId: identifier, rule: BackOfficeAccessRuleSchema, apply: z.boolean() });
/** `privateToOthers`: of those changing, how many are not the whole firm's and belong to someone else. */
export const BackOfficeAccessRuleApplyResultSchema = z.object({
  changed: z.number().int().nonnegative(), privateToOthers: z.number().int().nonnegative(), applied: z.boolean(),
});
/**
 * Records from another system (docs/back-office.md, "Records from other systems"). A type marked
 * `external` takes its records from a practice-management system: its connector (EXTERNAL_KINDS)
 * fills the index fields, and only the source's own writer creates, changes or archives them.
 * No access key has a place in any of these shapes: keys stay with whoever calls the source.
 */
export const BackOfficeExternalSchema = z.object({
  /** The source's identity, never changed: with the type and their id it makes each record's id. */
  key: z.uuid(),
  /** What users read: "Matters from RA-MICRO". */
  system: z.string().trim().min(1).max(60),
  /** The connector (EXTERNAL_KINDS): its calls and which of their fields fill ours. */
  kind: z.enum(["http-json"]),
  /** Who calls it: each connected computer (office network) or the firm's server (web address). */
  runner: z.enum(["computer", "firm"]),
  /** https://…; http:// only to an office-network or loopback address (checked where it is called). Nothing secret: no user, password or query. */
  address: z.url({ protocol: /^https?$/ }).max(2048).refine(address => {
    const url = new URL(address);
    return !url.username && !url.password && !url.search && !url.hash;
  }, "Enter the address without a user name, password, or anything after ? or #."),
});
export type BackOfficeExternal = z.infer<typeof BackOfficeExternalSchema>;
export type BackOfficeExternalType = "matters" | "clients";
export const ExternalItemSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(500),
  fileNumber: z.string().max(200).nullable().optional(),
  clientNumber: z.string().max(200).nullable().optional(),
  clientIds: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export const ExternalPageSchema = z.object({
  items: z.array(ExternalItemSchema).max(500),
  nextCursor: z.string().min(1).max(2000).nullable(),
});
export const ExternalDetailsSchema = z.object({
  item: ExternalItemSchema,
  details: z.array(z.object({ label: z.string().min(1).max(120), value: z.string().max(4000) })).max(100),
  url: z.url({ protocol: /^https?$/ }).max(2048).nullable().optional(),
});
export type ExternalItem = z.infer<typeof ExternalItemSchema>;
export type ExternalPage = z.infer<typeof ExternalPageSchema>;
export type ExternalDetails = z.infer<typeof ExternalDetailsSchema>;
/** Their fields, by kind and type: which of ours each fills (the index). */
export const EXTERNAL_KINDS = {
  "http-json": {
    matters: { name: "name", fileNumber: "fileNumber", clients: "clientIds" },
    clients: { name: "name", clientNumber: "clientNumber" },
  },
} as const satisfies Record<BackOfficeExternal["kind"], Record<BackOfficeExternalType, Readonly<Record<string, keyof ExternalItem>>>>;
/** A connector answers two calls: a page of one type's records (searched, or changed since), and one record with its details. */
export interface ExternalConnector {
  search(input: { type: BackOfficeExternalType; query?: string; changedSince?: string; cursor?: string; limit: number }): Promise<ExternalPage>;
  /** null: they do not have it (404). */
  get(input: { type: BackOfficeExternalType; id: string }): Promise<ExternalDetails | null>;
}
/** Why a call to the source failed: the only thing status and errors say about it. */
export type ExternalProblem = "unreachable" | "refused" | "invalid_answer" | "too_large" | "address" | "timeout" | "removals_held";
const externalMapping = (object: Pick<BackOfficeObject, "id" | "external">): Readonly<Record<string, keyof ExternalItem>> | undefined =>
  object.external && own<Readonly<Record<string, keyof ExternalItem>>>(EXTERNAL_KINDS[object.external.kind], object.id);
/** Our fields the source fills: those its kind maps, a relation only to a type from the same source. */
export function backOfficeExternalFields(model: Pick<BackOfficeModel, "objects">, object: Pick<BackOfficeObject, "id" | "fields" | "external">): string[] {
  const mapping = externalMapping(object);
  return object.fields.filter(field => mapping && Object.hasOwn(mapping, field.id) &&
    (field.type !== "relation" || model.objects.find(other => other.id === field.target)?.external?.key === object.external?.key)).map(field => field.id);
}
/** The index values of one of their records; `idOf` gives our ids of their ids of a type. */
export function externalIndexValues(model: Pick<BackOfficeModel, "objects">, object: Pick<BackOfficeObject, "id" | "fields" | "external">, item: ExternalItem,
  idOf: (objectId: string, ids: readonly string[]) => string[]): Record<string, BackOfficeValue> {
  const mapping = externalMapping(object), sourced = backOfficeExternalFields(model, object);
  return Object.fromEntries(object.fields.filter(field => sourced.includes(field.id)).map(field => {
    const theirs = mapping && own(mapping, field.id), value = theirs && item[theirs];
    return [field.id, field.type === "relation" ? idOf(field.target ?? "", Array.isArray(value) ? value : []) : typeof value === "string" ? value : null];
  }));
}
/** A record's `sourceId` while it comes from another system. */
export const externalSource = (key: string, externalId: string) => `external:${key}:${externalId}`;
const isExternalSource = (sourceId: string | null | undefined) => Boolean(sourceId?.startsWith("external:"));
/** Where a record of this type comes from: only while its marker names the type's current source. */
export function externalOf(object: Pick<BackOfficeObject, "id" | "external">, record: Pick<BackOfficeRecord, "objectId" | "sourceId">) {
  if (!object.external || record.objectId !== object.id) return null;
  const prefix = externalSource(object.external.key, "");
  return record.sourceId?.startsWith(prefix) && record.sourceId.length > prefix.length
    ? { key: object.external.key, externalId: record.sourceId.slice(prefix.length) } : null;
}
/**
 * Why a write by anyone but the source's own writer is refused (null: it is not): creating a
 * record of an external type, changing a field the source fills or archiving or restoring
 * one of its records, and setting, changing or clearing a source marker. Fields the firm
 * added, and records the type had before, stay the firm's.
 */
export function backOfficeExternalRefusal(model: Pick<BackOfficeModel, "objects">, object: Pick<BackOfficeObject, "id" | "label" | "plural" | "fields" | "external">,
  existing: Pick<BackOfficeRecord, "objectId" | "sourceId"> | null, change: { create: boolean; fields: readonly string[]; archive: boolean; sourceId?: string | null }): string | null {
  const system = object.external?.system, removed = `${object.plural} from ${system} are removed in ${system}.`;
  if (system && change.create) return `${object.plural} come from ${system}. Add the ${object.label.toLowerCase()} there; it appears here at the next update.`;
  if (change.sourceId !== undefined && (change.sourceId ?? null) !== (existing?.sourceId ?? null) && (isExternalSource(change.sourceId) || isExternalSource(existing?.sourceId)))
    return system ? removed : "Only records from another system carry this source ID.";
  if (!system || !existing || !externalOf(object, existing)) return null;
  const sourced = backOfficeExternalFields(model, object);
  const field = object.fields.find(item => sourced.includes(item.id) && change.fields.includes(item.id));
  if (field) return `${field.label} comes from ${system}. Change it there.`;
  return change.archive ? removed : null;
}
/** Whether a model change sets, changes or removes a type's `external`: only its own route does. */
export function externalChanged(previous: Pick<BackOfficeModel, "objects">, candidate: Pick<BackOfficeModel, "objects">) {
  const of = (model: Pick<BackOfficeModel, "objects">, id: string) => canonicalBackOfficeAudit(model.objects.find(object => object.id === id)?.external ?? null);
  return [...previous.objects, ...candidate.objects].some(object => of(previous, object.id) !== of(candidate, object.id));
}
export const BACK_OFFICE_EXTERNAL_CHANGE = "Connect or disconnect another system in the type's Settings.";
// Virtual fields. Their values are independent folderLinks, never a second list on the parent.
export const FolderFieldSchema = z.object({
  type: z.literal("folder").default("folder"),
  id: identifier, label: z.string().trim().min(1).max(120),
  multiple: z.boolean().default(true), visibility: z.enum(["inherited", "private"]).default("inherited"),
  automatic: z.boolean().default(false),
  storageId: z.string().min(1).max(500).refine(id => !/^(disk|project):/.test(id), "Choose a connected storage.").default("firm"),
  root: z.string().max(2048).refine(value => !value || (!/[\\\x00-\x1f\x7f]/.test(value) && !/^[a-z]:/i.test(value) &&
    value.split("/").every(part => Boolean(part) && part !== "." && part !== "..")), "Choose a path relative to the storage root.").default(""), pattern: z.string().trim().min(1).max(500).default("{name}"),
  layout: z.enum(["client-matter", "matter-client", "project-client-matter", "separate"]).default("separate"),
  requireMatter: z.boolean().default(false), requireClient: z.boolean().default(false),
});
export type FolderField = z.infer<typeof FolderFieldSchema>;
export const BackOfficeObjectSchema = z.object({
  folderFields: z.array(FolderFieldSchema).max(30).optional(),
  id: identifier,
  label: z.string().trim().min(1).max(120),
  plural: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
  icon: z.string().max(60).default("database"),
  protected: z.boolean().default(false),
  archived: z.boolean().default(false),
  fields: z.array(BackOfficeFieldSchema).min(1).max(100),
  quickCreateFields: z.array(identifier).max(100).optional(),
  accessRule: BackOfficeAccessRuleSchema.optional(),
  /** Matters only: a new matter gets its project record (backOfficeMatterProject). Absent: off. */
  createProjects: z.boolean().optional(),
  /** Matters or clients only: the records come from another system (BackOfficeExternalSchema). Absent: kept in LegalWork. */
  external: BackOfficeExternalSchema.optional(),
});
export const BackOfficeModelSchema = z.object({
  templateVersion: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  objects: z.array(BackOfficeObjectSchema).min(1).max(100),
});
export const BACK_OFFICE_FILE_LIMIT = 10 * 1024 * 1024;
export const BackOfficeFileSchema = z.object({
  id: z.string().uuid(),
  recordId: z.string().uuid(),
  fieldId: identifier,
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\\u0000-\u001f]+$/),
  size: z.number().int().min(1).max(BACK_OFFICE_FILE_LIMIT),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  contentType: z.enum([
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "application/octet-stream",
  ]),
});
export const BackOfficeFilesSchema = z.array(BackOfficeFileSchema).max(20);
export type BackOfficeFile = z.infer<typeof BackOfficeFileSchema>;

export function isOrderedListField(type: BackOfficeField["type"]) {
  return type === "textList" || type === "linkList";
}

export function hasOrderedListFields(model: BackOfficeModel) {
  return model.objects.some(object => object.fields.some(field => isOrderedListField(field.type)));
}

const listText = z.string().max(200).regex(/\S/);
export const BackOfficeTextListSchema = z.array(listText).max(1000);
export const BackOfficeWebLinkSchema = z.strictObject({
  label: listText,
  url: z.url({ protocol: /^https?$/ }).max(2048).regex(/^https?:\/\//i),
});
export const BackOfficeLinkListSchema = z.array(BackOfficeWebLinkSchema).max(100);
export type BackOfficeWebLink = z.infer<typeof BackOfficeWebLinkSchema>;

export const BackOfficeValueSchema = z.union([
  BackOfficeFilesSchema,
  BackOfficeLinkListSchema,
  z.string().max(16000),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(200)).max(1000),
  BackOfficeMoneySchema,
  z.null(),
]);
export const BackOfficeStoredRecordSchema = z.object({
  id: z.string().uuid(),
  objectId: identifier,
  values: z.record(identifier, BackOfficeValueSchema),
  sourceId: z.string().max(16000).nullable().optional(),
  revision: z.number().int().nonnegative(),
  schemaRevision: z.number().int().nonnegative(),
  access: z.enum(["org", "members"]).default("org"),
  members: z.array(z.string().min(1).max(200)).max(500).default([]),
  /** The source of `access` and `members`, which older versions read (absent: they are the sharing). */
  sharing: BackOfficeSharingSchema.optional(),
  ownerId: z.string().min(1).max(200),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  archivedAt: z.string().datetime().nullable(),
});
const storedTimeProject = z.object({
  timesheet: z.object({ entry: z.object({ projectId: z.string().optional(), workerId: z.string().optional() }) }),
});

/** A time entry's project and worker from its stored timesheet state, as `values.projectId` and `values.workerId` (no fields: never served). */
export function withStoredTimeProject<T extends z.infer<typeof BackOfficeStoredRecordSchema>>(record: T, value: unknown): T {
  if (record.objectId !== "timeEntries") return record;
  const managed = storedTimeProject.safeParse(value);
  if (!managed.success) return record;
  const { projectId, workerId } = managed.data.timesheet.entry;
  return projectId === undefined && workerId === undefined ? record
    : { ...record, values: { ...record.values, ...projectId === undefined ? {} : { projectId }, ...workerId === undefined ? {} : { workerId } } };
}

/** The caller's own time entry, as one without finance reads it: they own it and, where it names its worker (its time state's), work it. */
export function backOfficeOwnTimeEntry(record: Pick<z.infer<typeof BackOfficeStoredRecordSchema>, "ownerId" | "values">, userId: string) {
  const { workerId } = record.values;
  return record.ownerId === userId && (typeof workerId !== "string" || workerId === userId);
}

export function backOfficeProjectAllowed(
  record: Pick<z.infer<typeof BackOfficeStoredRecordSchema>, "objectId" | "values">,
  projectIds: ReadonlySet<string>,
) {
  const { projectId } = record.values;
  if (record.objectId === "projectLinks") return typeof projectId === "string" && projectIds.has(projectId);
  return record.objectId !== "timeEntries" || typeof projectId !== "string" || projectIds.has(projectId);
}

/** Which copies hold a record: the firm core, one project or one user (backOfficeRecordContainer). */
export const BackOfficeContainerSchema = z.union([
  z.literal("core"),
  z.string().regex(/^project:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  z.string().regex(/^user:.{1,200}$/),
]);
/** A script assigns each source row a stable UUID before submitting it. */
export const BackOfficeCreateBatchSchema = z.strictObject({
  directoryId: z.string().min(1),
  records: z.array(z.strictObject({
    id: BackOfficeStoredRecordSchema.shape.id,
    objectId: identifier,
    values: BackOfficeStoredRecordSchema.shape.values,
    access: z.enum(["org", "members"]).optional(),
    members: z.array(z.string().min(1).max(200)).max(500).optional(),
    sharing: BackOfficeSharingSchema.optional(),
  })).min(1).max(500),
});
export const BackOfficeRecordSchema = BackOfficeStoredRecordSchema.extend({
  fieldPreviews: z.array(z.object({
    id: identifier,
    label: BackOfficeFieldSchema.shape.label,
    visibility: BackOfficeFieldSchema.shape.visibility.unwrap(),
    value: z.string().max(512).nullable(),
  })).max(100).optional(),
  /** Set only by the firm's server on a record its owner erased; never accepted from a client. */
  erased: z.literal(true).optional(),
}).transform(
  (record) => {
    // Retire the preview template's provider-specific field without losing import identity.
    const { actaportId, ...values } = record.values;
    return {
      ...record,
      values,
      sourceId:
        record.sourceId === undefined && typeof actaportId === "string"
          ? actaportId
          : record.sourceId,
    };
  },
);
/** Opens the existing Back Office record sidebar from an agent citation. */
export function backOfficeRecordUrl(record: { objectId: string; id: string; archivedAt?: string | null }, archived = Boolean(record.archivedAt)) {
  return `legalwork://app/back-office/${encodeURIComponent(record.objectId)}?record=${encodeURIComponent(record.id)}${archived ? "&archived=true" : ""}`;
}

export const BackOfficeViewSchema = z
  .object({
    id: z.string().uuid(),
    objectId: identifier,
    name: z.string().trim().min(1).max(120),
    type: z.enum(["table", "kanban", "calendar", "list"]).default("table"),
    groupField: identifier.nullable().default(null),
    dateField: identifier.nullable().default(null),
    calendarMode: z.enum(["day", "week", "month"]).default("month"),
    icon: z
      .enum([
        "table",
        "kanban",
        "calendar",
        "list",
        "briefcase",
        "building",
        "users",
        "tag",
      ])
      .nullable()
      .default(null),
    archived: z.boolean().default(false),
    columns: z.array(identifier).max(100),
    widths: z.record(identifier, z.number().min(80).max(800)).default({}),
    query: z.string().max(500).default(""),
    filters: z.record(identifier, BackOfficeValueSchema).default({}),
    filterCriteria: BackOfficeFilterCriteriaSchema.nullable().optional(),
    sortField: identifier.default("name"),
    sortDirection: z.enum(["asc", "desc"]).default("asc"),
  })
  .transform((view) => ({
    ...view,
    columns: view.columns.filter((id) => id !== "actaportId"),
    widths: Object.fromEntries(
      Object.entries(view.widths).filter(([id]) => id !== "actaportId"),
    ),
    filters: Object.fromEntries(
      Object.entries(view.filters).filter(([id]) => id !== "actaportId"),
    ),
    sortField: view.sortField === "actaportId" ? "name" : view.sortField,
  }));
export type BackOfficeField = z.infer<typeof BackOfficeFieldSchema>;
export type BackOfficeObject = z.infer<typeof BackOfficeObjectSchema>;
export type BackOfficeModel = z.infer<typeof BackOfficeModelSchema>;
export type BackOfficeRecord = z.infer<typeof BackOfficeRecordSchema>;
export type BackOfficeValue = z.infer<typeof BackOfficeValueSchema>;
export type BackOfficeView = z.infer<typeof BackOfficeViewSchema>;
export type BackOfficeActor = {
  userId: string;
  principalKey?: string;
  replicaId?: string;
  agentId?: string;
  model: boolean;
  edit: boolean;
  finance: boolean;
  /** A firm admin (in `local`, the user): may change a type's access rule. Gives no access to records. */
  admin?: boolean;
};
/**
 * The agent of LegalWork a member's change was made through: the assistant's
 * Back Office tools (`back-office`), the Timekeeping chat (`timekeeping`) or a
 * LegalWork app (`app:<its id>`). The member stays the change's author; this
 * names the tool they used, in the signed history on every computer.
 */
export const BackOfficeAgentIdSchema = z.string().regex(/^(?:[a-z][a-z-]{0,39}|app:[a-z0-9][a-z0-9-]{1,62}[a-z0-9])$/);
export const BackOfficeChangeSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["record", "model", "view"]),
  baseRevision: z.number().int().nonnegative(),
  schemaRevision: z.number().int().nonnegative(),
  changedFields: z.array(identifier).max(100).optional(),
  changedMetadata: z.array(z.enum(["sourceId", "sharing", "archive"])).max(3).optional(),
  authorKey: z.string().min(1).max(300).optional(),
  /** Older servers drop it: the change then counts as the member's own. */
  agentId: BackOfficeAgentIdSchema.optional(),
  data: z.unknown(),
});
export const BackOfficeBucketHashes = z.array(z.string().regex(/^[a-f0-9]{64}$/)).length(16);


export const BackOfficePageRequestSchema = z.object({
  access: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  after: z.string().uuid().optional(),
  through: z.number().int().nonnegative().optional(),
});

export const BackOfficeSyncSchema = z.object({
  orderedListFields: z.literal(true).optional(),
  page: BackOfficePageRequestSchema.optional(),
  recordBuckets: BackOfficeBucketHashes.optional(),
  protocol: z.literal(BACK_OFFICE_PROTOCOL),
  changes: z.array(BackOfficeChangeSchema).max(100),
  cursor: z.number().int().nonnegative(),
});
export type BackOfficeChange = z.infer<typeof BackOfficeChangeSchema>;

function field(
  id: string,
  label: string,
  type: BackOfficeField["type"] = "text",
  extra: Partial<BackOfficeField> = {},
): BackOfficeField {
  return BackOfficeFieldSchema.parse({
    id,
    label,
    type,
    protected: true,
    ...extra,
  });
}
const relation = (
  id: string,
  label: string,
  target: string,
  multiple = false,
) => field(id, label, "relation", { target, multiple });
const selection = (id: string, label: string, options: string[]) =>
  field(id, label, "select", { options });
const money = (id: string, label: string) =>
  field(id, label, "currency", { visibility: "finance" });
function object(
  id: string,
  label: string,
  plural: string,
  icon: string,
  fields: BackOfficeField[],
  name = "Name",
): BackOfficeObject {
  return BackOfficeObjectSchema.parse({
    id,
    label,
    plural,
    icon,
    protected: true,
    fields: [field("name", name, "text", { required: true }), ...fields],
  });
}
/**
 * The closed choices of tasks and calendar entries: the Tasks screen and the calendar know
 * exactly these, so a model change keeps them as shipped (assertModelChange).
 */
const FIXED_OPTIONS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  tasks: {
    status: ["Open", "In progress", "Done", "Cancelled"],
    // Priority 0 to 4, in that order.
    priority: ["No priority", "Urgent", "High", "Medium", "Low"],
    origin: ["Desktop", "Intake"],
  },
  // The calendar's own values (event, deadline, …; active, …; manual, …) in this order, as users read them.
  calendarEntries: {
    kind: ["Event", "Deadline", "Journal", "Free/busy"],
    status: ["Active", "Completed", "Cancelled"],
    provenance: ["Manual", "Imported", "Calculated"],
  },
  // A Tabular Review's status (draft, running, complete, needs_review, cancelled, interrupted), as users read it.
  reviews: { status: ["Draft", "Running", "Complete", "Needs review", "Cancelled", "Interrupted"] },
  // Where a project's shared folder is: in the firm's Legal storage or in a cloud storage.
  folderConnections: { kind: ["Legal storage", "Cloud storage"] },
};
/** A table's entry for a type or field id (never one the prototype has: ids like `constructor` are valid). */
function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}
/** A Tabular Review's stored status and its option in FIXED_OPTIONS.reviews.status. */
const REVIEW_STATUS: Readonly<Record<string, string>> = {
  draft: "Draft", running: "Running", complete: "Complete", needs_review: "Needs review", cancelled: "Cancelled", interrupted: "Interrupted",
};
/** The option a review's stored status is shown as; an unknown status stays as it is. */
export const backOfficeReviewStatusLabel = (status: string) => own(REVIEW_STATUS, status) ?? status;
/** The stored status an option names; an unknown option stays as it is. */
export const backOfficeReviewStatusOf = (label: string) => Object.entries(REVIEW_STATUS).find(([, text]) => text === label)?.[0] ?? label;
const fixed = (objectId: string, id: string, label: string) => selection(id, label, [...FIXED_OPTIONS[objectId][id]]);
/** Text fields with a lower limit than every text value's. */
const TEXT_LIMITS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  tasks: { name: 500 },
  notes: { name: 255, body: 16_000, itemKey: 255 },
  reviews: { name: 180 },
  reviewRuns: { name: 180 },
  folderConnections: { name: 255 },
};
/** Text fields holding a calendar value (a day, a time with its offset, or a floating local time). */
const CALENDAR_VALUES: Readonly<Record<string, readonly string[]>> = { calendarEntries: ["start", "end"] };
/** Task fields only the firm writes: the intake details and the counts of notes and attachments. */
export const BACK_OFFICE_FIRM_ONLY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  tasks: ["intakeEndpointId", "intakeEndpointName", "assignmentNote", "workflowHubItemId", "workflowVersion", "cloudRunId", "noteCount", "attachmentCount"],
};
/** Calendar entry fields its iCal holds: a change of one carries the iCal (`ical` or `icalFile`) too. */
export const BACK_OFFICE_ICAL_FIELDS: readonly string[] = ["name", "description", "kind", "status", "start", "end", "day", "timeZone", "reminders"];
/** The firm-only fields a change of a record of `objectId` names (refused anywhere but at the firm). */
export const backOfficeFirmOnlyFields = (objectId: string, fields: readonly string[]) =>
  fields.filter(id => own(BACK_OFFICE_FIRM_ONLY_FIELDS, objectId)?.includes(id));
/** Task fields no Back Office edit changes: the firm's, the origin and the last run on a computer (the Tasks screen's). */
export const BACK_OFFICE_TASK_SCREEN_FIELDS: readonly string[] = [...(BACK_OFFICE_FIRM_ONLY_FIELDS.tasks ?? []), "origin", "lastLocalRunAt"];
/**
 * Calendar entry fields no Back Office edit changes: what the Calendar writes (its day, kind,
 * project, sources, calculation and iCal). Title, description, status, start, end, time zone,
 * assignee, tasks, reminders and the links are changed through the calendar store.
 */
export const BACK_OFFICE_CALENDAR_SCREEN_FIELDS: readonly string[] = ["kind", "day", "verified", "project", "attachmentPaths", "provenance",
  "provenanceSource", "overrideReason", "calculation", "uid", "ical", "icalFile"];
/**
 * A task's links to other records: its relation fields with several values (Matters, Clients,
 * People, Organisations and those a firm adds), not its assignee, project or tasks.
 */
export const backOfficeTaskLinkFields = (object: Pick<BackOfficeObject, "fields"> | undefined) =>
  object?.fields.filter(field => field.type === "relation" && field.multiple && field.target && !["assignee", "project", "tasks"].includes(field.id)) ?? [];
/** Whether a change of a calendar entry changes what its iCal holds without the iCal. */
export const backOfficeIcalMissing = (objectId: string, fields: readonly string[]) =>
  objectId === "calendarEntries" && fields.some(id => BACK_OFFICE_ICAL_FIELDS.includes(id)) && !fields.some(id => id === "ical" || id === "icalFile");
/** A record’s folder fields. An explicit configuration takes precedence over the built-in defaults. */
export function folderFields(object: Pick<BackOfficeObject, "id" | "folderFields">): FolderField[] {
  if (object.folderFields) return object.folderFields;
  if (!["matters", "clients", "projects"].includes(object.id)) return [];
  return [FolderFieldSchema.parse({ id: "folders", label: "Folders", automatic: object.id !== "projects",
    pattern: object.id === "matters" ? "{fileNumber} - {name}" : "{name}",
    layout: "client-matter", requireMatter: object.id === "projects", requireClient: object.id === "matters" })];
}
export const folderEntity = (id: string) => id === "folderLinks" || id === "folders";
export const folderParentRelation = (objectId: string, fieldId: string) => objectId === "folderLinks" && fieldId === "record";
// Authentication never travels with a locator. Device-only paths live in a local binding.
export const FolderLocatorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("legal-storage"), folderId: z.uuid() }).strict(),
  z.object({ kind: z.literal("storage"), storageId: z.string().min(1).max(500), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    path: z.string().max(4096), id: z.string().max(1024).optional(), namespace: z.string().max(2048).optional() }).strict(),
  z.object({ kind: z.literal("device"), device: z.string().min(1).max(200), key: z.uuid() }).strict(),
]);
export type FolderLocator = z.infer<typeof FolderLocatorSchema>;
export function parseFolderLocator(value: unknown): FolderLocator | null {
  if (typeof value !== "string") return null;
  try { return FolderLocatorSchema.parse(JSON.parse(value)); } catch { return null; }
}
export function folderWriteError(model: BackOfficeModel, id: string, values: BackOfficeRecord["values"], existing: BackOfficeRecord | null,
  actor: BackOfficeActor, parent: BackOfficeRecord | undefined, parentRole: BackOfficeAccessRole | null): string | undefined {
  if (model.templateVersion < 14 || !folderEntity(id)) return;
  if (id === "folders") {
    if (!parseFolderLocator(values.locator) || existing && existing.values.locator !== values.locator) return "Choose a valid folder. Storage references cannot be replaced.";
    return;
  }
  if (!parent || parent.archivedAt || !parentRole || isInternalBackOfficeObject(parent.objectId, model)) return "Choose an accessible record.";
  const object = model.objects.find(item => item.id === parent.objectId && !item.archived);
  if (!object || !folderFields(object).some(f => f.id === values.fieldId)) return "Choose a folder field on this record.";
  if (!z.uuid().safeParse(values.folder).success || !z.uuid().safeParse(values.connectionId).success ||
    typeof values.primary !== "boolean" || typeof values.position !== "number" || !Number.isSafeInteger(values.position) || values.position < 0 ||
    !["private", "inherited"].includes(String(values.visibility))) return "Invalid folder link.";
  if (existing && ["record", "fieldId", "connectionId", "folder"].some(key => existing.values[key] !== values[key])) return "A link stays on its record and folder.";
  if (existing && existing.ownerId !== actor.userId && existing.values.visibility !== values.visibility) return "Only the owner can change a link’s visibility.";
  if ((values.visibility !== "private" || existing?.values.visibility === "inherited") && !backOfficeRoleAllows(parentRole, "edit")) return "This record is shared with you to view only.";
}
/**
 * Template 10: tasks; 11: calendar entries; 12: notes, Tabular Reviews and their earlier runs; 13: folder connections.
 * All are a project's content (backOfficeRecordContainer).
 */
function contentObjects(templateVersion: number) {
  const links = () => [
    relation("assignee", "Assignee", "people"),
    relation("project", "Project", "projects"),
    relation("matters", "Matters", "matters", true),
    relation("clients", "Clients", "clients", true),
    relation("people", "People", "people", true),
    relation("companies", "Organisations", "companies", true),
  ];
  return [
    ...(templateVersion < 10 ? [] : [object("tasks", "Task", "Tasks", "check", [
      field("description", "Description"),
      fixed("tasks", "status", "Status"),
      fixed("tasks", "priority", "Priority"),
      field("dueDate", "Due", "datetime"),
      ...links(),
      field("tags", "Tags", "multiselect"),
      fixed("tasks", "origin", "Origin"),
      field("intakeEndpointId", "Intake endpoint ID"),
      field("intakeEndpointName", "Intake endpoint"),
      field("assignmentNote", "Assignment note"),
      field("workflowHubItemId", "Workflow item ID"),
      field("workflowVersion", "Workflow version", "number"),
      field("cloudRunId", "Cloud run ID"),
      field("lastLocalRunAt", "Last run on a computer", "datetime"),
      field("noteCount", "Notes", "number"),
      field("attachmentCount", "Attachments", "number"),
    ], "Title")]),
    ...(templateVersion < 11 ? [] : [object("calendarEntries", "Calendar entry", "Calendar entries", "calendar", [
      field("description", "Description"),
      fixed("calendarEntries", "kind", "Kind"),
      fixed("calendarEntries", "status", "Status"),
      // Text, not dates: an entry's floating local time (YYYY-MM-DDTHH:mm:ss) is no datetime.
      field("start", "Start"),
      field("end", "End"),
      // The start's day (a series: its first), for tables, filters and the calendar view.
      field("day", "Date", "date"),
      field("timeZone", "Time zone"),
      field("verified", "Verified", "boolean"),
      ...links(),
      relation("tasks", "Tasks", "tasks", true),
      field("reminders", "Reminders (minutes before)", "multiselect"),
      field("attachmentPaths", "Attachment paths"),
      fixed("calendarEntries", "provenance", "Provenance"),
      field("provenanceSource", "Source"),
      field("overrideReason", "Override reason"),
      field("calculation", "Calculation"),
      field("uid", "iCal UID"),
      // The entry's iCal: as text when it fits a value, else as a file.
      field("ical", "iCal"),
      field("icalFile", "iCal file", "file"),
    ], "Title")]),
    // A project's items: written by their screens from the files on a computer (bodies: BACK_OFFICE_BODY_FIELDS).
    ...(templateVersion < 12 ? [] : [
      object("notes", "Note", "Notes", "note", [
        // The text up to 16,000 characters, else as a file: exactly one is set (backOfficeItemShapeError).
        field("body", "Text"),
        field("bodyFile", "Text (long note)", "file"),
        relation("project", "Project", "projects"),
        field("itemKey", "File name"),
      ], "Title"),
      object("reviews", "Tabular Review", "Tabular Reviews", "table", [
        fixed("reviews", "status", "Status"),
        field("documentCount", "Documents", "number"),
        field("columnCount", "Questions", "number"),
        relation("project", "Project", "projects"),
        // The review's JSON as the firm keeps it, gzipped.
        field("reviewFile", "Review data", "file"),
        field("itemKey", "Key"),
      ]),
      object("reviewRuns", "Earlier run", "Earlier runs", "history", [
        relation("review", "Tabular Review", "reviews"),
        relation("project", "Project", "projects"),
        field("runFile", "Run data", "file"),
        field("itemKey", "Key"),
      ]),
    ]),
    // A folder the project shares with its people, by reference (backOfficeItemShapeError): never a folder on one computer.
    ...(templateVersion < 13 ? [] : [object("folderConnections", "Folder connection", "Folder connections", "folder", [
      relation("project", "Project", "projects"),
      fixed("folderConnections", "kind", "Kind"),
      field("position", "Position", "number"),
      // The Legal storage folder's id, or the cloud folder as JSON.
      field("legalStorageFolder", "Legal storage folder"),
      field("remote", "Cloud folder"),
      // Off: its owner's alone, on all their computers.
      field("shared", "Shared with the project's people", "boolean"),
      field("connectionId", "Connection ID"),
    ])]),
  ];
}
/** A project item type's built-in fields: written by its screens, never in Back Office (firm-added fields are). */
export const BACK_OFFICE_ITEM_SCREEN_FIELDS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(contentObjects(13)
  .filter(object => ["notes", "reviews", "reviewRuns", "folderConnections"].includes(object.id)).map(object => [object.id, object.fields.map(field => field.id)]));
/**
 * A project item's body and what is read from it: a refused change where both sides changed one keeps the
 * firm's value (field-merge.ts), so the computer merges the files instead.
 */
export const BACK_OFFICE_BODY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  notes: ["body", "bodyFile"],
  reviews: ["reviewFile", "name", "status", "documentCount", "columnCount"],
  reviewRuns: ["runFile"],
};
/** Fields for sync, the API and the agent only: never offered in Back Office's tables, choosers, panels or exports. */
export const BACK_OFFICE_PLUMBING_FIELDS: Readonly<Record<string, readonly string[]>> = {
  calendarEntries: ["ical", "icalFile", "uid", "attachmentPaths", "calculation"],
  notes: ["bodyFile", "itemKey"],
  reviews: ["reviewFile", "itemKey"],
};
/** The project templates' standard details (packages/types/src/project-templates.ts), by their ids there. */
const PROJECT_DETAIL_FIELDS: [string, string, BackOfficeField["type"], string?][] = [
  ["matter_number", "Matter reference", "text"],
  ["opposing_party", "Opposing party", "relation", "companies"],
  ["subject", "Matter subject", "text"],
  ["practice_area", "Practice area", "text"],
  ["responsible", "Responsible", "relation", "people"],
  ["opened_on", "Opened on", "date"],
  ["court", "Court / authority", "relation", "companies"],
  ["external_reference", "External reference", "text"],
  ["objective", "Objective", "text"],
  ["project_owner", "Project owner", "relation", "people"],
  ["department", "Department", "text"],
  ["target_date", "Target date", "date"],
  ["counterparty", "Counterparty", "relation", "companies"],
  ["contract_type", "Contract type", "text"],
  ["reference", "Reference", "text"],
  ["effective_date", "Effective date", "date"],
  ["renewal_date", "Renewal date", "date"],
  ["contract_value", "Contract value", "number"],
  ["currency", "Currency", "text"],
  ["research_question", "Research question", "text"],
  ["jurisdiction", "Jurisdiction", "text"],
  ["deliverable", "Deliverable", "text"],
];
/** The shipped model of a template version (the current one unless named). */
export function defaultBackOfficeModel(templateVersion = BACK_OFFICE_TEMPLATE): BackOfficeModel {
  const billing = () => [
    relation("matter", "Matter", "matters"),
    relation("client", "Client", "clients"),
  ];
  return {
    templateVersion,
    revision: 1,
    objects: [
      object("matters", "Matter", "Matters", "briefcase", [
        field("fileNumber", "File number"),
        relation("clients", "Clients", "clients", true),
        selection("status", "Status", [
          "Intake",
          "Active",
          "On hold",
          "Closed",
        ]),
        selection("practiceArea", "Practice area", [
          "Corporate / M&A",
          "Employment",
          "Commercial",
          "Disputes",
          "Privacy",
          "Real estate",
          "Other",
        ]),
        relation("leadLawyer", "Lead lawyer", "people"),
        field("openedOn", "Opened", "date"),
        relation("parentMatter", "Parent matter", "matters"),
        field("externalReference", "Alternative reference"),
        field("department", "Department"),
        money("claimValue", "Value in dispute"),
        field("subject", "Subject"),
        field("tags", "Tags", "multiselect"),
      ]),
      object("clients", "Client", "Clients", "clients", [
        field("clientNumber", "Client number"),
        relation("company", "Organisation", "companies"),
        relation("person", "Person", "people"),
        field("billingAddress", "Billing address"),
        field("billingEmail", "Billing email", "email"),
        field("buyerReference", "E-invoice buyer reference"),
      ]),
      object("people", "Person", "People", "person", [
        selection("personType", "Type", [...DEFAULT_INTERNAL_PERSON_TYPES, "External contact"]),
        field("active", "Active", "boolean"),
        field("email", "Email", "email"),
        field("phone", "Phone"),
        field("jobTitle", "Job title"),
        relation("company", "Organisation", "companies"),
        field("address", "Address"),
        field("city", "City"),
        field("salutation", "Salutation"),
        field("birthDate", "Birth date", "date"),
        field("nationality", "Nationality"),
        field("taxNumber", "Tax number", "text", { visibility: "finance" }),
      ]),
      object("companies", "Organisation", "Organisations", "building", [
        selection("organisationType", "Organisation type", ["Company", "Court", "Public authority", "Law firm", "Association / nonprofit", "Other"]),
        field("domain", "Domain name"),
        field("industry", "Industry"),
        field("registrationNumber", "Registration number"),
        field("legalForm", "Legal form"),
        field("email", "Email", "email"),
        field("phone", "Phone"),
        field("address", "Address"),
        field("city", "City"),
        field("vatId", "VAT ID", "text", { visibility: "finance" }),
        relation("contact", "Primary contact", "people"),
      ]),
      object("parties", "Matter party", "Matter parties", "link", [
        relation("matter", "Matter", "matters"),
        selection("role", "Role", [
          "Client",
          "Billing recipient",
          "Counterparty",
          "Counsel",
          "Court",
          "Insurer",
          "Contact",
          "Other",
        ]),
        relation("person", "Person", "people"),
        relation("company", "Organisation", "companies"),
        relation("client", "Client account", "clients"),
        field("reference", "Party reference"),
        field("subrole", "Subrole"),
      ]),
      // Template 9: every project is a record (docs/back-office.md, "Project records"). The
      // unprotected fields give the built-in project templates' details a home; firms may change them.
      ...(templateVersion < 9 ? [] : [object("projects", "Project", "Projects", "folder", [
        relation("matters", "Matters", "matters", true),
        relation("clients", "Clients", "clients", true),
        selection("projectType", "Project type", ["Legal Matter", "Internal Project", "Contract & Deal", "Research & Analysis"]),
        ...PROJECT_DETAIL_FIELDS.map(([id, label, type, target]) => field(id, label, type, { protected: false, ...(target ? { target, multiple: true } : {}) })),
      ])]),
      ...contentObjects(templateVersion),
      ...(templateVersion < 14 ? [] : [
        { ...object("folders", "Folder", "Folders", "folder", [field("locator", "Storage reference")]),
          accessRule: BackOfficeAccessRuleSchema.parse({ newRecords: "linked", follow: { objectId: "folderLinks", fieldId: "folder" } }) },
        { ...object("folderLinks", "Folder link", "Folder links", "folder", [
          relation("folder", "Folder", "folders"), relation("record", "Record", "anyRecord"),
          field("fieldId", "Folder field"), field("position", "Position", "number"), field("primary", "Primary", "boolean"),
          selection("visibility", "Visibility", ["inherited", "private"]), field("connectionId", "Connection ID"),
        ]), accessRule: BackOfficeAccessRuleSchema.parse({ newRecords: "linked", follow: { fieldId: "record" } }) },
      ]),
      object("projectLinks", "Project link", "Project links", "folder", [
        field("projectId", "Project ID", "text", { required: true }),
        relation("matter", "Matter", "matters"),
      ]),
      object("feeAgreements", "Fee agreement", "Fee agreements", "receipt", [
        ...billing(),
        field("signedAgreement", "Signed agreement", "file"),
        selection("basis", "Fee basis", [
          "Hourly",
          "Flat fee",
          "Flat fee with included time",
          "RVG",
        ]),
        money("hourlyRate", "Hourly rate"),
        money("flatFee", "Flat fee"),
        field("includedMinutes", "Included minutes", "number"),
        field("incrementMinutes", "Billing increment (min)", "number"),
        field("terms", "Terms"),
      ]),
      object("timeEntries", "Time entry", "Time entries", "clock", [
        ...billing(),
        relation("timekeeper", "Timekeeper", "people"),
        field("serviceDate", "Service date", "date"),
        field("startedAt", "Started at", "datetime"),
        field("endedAt", "Ended at", "datetime"),
        field("recordedMinutes", "Recorded minutes", "number"),
        field("billableMinutes", "Billable minutes", "number"),
        money("hourlyRate", "Hourly rate"),
        field("privateNote", "Private work note", "text", {
          visibility: "private",
        }),
        field("billingNarrative", "Billing narrative"),
        selection("status", "Status", [
          "Draft",
          "Submitted",
          "Approved",
          "Invoiced",
          "Written off",
        ]),
        relation("invoice", "Invoice", "invoices"),
      ]),
      object("billingItems", "Billing item", "Billing items", "receipt", [
        ...billing(),
        selection("kind", "Item type", [
          "Flat fee",
          "RVG",
          "Own expense",
          "Third-party expense",
        ]),
        field("serviceDate", "Service date", "date"),
        field("description", "Description"),
        field("quantity", "Quantity", "number"),
        money("netAmount", "Net amount"),
        field("vatPercent", "VAT (%)", "number"),
        relation("invoice", "Invoice", "invoices"),
      ]),
      object("invoices", "Invoice", "Invoices", "receipt", [
        ...billing(),
        field("invoiceFile", "Invoice PDF", "file"),
        field("invoiceNumber", "Invoice number"),
        selection("status", "Status", [
          "Draft",
          "Issued",
          "Part paid",
          "Paid",
          "Cancelled",
          "Credited",
        ]),
        field("issuedOn", "Issue date", "date"),
        field("dueOn", "Due date", "date"),
        money("netTotal", "Net total"),
        money("grossTotal", "Gross total"),
        money("outstanding", "Outstanding"),
        relation("originalInvoice", "Original invoice", "invoices"),
      ]),
    ],
  };
}

/** The built-in types templates 9 and later brought, by the template that brought each. */
export const BACK_OFFICE_BUILT_IN_SINCE: Readonly<Record<string, number>> = {
  projects: 9, tasks: 10, calendarEntries: 11, notes: 12, reviews: 12, reviewRuns: 12, folderConnections: 13, folders: 14, folderLinks: 14,
};
/**
 * A type the firm made under the id of a built-in type a later template brings: the first such
 * type up to `upTo`, and the template it holds back (upgradeBackOfficeModel stops before it).
 */
export function backOfficeModelBlock(model: Pick<BackOfficeModel, "templateVersion" | "objects">, upTo = BACK_OFFICE_TEMPLATE) {
  const blocking = model.objects.map(object => ({ object, since: own(BACK_OFFICE_BUILT_IN_SINCE, object.id) ?? 0 }))
    .filter(({ since }) => since > model.templateVersion && since <= upTo).sort((a, b) => a.since - b.since)[0];
  return blocking ? { objectId: blocking.object.id, label: blocking.object.label, plural: blocking.object.plural, templateVersion: blocking.since } : null;
}
/** Every type of the directory's own under the id of a built-in type a template after its own and up to `upTo` brings, archived ones too. */
export const ownTypesUnderBuiltInIds = (model: Pick<BackOfficeModel, "templateVersion" | "objects">, upTo = BACK_OFFICE_TEMPLATE) =>
  model.objects.filter(object => { const since = own(BACK_OFFICE_BUILT_IN_SINCE, object.id) ?? 0; return since > model.templateVersion && since <= upTo; });
/** The model with these types under new ids (old id → new id): the types, the relations to them and the rules that follow them. */
export function renameBackOfficeObjects(model: BackOfficeModel, renames: Readonly<Record<string, string>>): BackOfficeModel {
  const to = (id: string) => own(renames, id) ?? id;
  return { ...model, revision: model.revision + 1, objects: model.objects.map(object => ({ ...object, id: to(object.id),
    fields: object.fields.map(field => field.target === undefined ? field : { ...field, target: to(field.target) }),
    ...object.accessRule?.follow?.objectId ? { accessRule: { ...object.accessRule, follow: { ...object.accessRule.follow, objectId: to(object.accessRule.follow.objectId) } } } : {} })) };
}
/** The model's built-in type of this id: there, not archived, and not a firm's own type made before its template. */
export const builtInBackOfficeObject = (model: Pick<BackOfficeModel, "templateVersion" | "objects">, objectId: string) =>
  model.templateVersion >= (own(BACK_OFFICE_BUILT_IN_SINCE, objectId) ?? 0) ? model.objects.find(object => object.id === objectId && !object.archived) : undefined;
/**
 * How a type's changes are kept (docs/back-office.md, "History"): `signed` in the signed history,
 * `versions` as plain versions after its records' release, `none` not at all. Every other type,
 * also every type a firm made (a firm's own type under one of these ids too), is `signed`.
 * The SQL of both sides holds the same list (firm: back_office_history_mode, migrations/0014).
 */
export const BACK_OFFICE_HISTORY = {
  projects: "versions", tasks: "versions", calendarEntries: "versions", notes: "versions", reviews: "versions",
  folderConnections: "versions", reviewRuns: "none",
} as const;
export type BackOfficeHistoryMode = "signed" | "versions" | "none";
/** The history mode of a type in this model: its entry in BACK_OFFICE_HISTORY when the model is at its template and has it (archived too: then it is the built-in type), else `signed`. */
export const backOfficeHistoryMode = (model: Pick<BackOfficeModel, "templateVersion" | "objects">, objectId: string): BackOfficeHistoryMode =>
  (model.templateVersion >= (own(BACK_OFFICE_BUILT_IN_SINCE, objectId) ?? 0) && model.objects.some(object => object.id === objectId)
    && own<BackOfficeHistoryMode>(BACK_OFFICE_HISTORY, objectId)) || "signed";
/** The signed actions of history modes: a record's release from signed history, a released record's access change, an erase. */
export const BACK_OFFICE_HISTORY_ACTIONS = { release: "history.release", access: "access.change", erase: "record.erase" } as const;
/** The firm's answer to any write to an erased record, or a create under its id: the record stays erased. */
export const BACK_OFFICE_ERASED = "This item was erased.";
/**
 * Whether a record is private, so its owner may erase it: of a plain type (not `signed`), and nobody but its
 * owner reads it now. A project's content follows its project while `projectShared` (the project's switch at
 * the firm; a folder connection also only while `shared`); any other record by its own sharing.
 */
export function backOfficePrivateRecord(record: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "ownerId" | "access" | "members" | "sharing">,
  model: Pick<BackOfficeModel, "templateVersion" | "objects">, projectShared: boolean) {
  if (backOfficeHistoryMode(model, record.objectId) === "signed") return false;
  if (backOfficeRecordContainer(record).startsWith("user:")) return true;
  const sharing = backOfficeSharingFromProject(record)
    ? { entries: [], follows: projectShared && (record.objectId !== "folderConnections" || record.values.shared === true) }
    : backOfficeSharing(record);
  return !sharing.follows && sharing.entries.every(entry => entry.kind === "user" && entry.id === record.ownerId);
}
/** The values an erased record keeps: where it is and the ids that place it, nothing of its content (not a project item's key: a note's is its title). */
const ERASE_KEEPS: Readonly<Record<string, readonly string[]>> = {
  tasks: ["project"], calendarEntries: ["project"], notes: ["project"], reviews: ["project"],
  reviewRuns: ["project", "review"], folderConnections: ["project", "kind", "connectionId", "position"],
};
/** An erased record: its content gone, named "Erased", archived (`at`), as every copy keeps it. */
export function backOfficeErasedRecord<T extends Pick<BackOfficeRecord, "objectId" | "values" | "revision" | "updatedAt" | "archivedAt">>(record: T, at: string): T {
  const kept = Object.entries(record.values).filter(([id]) => own(ERASE_KEEPS, record.objectId)?.includes(id));
  return { ...record, values: { ...Object.fromEntries(kept), name: "Erased" }, revision: record.revision + 1, updatedAt: at, archivedAt: at };
}

export function assertModelChange(
  previous: BackOfficeModel,
  candidate: BackOfficeModel,
): void {
  const ids = candidate.objects.map((object) => object.id);
  if (new Set(ids).size !== ids.length)
    throw new Error("Object IDs must be unique.");
  // A new type may not take the id of a built-in type: that arrives only with an upgrade to its template.
  const upgrade = candidate.templateVersion > previous.templateVersion;
  const reserved = defaultBackOfficeModel().objects.find(core => ids.includes(core.id) && !previous.objects.some(object => object.id === core.id)
    && !(upgrade && candidate.templateVersion >= (own(BACK_OFFICE_BUILT_IN_SINCE, core.id) ?? 0)));
  if (reserved) throw new Error(`LegalWork keeps the ID “${reserved.id}” for its own ${reserved.plural}. Choose another ID for this object.`);
  for (const original of previous.objects.filter(
    (object) => object.protected,
  )) {
    const next = candidate.objects.find((object) => object.id === original.id);
    if (!next || !next.protected || next.archived)
      throw new Error(`${original.plural} is part of the protected model.`);
    for (const originalField of original.fields.filter(
      (field) => field.protected,
    )) {
      const nextField = next.fields.find(
        (field) => field.id === originalField.id,
      );
      if (
        !nextField ||
        !nextField.protected ||
        ["type", "target", "multiple", "required", "visibility"].some(
          (key) =>
            Reflect.get(nextField, key) !== Reflect.get(originalField, key),
        )
      )
        throw new Error(
          `${originalField.label} has a protected type and relationship.`,
        );
      if (
        originalField.options.some(
          (option) => !nextField.options.includes(option),
        )
      )
        throw new Error("Protected options cannot be removed.");
    }
  }
  for (const object of candidate.objects) {
    if (object.quickCreateFields && (new Set(object.quickCreateFields).size !== object.quickCreateFields.length
      || object.quickCreateFields.some(id => !object.fields.some(field => field.id === id))))
      throw new Error("Quick-create fields must reference distinct fields on the object.");
    if (
      new Set(object.fields.map((field) => field.id)).size !==
      object.fields.length
    )
      throw new Error("Field IDs must be unique.");
    if (
      !object.fields.some(
        (field) =>
          field.id === "name" && field.type === "text" && field.required,
      )
    )
      throw new Error("Every object needs a text Name field.");
    if (object.folderFields && (new Set([...object.fields, ...object.folderFields].map(item => item.id)).size !== object.fields.length + object.folderFields.length))
      throw new Error("Folder fields must have distinct IDs.");
    if (candidate.templateVersion >= 14 && folderEntity(object.id)) {
      const expected = defaultBackOfficeModel().objects.find(item => item.id === object.id);
      if (canonicalBackOfficeAudit(object.accessRule ?? null) !== canonicalBackOfficeAudit(expected?.accessRule ?? null))
        throw new Error("Folder access is derived from its links.");
    }
    if (object.createProjects && object.id !== "matters") throw new Error("Only matters create a project with every new record.");
    if (object.external && !externalMapping(object)) throw new Error("Only matters and clients can come from another system.");
    if (object.external && backOfficeAccessRule(object).newRecords === "creator")
      throw new Error(`Records from another system have no creator in LegalWork. Choose who sees new ${object.plural.toLowerCase()} first.`);
    const follow = object.accessRule?.follow;
    if (object.accessRule?.newRecords === "linked" && !follow) throw new Error(`${object.plural} follow linked records: name the relation.`);
    if (follow && !(follow.objectId ? candidate.objects.find(other => other.id === follow.objectId) : object)?.fields.some(field =>
      field.id === follow.fieldId && field.type === "relation" && (!follow.objectId || field.target === object.id)))
      throw new Error(`${object.plural} follow a relation that does not link them.`);
    for (const field of object.fields) {
      const shipped = object.protected && field.protected ? own(own(FIXED_OPTIONS, object.id) ?? {}, field.id) : undefined;
      if (shipped && field.options.join("\n") !== shipped.join("\n")) throw new Error(`${field.label} keeps its shipped options.`);
      if (isOrderedListField(field.type) && (field.multiple || field.target || field.options.length))
        throw new Error("Ordered list fields do not take predefined options or relationship settings.");
      if (field.type === "relation" && !ids.includes(field.target ?? "") && !(candidate.templateVersion >= 14 && folderParentRelation(object.id, field.id) && field.target === "anyRecord"))
        throw new Error(`${field.label} needs an existing target object.`);
    }
  }
}

export function validateBackOfficeValues(
  object: BackOfficeObject,
  values: Record<string, BackOfficeValue>,
): void {
  for (const [id, value] of Object.entries(values)) {
    const field = object.fields.find((field) => field.id === id);
    if (!field) throw new Error(`Unknown field ${id}. Refresh the data model.`);
    if (value === null) continue;
    if (isOrderedListField(field.type)) {
      const schema = field.type === "textList" ? BackOfficeTextListSchema : BackOfficeLinkListSchema;
      if (!schema.safeParse(value).success) throw new Error(
        field.type === "textList" ? "Enter one non-empty text item per row." : "Enter a label and an HTTP or HTTPS URL for each link.",
      );
      continue;
    }
    if (value === "") continue;
    if (field.type === "file") {
      const files = BackOfficeFilesSchema.safeParse(value);
      if (
        !files.success ||
        (!field.multiple && files.data.length > 1) ||
        new Set(files.data.map((file) => file.id)).size !== files.data.length
      )
        throw new Error(
          `Choose ${field.multiple ? "valid files" : "one file"} for ${field.label}.`,
        );
      continue;
    }
    const valid =
      field.type === "currency"
        ? typeof value === "object" &&
          !Array.isArray(value) &&
          "amountMinor" in value
        : field.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : field.type === "boolean"
            ? typeof value === "boolean"
            : field.type === "relation"
              ? field.multiple
                ? Array.isArray(value) &&
                  value.every((item) => typeof item === "string")
                : typeof value === "string"
              : field.type === "multiselect"
                ? Array.isArray(value) &&
                  value.every((item) => typeof item === "string")
                : typeof value === "string";
    if (!valid) throw new Error(`Check the value of ${field.label}.`);
    const limit = field.protected ? own(own(TEXT_LIMITS, object.id) ?? {}, field.id) : undefined;
    if (limit && typeof value === "string" && value.length > limit) throw new Error(`${field.label} takes at most ${limit} characters.`);
    if (field.protected && own(CALENDAR_VALUES, object.id)?.includes(field.id) && !CalendarValueSchema.safeParse(value).success)
      throw new Error(`Use a date, or a date and time, for ${field.label}.`);
    if (
      field.type === "select" &&
      typeof value === "string" &&
      !field.options.includes(value)
    )
      throw new Error(`Choose an existing ${field.label} option.`);
    if (
      field.type === "currency" &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !BackOfficeMoneySchema.safeParse(value).success
    )
      throw new Error("Use a valid currency and an amount in minor units.");
    if (
      field.type === "email" &&
      typeof value === "string" &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
    )
      throw new Error("Enter a valid email address.");
    if (
      field.type === "date" &&
      typeof value === "string" &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value)
    )
      throw new Error("Use YYYY-MM-DD for dates.");
  }
  for (const [id, value] of Object.entries(values)) {
    const field = object.fields.find((field) => field.id === id);
    if (
      field?.type === "datetime" &&
      typeof value === "string" &&
      value &&
      !Number.isFinite(Date.parse(value))
    )
      throw new Error("Use a valid date and time.");
    if (
      field?.type === "multiselect" &&
      field.options.length &&
      Array.isArray(value) &&
      value.some(
        (item) => typeof item !== "string" || !field.options.includes(item),
      )
    )
      throw new Error(`Choose existing ${field.label} options.`);
  }
  for (const field of object.fields.filter((field) => field.required)) {
    const value = values[field.id];
    if (
      values[field.id] === undefined ||
      values[field.id] === null ||
      (typeof values[field.id] === "string" &&
        !String(values[field.id]).trim()) ||
      (Array.isArray(value) && value.length === 0)
    )
      throw new Error(`${field.label} is required.`);
  }
}

export type BackOfficeAccessRole = z.infer<typeof BackOfficeAccessRoleSchema>;
export type BackOfficeAccessEntry = z.infer<typeof BackOfficeAccessEntrySchema>;
export type BackOfficeSharing = z.infer<typeof BackOfficeSharingSchema>;
export type BackOfficeAccessRule = z.infer<typeof BackOfficeAccessRuleSchema>;
type SharedRecord = Pick<BackOfficeRecord, "objectId" | "ownerId" | "access" | "members" | "sharing">;
/** Where access follows linked records, how many links deep (a project's matters' clients…). */
export const BACK_OFFICE_FOLLOW_DEPTH = 3;
const ROLE_RANK: Record<BackOfficeAccessRole, number> = { view: 1, edit: 2, manage: 3 };
export function backOfficeRoleAllows(role: BackOfficeAccessRole | null, needed: BackOfficeAccessRole) {
  return role !== null && ROLE_RANK[role] >= ROLE_RANK[needed];
}
/** Who may change a record's sharing: who manages it, or a firm admin who can read it. */
export const backOfficeMayShare = (role: BackOfficeAccessRole | null, admin: boolean) => role !== null && (role === "manage" || admin);
const higher = (a: BackOfficeAccessRole | null, b: BackOfficeAccessRole | null) => (b && !backOfficeRoleAllows(a, b) ? b : a);
/** The record ids a relation value names. */
export const backOfficeRelationIds = (value: unknown) => (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string");
const relationIds = backOfficeRelationIds;

/** A type's rule. Without one, today's: projects are their creator's (following their matters when asked), the rest everyone's. */
/**
 * Whether the actor may add `target` to `fieldId` of a record of `objectId` (beside reading it).
 * A target that follows the records naming it there opens to their people, so adding it
 * takes `edit` on it; a link already there (`before`) may stay or go.
 */
export function backOfficeMayLink(model: BackOfficeModel, objectId: string, fieldId: string, target: BackOfficeRecord, before: unknown, role: () => BackOfficeAccessRole | null) {
  if (model.templateVersion >= 14 && objectId === "folderLinks" && fieldId === "folder") return true;
  const object = model.objects.find(item => item.id === target.objectId);
  const follow = object && backOfficeAccessRule(object).follow;
  return !(follow?.objectId === objectId && follow.fieldId === fieldId && backOfficeSharing(target).follows) ||
    relationIds(before).includes(target.id) || backOfficeRoleAllows(role(), "edit");
}
export function backOfficeAccessRule(object: Pick<BackOfficeObject, "id" | "accessRule">): BackOfficeAccessRule {
  // A project's content always follows its project (backOfficeContentSharing); its rule decides only what a record without one gets.
  const project = own(PROJECT_CONTENT, object.id);
  if (project !== undefined) return { newRecords: object.accessRule?.newRecords ?? (object.id === "tasks" ? "everyone" : "creator"), follow: { fieldId: project } };
  return object.accessRule ?? (object.id === "projects" ? { newRecords: "creator", follow: { fieldId: "matters" } } : { newRecords: "everyone" });
}
/** What a new record of this type is shared with. */
export function backOfficeNewSharing(object: Pick<BackOfficeObject, "id" | "accessRule">): BackOfficeSharing {
  const { newRecords } = backOfficeAccessRule(object);
  return { entries: newRecords === "everyone" ? [{ kind: "firm", role: "edit" }] : [], follows: newRecords === "linked" };
}
/** A record's sharing: its own, or what `access` and `members` say (each may edit, as they always could). */
export function backOfficeSharing(record: Pick<BackOfficeRecord, "access" | "members" | "sharing">): BackOfficeSharing {
  if (record.sharing) return record.sharing;
  const firm: BackOfficeAccessEntry[] = record.access === "org" ? [{ kind: "firm", role: "edit" }] : [];
  return { entries: [...firm, ...[...new Set(record.members)].map((id): BackOfficeAccessEntry => ({ kind: "user", id, role: "edit" }))], follows: false };
}
/** The record with this sharing, and `access` and `members` as older versions read it from it. */
export function withBackOfficeSharing<T extends Pick<BackOfficeRecord, "access" | "members" | "sharing">>(record: T, sharing: BackOfficeSharing): T {
  return { ...record, sharing, access: sharing.entries.some(entry => entry.kind === "firm") ? "org" : "members",
    members: sharing.entries.flatMap(entry => (entry.kind === "user" ? [entry.id] : [])) };
}
export function sameBackOfficeSharing(a: BackOfficeSharing, b: BackOfficeSharing) {
  return canonicalBackOfficeAudit(a) === canonicalBackOfficeAudit(b);
}
/** Billing records are for billing members; a time entry, without billing, for its owner. */
function billingReadable(record: Pick<BackOfficeRecord, "objectId" | "ownerId">, actor: BackOfficeActor) {
  if (["feeAgreements", "billingItems", "invoices"].includes(record.objectId) && !actor.finance) return false;
  return record.objectId !== "timeEntries" || actor.finance || record.ownerId === actor.userId;
}
/** The role a record's owner and entries give (groups match nobody yet). Firm admins get none for being admins. */
function directRole(record: SharedRecord, actor: BackOfficeActor): BackOfficeAccessRole | null {
  let role: BackOfficeAccessRole | null = record.ownerId === actor.userId ? "manage" : null;
  for (const entry of backOfficeSharing(record).entries)
    if (entry.kind === "firm" || (entry.kind === "user" && entry.id === actor.userId)) role = higher(role, entry.role);
  return role;
}
export function visibleBackOfficeRecord(record: SharedRecord, actor: BackOfficeActor): boolean {
  return billingReadable(record, actor) && directRole(record, actor) !== null;
}
/** The records access is decided with: by id, and those of a type whose relation names a record. */
export type BackOfficeAccessLookup = {
  record(id: string): BackOfficeRecord | undefined;
  linking(objectId: string, fieldId: string, id: string): readonly BackOfficeRecord[];
};
/** For a lookup over records at hand. */
export function backOfficeRecordLinks(record: Pick<BackOfficeRecord, "objectId" | "values">, objectId: string, fieldId: string, id: string) {
  return record.objectId === objectId && relationIds(record.values[fieldId]).includes(id);
}
/**
 * An actor's role on a record (null: they cannot read it). The owner manages; each
 * entry gives its role. A record that follows (its type's rule names the relation)
 * is also open to whoever can read one of the records it follows, with their role
 * there, at most `edit`. A record whose `matter` names a matter the actor cannot
 * read is not readable, whatever it says itself.
 */
export function backOfficeRecordRole(
  record: BackOfficeRecord,
  actor: BackOfficeActor,
  model: Pick<BackOfficeModel, "objects">,
  lookup: BackOfficeAccessLookup,
  path: ReadonlySet<string> = new Set(),
): BackOfficeAccessRole | null {
  if (!billingReadable(record, actor)) return null;
  const deep = path.size >= BACK_OFFICE_FOLLOW_DEPTH, inner = new Set(path).add(record.id);
  if (record.objectId === "folderLinks" && model.objects.some(o => o.id === "folderLinks" && o.protected && o.fields.some(f => f.target === "anyRecord"))) {
    if (deep || typeof record.values.record !== "string" || inner.has(record.values.record)) return null;
    const parent = lookup.record(record.values.record);
    if (!parent || folderEntity(parent.objectId)) return null;
    const role = backOfficeRecordRole(parent, actor, model, lookup, inner);
    if (!role) return null;
    if (record.values.visibility === "private") return record.ownerId === actor.userId ? "manage" : null;
    return record.ownerId === actor.userId && role !== "view" ? "manage" : role === "manage" ? "edit" : role;
  }
  const matter = record.values.matter;
  if (typeof matter === "string" && matter !== record.id) {
    const parent = lookup.record(matter);
    if (!parent || !(deep || inner.has(parent.id) ? visibleBackOfficeRecord(parent, actor) : backOfficeRecordRole(parent, actor, model, lookup, inner)))
      return null;
  }
  let role = directRole(record, actor);
  const object = !deep && backOfficeSharing(record).follows ? model.objects.find(item => item.id === record.objectId) : undefined;
  const relation = object && backOfficeAccessRule(object).follow;
  if (relation && !backOfficeRoleAllows(role, "edit")) {
    const followed = relation.objectId ? lookup.linking(relation.objectId, relation.fieldId, record.id)
      : relationIds(record.values[relation.fieldId]).flatMap(id => lookup.record(id) ?? []);
    for (const other of followed) {
      if (inner.has(other.id) || (record.objectId === "folders" && other.objectId === "folderLinks" && other.archivedAt)) continue;
      const theirs = backOfficeRecordRole(other, actor, model, lookup, inner);
      role = higher(role, theirs === "manage" ? "edit" : theirs);
    }
  }
  return role;
}
/** Older versions drop the rules (and `createProjects`, `external`) when they save the model: a type they leave without one keeps its own. */
export function withKnownAccessRules(previous: BackOfficeModel, candidate: BackOfficeModel): BackOfficeModel {
  return { ...candidate, objects: candidate.objects.map(object => {
    const before = previous.objects.find(item => item.id === object.id);
    const accessRule = object.accessRule ?? before?.accessRule, createProjects = object.createProjects ?? before?.createProjects;
    const external = object.external ?? before?.external;
    if (!object.folderFields && before?.folderFields) object = { ...object, folderFields: before.folderFields };
    return { ...object, ...(accessRule ? { accessRule } : {}), ...(createProjects === undefined ? {} : { createProjects }), ...(external ? { external } : {}) };
  }) };
}
/** Whether a model change turns "Create a project with every new matter" on or off (firm admins only). */
export function createProjectsChanged(previous: BackOfficeModel, candidate: BackOfficeModel) {
  const on = (model: BackOfficeModel) => Boolean(model.objects.find(object => object.id === "matters")?.createProjects);
  return on(previous) !== on(candidate);
}
/**
 * The project record a new matter gets while its type's `createProjects` is on, under
 * `id` (derived from the matter's id): named as the matter, linked to it, a Legal
 * Matter, no entries and following its matter, so its people see it. Null: off, no
 * `projects` type, or the type needs values this cannot give.
 */
export function backOfficeMatterProject(model: Pick<BackOfficeModel, "templateVersion" | "objects">, matter: Pick<BackOfficeRecord, "id" | "objectId" | "values">, id: string) {
  const projects = builtInBackOfficeObject(model, "projects");
  if (matter.objectId !== "matters" || !model.objects.find(object => object.id === "matters")?.createProjects || !projects) return null;
  const type = projects.fields.find(field => field.id === "projectType");
  const values: Record<string, BackOfficeValue> = { ...defaultBackOfficeValues(projects), name: typeof matter.values.name === "string" ? matter.values.name : "",
    matters: [matter.id], ...(type?.options.includes("Legal Matter") ? { projectType: "Legal Matter" } : {}) };
  try {
    validateBackOfficeValues(projects, values);
  } catch {
    return null;
  }
  const sharing: BackOfficeSharing = { entries: [], follows: true };
  return { id, objectId: "projects", values, sharing };
}
/**
 * What a change of a matter (`before` to `after`) does to its automatic project, the
 * record under the matter's derived id, while `createProjects` is on: nothing once the
 * project is `opened` (a project at the firm; in `local`, on this computer). Until then
 * it takes the matter's new name while it has the one the matter had; and while it is
 * as backOfficeMatterProject makes it (its name the matter's) it is archived with its matter,
 * and restored with it when archived since the matter was. The caller checks that whoever
 * changes the matter may edit the project. Null: nothing to change.
 */
export function backOfficeMatterProjectUpdate(model: Pick<BackOfficeModel, "templateVersion" | "objects">, before: Pick<BackOfficeRecord, "values" | "archivedAt">,
  after: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "archivedAt" | "ownerId">, project: BackOfficeRecord, opened: boolean) {
  const made = backOfficeMatterProject(model, after, project.id), projects = builtInBackOfficeObject(model, "projects");
  if (!made || !projects || opened || project.objectId !== "projects") return null;
  const name = (record: Pick<BackOfficeRecord, "values">) => typeof record.values.name === "string" ? record.values.name : "";
  const follows = name(project) === name(before);
  const values: Record<string, BackOfficeValue> = follows && name(after) !== name(before) ? { name: name(after) } : {};
  const { name: _project, ...kept } = project.values, { name: _made, ...fresh } = made.values;
  const untouched = follows && project.ownerId === after.ownerId && !project.sourceId && canonicalBackOfficeAudit(kept) === canonicalBackOfficeAudit(fresh) &&
    sameBackOfficeSharing(backOfficeSharing(project), made.sharing);
  const since = before.archivedAt;
  const archived = !since && after.archivedAt && untouched && !project.archivedAt ? true
    : since && !after.archivedAt && untouched && project.archivedAt && project.archivedAt >= since ? false : undefined;
  if (!Object.keys(values).length && archived === undefined) return null;
  try {
    validateBackOfficeValues(projects, { ...project.values, ...values });
  } catch {
    return null;
  }
  return { values, ...(archived === undefined ? {} : { archived }) };
}
/** Whether a model change changes a type's rule (firm admins only). */
export function accessRulesChanged(previous: BackOfficeModel, candidate: BackOfficeModel) {
  return candidate.objects.some(object => {
    const before = previous.objects.find(item => item.id === object.id);
    return canonicalBackOfficeAudit(backOfficeAccessRule(before ?? object)) !== canonicalBackOfficeAudit(backOfficeAccessRule(object));
  });
}
export function readableBackOfficeRecord(
  record: BackOfficeRecord,
  object: BackOfficeObject,
  actor: BackOfficeActor,
): BackOfficeRecord {
  const { fieldPreviews, ...data } = record;
  const previews = fieldPreviews?.filter(field =>
    !object.fields.some(supported => supported.id === field.id) &&
    (field.visibility === "normal" ||
      (field.visibility === "finance" && actor.finance) ||
      (field.visibility === "private" && record.ownerId === actor.userId)),
  );
  return {
    ...data,
    ...(previews?.length ? { fieldPreviews: previews } : {}),
    values: Object.fromEntries(
      Object.entries(record.values).filter(([id]) => {
        const field = object.fields.find((field) => field.id === id);
        if (!field) return false;
        return field.visibility === "private"
          ? record.ownerId === actor.userId
          : field?.visibility !== "finance" || actor.finance;
      }),
    ),
  };
}

/** Saved selection criteria must not disclose values of unreadable fields. */
export function readableBackOfficeView(view: BackOfficeView, model: BackOfficeModel, actor: BackOfficeActor, recordIds: Pick<ReadonlySet<string>, "has"> = new Set()): BackOfficeView | null {
  const object = model.objects.find(object => object.id === view.objectId);
  if (!object || object.archived || (!actor.finance && ["feeAgreements", "billingItems", "invoices"].includes(object.id))) return null;
  const allowed = (id: string) => object.fields.some(field => field.id === id && field.visibility !== "private" && (field.visibility !== "finance" || actor.finance));
  return {
    ...view,
    columns: view.columns.filter(allowed),
    widths: Object.fromEntries(Object.entries(view.widths).filter(([id]) => allowed(id))),
    filters: Object.fromEntries(Object.entries(view.filters).filter(([id, value]) => {
      if (!allowed(id)) return false;
      if (object.fields.find(field => field.id === id)?.type !== "relation" || value === null) return true;
      return (Array.isArray(value) ? value : [value]).every(id => typeof id === "string" && recordIds.has(id));
    })),
    filterCriteria: view.filterCriteria ? { ...view.filterCriteria, conditions: view.filterCriteria.conditions.filter(condition => allowed(condition.fieldId)
      && (object.fields.find(field => field.id === condition.fieldId)?.type !== "relation" || condition.values.every(id => typeof id === "string" && recordIds.has(id)))) } : null,
    query: object.fields.some(field => !allowed(field.id)) ? "" : view.query,
    sortField: allowed(view.sortField) ? view.sortField : "name",
    groupField: view.groupField && allowed(view.groupField) ? view.groupField : null,
    dateField: view.dateField && allowed(view.dateField) ? view.dateField : null,
  };
}

export const BackOfficeSnapshotSchema = z.object({
  orderedListFields: z.boolean().optional(),
  protocol: z.literal(BACK_OFFICE_PROTOCOL),
  model: BackOfficeModelSchema,
  records: z.array(BackOfficeRecordSchema),
  views: z.array(BackOfficeViewSchema),
  cursor: z.number().int().nonnegative(),
  accepted: z.array(z.string().uuid()).default([]),
  conflicts: z
    .array(z.object({ id: z.string().uuid(), message: z.string() }))
    .default([]),
});

export const BackOfficeSyncPageSchema = BackOfficeSnapshotSchema.extend({
  page: z.object({
    access: z.string().regex(/^[a-f0-9]{64}$/),
    reset: z.boolean(),
    next: z.string().uuid().nullable(),
    latest: z.number().int().nonnegative(),
  }),
});

export type BackOfficeSnapshot = z.infer<typeof BackOfficeSnapshotSchema>;

/** Sync by container (docs/back-office.md, "Containers and protocol 2"), beside protocol 1, which stays as it is. */
export const BACK_OFFICE_CONTAINER_PROTOCOL = 2;
/** Types whose records are a project's content, by the field naming their project. */
const PROJECT_CONTENT: Readonly<Record<string, string>> = {
  tasks: "project", calendarEntries: "project", notes: "project", reviews: "project", reviewRuns: "project", folderConnections: "project",
};
/** Types whose records are personal items (none yet). */
const PERSONAL: readonly string[] = [];
/** Types whose records are not all in the core: their container is read record by record. */
export const BACK_OFFICE_PLACED_TYPES: readonly string[] = ["projects", ...Object.keys(PROJECT_CONTENT), ...PERSONAL];
const containerUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The container a record is in: a project record in its own project's, a project's content
 * in its project's (without one, the core), a personal item in its owner's, the rest in
 * the firm core. A relation moves nothing. The firm's index says the same in SQL
 * (data-service, `back_office_index_records`): change both together.
 */
export function backOfficeRecordContainer(record: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "ownerId">): string {
  if (record.objectId === "projects") return `project:${record.id.toLowerCase()}`;
  const field = own(PROJECT_CONTENT, record.objectId);
  const project = field === undefined ? undefined : record.values[field];
  if (typeof project === "string" && containerUuid.test(project.toLowerCase())) return `project:${project.toLowerCase()}`;
  return PERSONAL.includes(record.objectId) ? `user:${record.ownerId}` : "core";
}
/**
 * Who a task or calendar entry is shared with: derived, never chosen. In a project, whoever
 * reads the project while its content is shared with it (`projectShared`, the project's
 * switch), else its owner alone. Without one, what the type's rule gives a new record and the
 * assignee (`assigneeUserId`) with `edit`; for an existing record without a project (`before`,
 * with its assignee then), its entries kept and only the assignee's swapped. The callers give
 * the switch and the user ids; a share with the assignee at `edit` made by hand goes with them.
 * A folder connection follows its project only while it is shared itself (`shared`).
 */
export function backOfficeContentSharing(
  object: Pick<BackOfficeObject, "id" | "accessRule">,
  record: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "ownerId">,
  projectShared: boolean,
  assigneeUserId: string | null,
  before?: { record: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "ownerId" | "access" | "members" | "sharing">; assigneeUserId: string | null },
): BackOfficeSharing {
  if (backOfficeRecordContainer(record) !== "core")
    return { entries: [], follows: projectShared && (record.objectId !== "folderConnections" || record.values.shared === true) };
  const kept = before && backOfficeRecordContainer(before.record) === "core"
    ? backOfficeSharing(before.record).entries.filter(entry => !(entry.kind === "user" && entry.id === before.assigneeUserId && entry.role === "edit"))
    : backOfficeNewSharing(object).entries;
  const assignee = assigneeUserId !== null && assigneeUserId !== record.ownerId ? assigneeUserId : null;
  const entries = kept.filter(entry => !(assignee && entry.kind === "user" && entry.id === assignee && !backOfficeRoleAllows(entry.role, "edit")));
  return { entries: assignee && !entries.some(entry => entry.kind === "user" && entry.id === assignee)
    ? [...entries, { kind: "user", id: assignee, role: "edit" }] : entries, follows: false };
}
/** Whether a record's sharing comes from its project (a task or calendar entry in one): not changed by hand. */
export const backOfficeSharingFromProject = (record: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "ownerId">) =>
  own(PROJECT_CONTENT, record.objectId) !== undefined && backOfficeRecordContainer(record) !== "core";
/** A project item's kind in its record id (a folder connection's: "folder"). */
export type BackOfficeItemKind = "note" | "review" | "run" | "folder";
const ITEM_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Project item types: the kind in their ids, their keys (a note's file name, a review's path under reviews/) and their body. */
const PROJECT_ITEMS: Readonly<Record<string, { kind: Exclude<BackOfficeItemKind, "folder">; key: RegExp; body: readonly string[]; noun: string }>> = {
  notes: { kind: "note", key: /^(?!\.)[^/\\\x00-\x1f\x7f]{1,252}\.md$/, body: ["body", "bodyFile"], noun: "A note" },
  reviews: { kind: "review", key: new RegExp(`^${ITEM_UUID}\\.json$`), body: ["reviewFile"], noun: "A Tabular Review" },
  reviewRuns: { kind: "run", key: new RegExp(`^history/${ITEM_UUID}-${ITEM_UUID}\\.json$`), body: ["runFile"], noun: "An earlier run" },
};
/** The namespace of project item record ids: the same at the firm (data-service contract). */
export const PROJECT_ITEM_NAMESPACE = "3b0c6f0e-4f1d-4c8a-9a63-5d2e7b1f4c90";
/** SHA-1, for UUID v5 only: the contract runs in browsers too. */
function sha1(bytes: Uint8Array): Uint8Array {
  const padded = new Uint8Array(((bytes.length + 72) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(padded.length - 4, bytes.length * 8);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0], w = new Uint32Array(80);
  const rotate = (x: number, n: number) => (x << n) | (x >>> (32 - n));
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 80; i++) w[i] = i < 16 ? view.getUint32(block + i * 4) : rotate(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 || i >= 60 ? b ^ c ^ d : (b & c) | (b & d) | (c & d);
      const k = [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6][Math.floor(i / 20)];
      [e, d, c, b, a] = [d, c, rotate(b, 30), a, (rotate(a, 5) + f + e + k + w[i]) >>> 0];
    }
    [a, b, c, d, e].forEach((value, i) => (h[i] = (h[i] + value) >>> 0));
  }
  const out = new DataView(new ArrayBuffer(20));
  h.forEach((value, i) => out.setUint32(i * 4, value));
  return new Uint8Array(out.buffer);
}
/** RFC 9562 UUID version 5 of `name` in `namespace`. */
function uuidV5(name: string, namespace: string): string {
  const space = (namespace.replaceAll("-", "").match(/../g) ?? []).map(byte => parseInt(byte, 16));
  const hash = sha1(new Uint8Array([...space, ...new TextEncoder().encode(name)]));
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = [...hash.subarray(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/**
 * The record id of a project's item (a note by its file name, a review or a run by its key): the same on
 * every computer and at the firm, so their copies meet as one record. The key's case does not count.
 */
export const projectItemRecordId = (projectId: string, kind: BackOfficeItemKind, key: string) =>
  uuidV5(`${projectId.toLowerCase()}\n${kind}\n${key.normalize("NFC").toLowerCase()}`, PROJECT_ITEM_NAMESPACE);
/** A note's title: its file name without its file id, also on a sync conflict copy (`Hallo-ee006b29 (Anna, …).md`). */
export function noteTitleOf(fileName: string) {
  return fileName.replace(/\.md$/i, "").replace(/-[a-f0-9]{8}(?=( \([^)]*\))*$)/i, "");
}
const bodySet = (value: BackOfficeValue | undefined) => typeof value === "string" || (Array.isArray(value) && value.length > 0);
/** A folder connection's field naming its folder, by its kind; the other kind's field stays empty. */
const CONNECTION_FOLDER: Readonly<Record<string, "legalStorageFolder" | "remote">> = { "Legal storage": "legalStorageFolder", "Cloud storage": "remote" };
/** Why a folder connection record is not as it must be (its id from its project and `connectionId`, a UUID; archived, it may name no folder). */
function connectionShapeError(record: Pick<BackOfficeRecord, "id" | "values" | "archivedAt">): string | null {
  const { project, connectionId, kind, position } = record.values;
  if (typeof project !== "string" || !containerUuid.test(project.toLowerCase())) return "A folder connection belongs to a project.";
  if (typeof connectionId !== "string" || !containerUuid.test(connectionId.toLowerCase())) return "A folder connection has no valid connection ID.";
  if (record.id.toLowerCase() !== projectItemRecordId(project, "folder", connectionId)) return "A folder connection's id does not match its project and connection ID.";
  const folder = typeof kind === "string" ? own(CONNECTION_FOLDER, kind) : undefined;
  const value = folder && record.values[folder], other = record.values[folder === "remote" ? "legalStorageFolder" : "remote"];
  const none = (field: BackOfficeValue | undefined) => field === undefined || field === null;
  if (record.archivedAt && folder && none(value) && none(other)) return typeof record.values.position === "number" ? null : "A folder connection has its place in its project's list.";
  if (!folder || typeof value !== "string" || (folder === "legalStorageFolder" && !containerUuid.test(value.toLowerCase())) || (other !== undefined && other !== null))
    return "A folder connection names one folder, in Legal storage or in a cloud storage.";
  return typeof position === "number" && Number.isInteger(position) && position >= 0 ? null : "A folder connection has its place in its project's list.";
}
/** Why a project item record (a folder connection too) is not as it must be (null: it is, or it is no project item). */
export function backOfficeItemShapeError(record: Pick<BackOfficeRecord, "id" | "objectId" | "values" | "archivedAt">): string | null {
  if (record.objectId === "folderConnections") return connectionShapeError(record);
  const item = own(PROJECT_ITEMS, record.objectId);
  if (!item) return null;
  const { project, itemKey } = record.values;
  if (typeof project !== "string" || !containerUuid.test(project.toLowerCase())) return `${item.noun} belongs to a project.`;
  const bodies = item.body.filter(id => bodySet(record.values[id])).length;
  const body = bodies === 1 || (record.archivedAt && bodies === 0) ? null : `${item.noun} keeps its content in exactly one field.`;
  // Archived (erased), it may keep no key: then there is nothing to compare its id with.
  if (record.archivedAt && (itemKey === undefined || itemKey === null)) return body;
  if (typeof itemKey !== "string" || itemKey !== itemKey.normalize("NFC") || !item.key.test(itemKey)) return `${item.noun} has no valid key.`;
  if (record.id.toLowerCase() !== projectItemRecordId(project, item.kind, itemKey)) return `${item.noun}'s id does not match its project and key.`;
  if (item.kind === "run" && record.values.review !== projectItemRecordId(project, "review", `${itemKey.slice(8, 44)}.json`))
    return `${item.noun} belongs to its Tabular Review.`;
  return body;
}
/** Where a computer is in a container: opaque, as the firm gave it. */
const BackOfficePositionSchema = z.string().min(1).max(200);
/** Containers at one position. */
const BackOfficeHeldSchema = z.array(z.object({
  position: BackOfficePositionSchema,
  containers: z.array(BackOfficeContainerSchema).min(1).max(50000),
})).max(1000);
/**
 * Protocol 2: what this computer holds, by position (a container held nowhere is read from the start), and its queued changes.
 * `cursor`: the firm's cursor of the newest answer it applied, by either protocol (0 or absent: none).
 */
export const BackOfficeContainerSyncSchema = z.object({
  protocol: z.literal(BACK_OFFICE_CONTAINER_PROTOCOL),
  orderedListFields: z.literal(true).optional(),
  readOnlyFieldPreviews: z.literal(true).optional(),
  /** Billing is read online (POST /api/back-office/query): `core` leaves out billing but the caller's own time entries. */
  billingOnline: z.literal(true).optional(),
  cursor: z.number().int().nonnegative().optional(),
  held: BackOfficeHeldSchema,
  changes: z.array(BackOfficeChangeSchema).max(100),
});
/**
 * The answer: `held` names every container the caller may hold now, at its new position (any
 * other is dropped whole); `updates` what to apply, per container: `reset` (drop what is held
 * of it first), the records changed since its position that the caller may read, and `removed`,
 * the ids to delete. `more`: ask again with the new positions. `cursor`: the firm's cursor as of this
 * read, as protocol 1 serves it. `behind`: the request's `cursor` or a position held names a point this
 * firm has not reached (its data went back, or another copy answers): every container is read from the
 * start, and the computer keeps what this copy lacks and puts it back, as protocol 1 does for a whole
 * listing from before its cursor. A reset without it keeps the same data (a model change, the index rebuilt).
 */
export const BackOfficeContainerPageSchema = z.object({
  protocol: z.literal(BACK_OFFICE_CONTAINER_PROTOCOL),
  nativeLinks: z.boolean().optional(),
  orderedListFields: z.boolean().optional(),
  /**
   * `true`: the request's `billingOnline` is honoured. Invoices, billing items, fee agreements and the
   * time entries whose worker is another are not sent; one of them the caller reads as a record that
   * changed since the position is in `removed` (a time entry that stopped being the caller's own too).
   */
  billingOnline: z.boolean().optional(),
  model: BackOfficeModelSchema,
  views: z.array(BackOfficeViewSchema),
  held: BackOfficeHeldSchema,
  updates: z.array(z.object({
    container: BackOfficeContainerSchema,
    reset: z.boolean(),
    records: z.array(BackOfficeRecordSchema),
    removed: z.array(z.string().uuid()),
  })),
  more: z.boolean(),
  cursor: z.number().int().nonnegative(),
  behind: z.boolean(),
  accepted: z.array(z.string().uuid()).default([]),
  conflicts: z.array(z.object({ id: z.string().uuid(), message: z.string() })).default([]),
});
export type BackOfficeContainerSync = z.infer<typeof BackOfficeContainerSyncSchema>;
export type BackOfficeContainerPage = z.infer<typeof BackOfficeContainerPageSchema>;

/** Add new shipped definitions by stable ID while preserving firm extensions and labels. */
export function upgradeBackOfficeModel(
  current: BackOfficeModel,
  shipped = defaultBackOfficeModel(),
): BackOfficeModel {
  // A firm's own type under the id of a built-in type is never taken for it: the upgrade stops before that template.
  const block = backOfficeModelBlock(current, shipped.templateVersion);
  const baseline = block ? defaultBackOfficeModel(block.templateVersion - 1) : shipped;
  // A model at the template already that lacks a protected field of a project content type
  // (made before that field shipped with the same template) gets it all the same.
  const lacksContentField = baseline.objects.some(core => Object.hasOwn(PROJECT_CONTENT, core.id) &&
    current.objects.some(object => object.id === core.id && core.fields.some(field => field.protected && !object.fields.some(item => item.id === field.id))));
  if (current.templateVersion >= baseline.templateVersion && !lacksContentField) return current;
  const objects = current.objects.map((object) => {
    const core = baseline.objects.find((item) => item.id === object.id);
    if (!core) return object;
    for (const field of core.fields.filter((field) => field.protected)) {
      const existing = object.fields.find((item) => item.id === field.id);
      if (
        existing &&
        (existing.type !== field.type ||
          existing.target !== field.target ||
          existing.multiple !== field.multiple)
      )
        throw new Error(`A migration is required for ${field.label}.`);
      if (!existing && field.required)
        throw new Error(
          `Fill ${field.label} before applying this template upgrade.`,
        );
    }
    const organisationUpgrade = current.templateVersion < 5 && baseline.templateVersion >= 5;
    return {
      ...object,
      ...(organisationUpgrade && object.id === "companies" ? {
        label: object.label === "Company" ? "Organisation" : object.label,
        plural: object.plural === "Companies" ? "Organisations" : object.plural,
        icon: object.icon === "company" ? "building" : object.icon,
      } : {}),
      fields: [
        ...object.fields.filter(
          (field) => !(field.protected && (field.id === "actaportId" || object.id === "clients" && field.id === "clientType" && baseline.templateVersion >= 7)),
        ).map(field => !organisationUpgrade ? field : {
          ...field,
          ...(field.id === "company" && field.target === "companies" && field.label === "Company" ? { label: "Organisation" } : {}),
        }),
        ...core.fields.filter(
          (field) =>
            !object.fields.some((existing) => existing.id === field.id),
        ),
      ],
    };
  });
  objects.push(
    ...baseline.objects.filter(
      (object) => !objects.some((existing) => existing.id === object.id),
    ),
  );
  return {
    ...current,
    objects,
    templateVersion: baseline.templateVersion,
    revision: current.revision + 1,
  };
}

// Stable object/field IDs preserve existing record relations, project references and signed history.
function removesClientType(current: BackOfficeModel, next: BackOfficeModel) {
  return current.templateVersion < 7 && next.templateVersion >= 7 && !next.objects.find(object => object.id === "clients")?.fields.some(field => field.id === "clientType");
}
export function defaultBackOfficeValues(object: BackOfficeObject): Record<string, BackOfficeValue> {
  if (object.id !== "people") return {};
  return { ...(object.fields.some(field => field.id === "active" && field.type === "boolean") ? { active: true } : {}),
    ...(object.fields.some(field => field.id === "personType" && field.type === "select" && field.options.includes("External contact")) ? { personType: "External contact" } : {}) };
}
export function upgradeBackOfficeRecord(current: BackOfficeModel, next: BackOfficeModel, record: BackOfficeRecord, now = new Date().toISOString()): BackOfficeRecord {
  if (current.templateVersion < 6 && next.templateVersion >= 6 && record.objectId === "people" && record.values.active === undefined)
    return { ...record, values: { ...record.values, active: true }, revision: record.revision + 1, schemaRevision: next.revision, updatedAt: now };
  return removesClientType(current, next) && record.objectId === "clients" && "clientType" in record.values
    ? { ...record, values: Object.fromEntries(Object.entries(record.values).filter(([id]) => id !== "clientType")), revision: record.revision + 1, schemaRevision: next.revision, updatedAt: now } : record;
}
export function upgradeBackOfficeView(current: BackOfficeModel, next: BackOfficeModel, view: BackOfficeView): BackOfficeView {
  if (!removesClientType(current, next) || view.objectId !== "clients" || !(view.columns.includes("clientType") || "clientType" in view.filters || "clientType" in view.widths || view.sortField === "clientType" || view.groupField === "clientType" || view.dateField === "clientType")) return view;
  return { ...view, columns: view.columns.filter(id => id !== "clientType"),
    filters: Object.fromEntries(Object.entries(view.filters).filter(([id]) => id !== "clientType")),
    widths: Object.fromEntries(Object.entries(view.widths).filter(([id]) => id !== "clientType")),
    sortField: view.sortField === "clientType" ? "name" : view.sortField,
    groupField: view.groupField === "clientType" ? null : view.groupField,
    dateField: view.dateField === "clientType" ? null : view.dateField,
    type: view.type === "kanban" && view.groupField === "clientType" ? "table" : view.type };
}

/** Resolve an already permission-filtered directory without granting project access. */
export function backOfficeProjectContext(
  records: BackOfficeRecord[],
  projectId: string,
) {
  const active = records.filter((record) => !record.archivedAt);
  const links = active.filter(
    (record) =>
      record.objectId === "projectLinks" &&
      record.values.projectId === projectId,
  );
  const matterIds = new Set(
    links.flatMap((link) =>
      typeof link.values.matter === "string" ? [link.values.matter] : [],
    ),
  );
  const matters = active.filter(
    (record) => record.objectId === "matters" && matterIds.has(record.id),
  );
  const clientIds = new Set(
    matters.flatMap((record) =>
      Array.isArray(record.values.clients)
        ? record.values.clients.filter((id) => typeof id === "string")
        : [],
    ),
  );
  for (const party of active.filter(
    (record) =>
      record.objectId === "parties" &&
      record.values.role === "Client" &&
      typeof record.values.matter === "string" &&
      matterIds.has(record.values.matter),
  )) {
    if (typeof party.values.client === "string")
      clientIds.add(party.values.client);
  }
  return {
    links,
    matters,
    clients: active.filter(
      (record) => record.objectId === "clients" && clientIds.has(record.id),
    ),
  };
}

/**
 * Types Back Office never shows: storage junctions are managed through relationship controls, a project's
 * earlier review runs and folder connections by their screens. With the `model` at hand only LegalWork's own
 * type under the id (builtInBackOfficeObject's rule): a firm's or user's own type under it is shown.
 */
export function isInternalBackOfficeObject(id: string, model?: Pick<BackOfficeModel, "templateVersion">) {
  return ["projectLinks", "reviewRuns", "folderConnections", "folders", "folderLinks"].includes(id) && !(model && model.templateVersion < (own(BACK_OFFICE_BUILT_IN_SINCE, id) ?? 0));
}

export function validateBackOfficeView(
  model: BackOfficeModel,
  view: BackOfficeView,
): void {
  const object = model.objects.find(
    (object) => object.id === view.objectId && !object.archived,
  );
  if (!object || isInternalBackOfficeObject(object.id, model))
    throw new Error("Choose a visible object for the view.");
  const fields = new Set(object.fields.map((field) => field.id));
  if (view.filterCriteria) {
    const error = backOfficeFilterError(object, view.filterCriteria);
    if (error) throw new Error(error);
  }
  if (
    view.columns.some((id) => !fields.has(id)) ||
    !fields.has(view.sortField) ||
    Object.keys(view.filters).some((id) => !fields.has(id))
  )
    throw new Error("Choose fields from the selected object.");
  if (
    view.type === "kanban" &&
    !object.fields.some(
      (field) =>
        field.id === view.groupField &&
        (field.type === "select" ||
          (field.type === "relation" && !field.multiple)),
    )
  )
    throw new Error(
      "Choose a select or single-relation field for Kanban stages.",
    );
  if (
    view.type === "calendar" &&
    view.dateField !== "createdAt" &&
    view.dateField !== "updatedAt" &&
    !object.fields.some(
      (field) =>
        field.id === view.dateField &&
        (field.type === "date" || field.type === "datetime"),
    )
  )
    throw new Error("Choose a date field for the calendar.");
}

export function groupViewRecords(
  rows: BackOfficeRecord[],
  field: BackOfficeField,
  records: BackOfficeRecord[],
) {
  const values =
    field.type === "select"
      ? field.options
      : [
          ...new Set(
            rows.flatMap((record) =>
              typeof record.values[field.id] === "string" &&
              record.values[field.id]
                ? [String(record.values[field.id])]
                : [],
            ),
          ),
        ];
  return [...values, null].map((value) => ({
    value,
    label:
      value === null
        ? ""
        : field.type === "relation"
          ? String(
              records.find((record) => record.id === value)?.values.name ?? "",
            )
          : value,
    records: rows.filter(
      (record) => (record.values[field.id] || null) === value,
    ),
  }));
}

export function dayKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function recordDay(
  record: BackOfficeRecord,
  field: string,
): string | null {
  const value =
    field === "createdAt"
      ? record.createdAt
      : field === "updatedAt"
        ? record.updatedAt
        : record.values[field];
  if (typeof value !== "string" || !value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : dayKey(date);
}
export function calendarDays(
  anchor: Date,
  mode: BackOfficeView["calendarMode"],
  weekStart: number,
): Date[] {
  const first = new Date(
    anchor.getFullYear(),
    anchor.getMonth(),
    mode === "month" ? 1 : anchor.getDate(),
    12,
  );
  let count = mode === "day" ? 1 : 7;
  if (mode !== "day") {
    const offset = (first.getDay() - weekStart + 7) % 7;
    if (mode === "month")
      count =
        Math.ceil(
          (offset +
            new Date(
              anchor.getFullYear(),
              anchor.getMonth() + 1,
              0,
            ).getDate()) /
            7,
        ) * 7;
    first.setDate(first.getDate() - offset);
  }
  return Array.from(
    { length: count },
    (_, index) =>
      new Date(
        first.getFullYear(),
        first.getMonth(),
        first.getDate() + index,
        12,
      ),
  );
}
export function moveCalendarDate(
  value: unknown,
  field: BackOfficeField,
  day: string,
): string {
  if (field.type === "date") return day;
  const [year, month, date] = day.split("-").map(Number);
  const moved =
    typeof value === "string" && value
      ? new Date(value)
      : new Date(year, month - 1, date, 9);
  moved.setFullYear(year, month - 1, date);
  return moved.toISOString();
}

export const BACK_OFFICE_AUDIT_VERSION = 2;
export const BACK_OFFICE_AUDIT_GENESIS = "0".repeat(64);
export const BACK_OFFICE_AUDIT_EMPTY_STATE =
  "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const base64 = z
  .string()
  .min(1)
  .max(2000)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);

export const BackOfficeAuditActorSchema = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().max(200).nullable(),
    kind: z.enum(["user", "agent", "system"]),
    identitySource: z.enum([
      "platform",
      "account-cache",
      "operating-system",
      "migration",
    ]),
    deviceId: z.string().uuid().nullable(),
    agentId: z.string().max(200).nullable(),
  })
  .strict();

export const BackOfficeAuditPayloadSchema = z
  .object({
    version: z.literal(BACK_OFFICE_AUDIT_VERSION),
    streamId: z.string().uuid(),
    sequence: z.number().int().positive().safe(),
    eventId: z.string().uuid(),
    recordedAt: z.string().datetime(),
    scope: z.string().min(1).max(200),
    actor: BackOfficeAuditActorSchema,
    action: z.string().min(1).max(100),
    entityType: z.enum([
      "record",
      "model",
      "view",
      "directory",
      "file",
      "proposal",
      "policy",
      "timesheet",
      "replica",
    ]),
    entityId: z.string().min(1).max(200),
    modelRevision: z.number().int().nonnegative().safe(),
    payloadNonce: digest,
    beforeNonce: digest.nullable(),
    afterNonce: digest.nullable(),
    before: z.json().nullable(),
    after: z.json().nullable(),
  })
  .strict()
  .refine(
    (payload) =>
      (payload.before === null) === (payload.beforeNonce === null) &&
      (payload.after === null) === (payload.afterNonce === null),
    "Only an empty state has no private commitment nonce.",
  );

// Proofs deliberately exclude record contents. They can be independently
// witnessed without uploading clients, matters, file names or model definitions.
export const BackOfficeAuditProofSchema = z
  .object({
    version: z.literal(BACK_OFFICE_AUDIT_VERSION),
    streamId: z.string().uuid(),
    eventId: z.string().uuid(),
    scopeKey: digest,
    sequence: z.number().int().positive().safe(),
    previousHash: digest,
    payloadHash: digest,
    entityType: z.enum([
      "record",
      "model",
      "view",
      "directory",
      "file",
      "proposal",
      "policy",
      "timesheet",
      "replica",
    ]),
    entityKey: digest,
    beforeHash: digest,
    afterHash: digest,
    hash: digest,
    publicKey: base64,
    signature: base64,
  })
  .strict();

export const BackOfficeAuditEntrySchema = z
  .object({
    payload: BackOfficeAuditPayloadSchema,
    proof: BackOfficeAuditProofSchema,
  })
  .strict();

export const BackOfficeAuditHeadSchema = z
  .object({
    streamId: z.string().uuid(),
    sequence: z.number().int().nonnegative().safe(),
    hash: digest,
    publicKey: base64,
  })
  .strict();

export type BackOfficeAuditActor = z.infer<typeof BackOfficeAuditActorSchema>;
export type BackOfficeAuditPayload = z.infer<
  typeof BackOfficeAuditPayloadSchema
>;
export type BackOfficeAuditProof = z.infer<typeof BackOfficeAuditProofSchema>;
export type BackOfficeAuditEntry = z.infer<typeof BackOfficeAuditEntrySchema>;
export type BackOfficeAuditHead = z.infer<typeof BackOfficeAuditHeadSchema>;

/** Deterministic, lossless encoding of the supported JSON value domain. */
export function canonicalBackOfficeAudit(
  value: z.infer<ReturnType<typeof z.json>>,
): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map(canonicalBackOfficeAudit).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalBackOfficeAudit(value[key])}`,
    )
    .join(",")}}`;
}

export const BackOfficeHistoryTargetSchema = z
  .object({
    type: z.enum(["record", "model", "view"]),
    id: z.string().min(1).max(200),
  })
  .strict()
  .refine(
    (target) =>
      target.type === "model"
        ? target.id === "model"
        : z.string().uuid().safeParse(target.id).success,
    "Choose a valid history target.",
  );
export const BackOfficeHistoryItemSchema = z
  .object({
    eventId: z.string().uuid(),
    entityType: z.enum(["record", "model", "view"]),
    entityId: z.string(),
    recordedAt: z.string().datetime(),
    actor: BackOfficeAuditActorSchema,
    action: z.string(),
    modelRevision: z.number().int().nonnegative(),
    before: z.json().nullable(),
    after: z.json().nullable(),
    beforeFields: z.array(BackOfficeFieldSchema),
    afterFields: z.array(BackOfficeFieldSchema),
    redacted: z.boolean(),
    // A redacted display is not the payload committed by the original proof.
    // Never attach a modified payload to a proof and claim that it verifies.
    payload: BackOfficeAuditPayloadSchema.nullable(),
    proof: BackOfficeAuditProofSchema,
  })
  .strict();
export const BackOfficeHistoryPageSchema = z.object({
  items: z.array(BackOfficeHistoryItemSchema),
  nextCursor: z.string().uuid().nullable(),
  heads: z.array(BackOfficeAuditHeadSchema),
  source: z.enum(["local", "platform"]),
  independentlyAcknowledged: z.boolean(),
});
export type BackOfficeHistoryItem = z.infer<typeof BackOfficeHistoryItemSchema>;
/**
 * An answer with plain versions (history `plainVersions=true`): each item says its `source`; a plain version
 * has no proof and no payload. Without the flag a history answer is BackOfficeHistoryPageSchema's, as before.
 */
export const BackOfficeHistoryEntrySchema = z.discriminatedUnion("source", [
  BackOfficeHistoryItemSchema.extend({ source: z.literal("signed") }),
  BackOfficeHistoryItemSchema.extend({ source: z.literal("versions"), payload: z.null(), proof: z.null() }),
]);
export const BackOfficeVersionedHistoryPageSchema = BackOfficeHistoryPageSchema.extend({ items: z.array(BackOfficeHistoryEntrySchema) });
export type BackOfficeHistoryEntry = z.infer<typeof BackOfficeHistoryEntrySchema>;
/** A plain version of a record, as the firm (back_office_record_versions) and a computer keep it. */
export const BackOfficeRecordVersionSchema = z.object({
  recordId: z.string().uuid(),
  version: z.number().int().positive(),
  recordedAt: z.string().datetime(),
  actor: BackOfficeAuditActorSchema,
  action: z.string(),
  data: z.json(),
});
export type BackOfficeRecordVersion = z.infer<typeof BackOfficeRecordVersionSchema>;
export type BackOfficeHistoryTarget = z.infer<
  typeof BackOfficeHistoryTargetSchema
>;
export const BackOfficeHistoryExportBodySchema = z
  .object({
    format: z.literal("legalwork.back-office.history.v2"),
    exportId: z.string().uuid(),
    exportedAt: z.string().datetime(),
    scope: z.string().min(1),
    target: BackOfficeHistoryTargetSchema,
    source: z.enum(["local", "platform"]),
    exportedBy: BackOfficeAuditActorSchema,
    heads: z.array(BackOfficeAuditHeadSchema),
    proofs: z.array(BackOfficeAuditProofSchema),
    items: z.array(BackOfficeHistoryItemSchema),
    withheldPayloads: z.number().int().nonnegative(),
  })
  .strict();
export const BackOfficeHistoryExportSchema = z
  .object({
    body: BackOfficeHistoryExportBodySchema,
    publicKey: base64,
    signature: base64,
  })
  .strict();
export type BackOfficeHistoryExportBody = z.infer<
  typeof BackOfficeHistoryExportBodySchema
>;
export type BackOfficeHistoryExport = z.infer<
  typeof BackOfficeHistoryExportSchema
>;
type HistoryRecord = z.infer<typeof BackOfficeStoredRecordSchema>;
type AuditJson = z.infer<ReturnType<typeof z.json>>;
const auditJson = (value: unknown): AuditJson =>
  z.json().parse(JSON.parse(JSON.stringify(value)));

function historyRecord(value: AuditJson | null): HistoryRecord | null {
  const direct = BackOfficeStoredRecordSchema.safeParse(value);
  if (direct.success) return withStoredTimeProject(direct.data, value);
  if (value && !Array.isArray(value) && typeof value === "object") {
    const wrapped = BackOfficeStoredRecordSchema.safeParse(value.data);
    if (wrapped.success) return withStoredTimeProject(wrapped.data, value.data);
  }
  return null;
}
const historyTimeState = z.object({ id: z.string(), kind: z.literal("entry"), revision: z.number().int(), project_id: z.string().nullable() });
/**
 * A time entry's project at each revision, from the firm's signed time states (entity `timesheet`,
 * migrations/0015 at the firm): by entry, revision to project (null: none); a revision whose states
 * disagree maps to undefined. Entries without time states have none here.
 */
function historyTimeProjects(entries: readonly BackOfficeAuditEntry[]) {
  const projects = new Map<string, Map<number, string | null | undefined>>();
  for (const { payload } of entries) {
    if (payload.entityType !== "timesheet") continue;
    for (const side of [payload.before, payload.after]) {
      const state = historyTimeState.safeParse(side);
      if (!state.success) continue;
      const { id, revision, project_id: project } = state.data;
      const revisions = projects.get(id) ?? new Map<number, string | null | undefined>();
      projects.set(id, revisions);
      revisions.set(revision, revisions.has(revision) && revisions.get(revision) !== project ? undefined : project);
    }
  }
  return projects;
}
function historyModel(value: AuditJson | null): BackOfficeModel | null {
  const direct = BackOfficeModelSchema.safeParse(value);
  if (direct.success) return direct.data;
  if (value && !Array.isArray(value) && typeof value === "object") {
    const wrapped = BackOfficeModelSchema.safeParse(value.model);
    if (wrapped.success) return wrapped.data;
  }
  return null;
}
function historyComparableRecord(value: AuditJson | null): AuditJson | null {
  if (
    value &&
    !Array.isArray(value) &&
    typeof value === "object" &&
    "data" in value
  ) {
    if (
      Object.keys(value).some(
        (key) => !["id", "object_id", "data", "revision", "seq"].includes(key),
      )
    )
      return value;
    return value.data;
  }
  return value;
}
function fieldReadable(
  field: BackOfficeField,
  record: HistoryRecord | null,
  actor: BackOfficeActor,
) {
  return field.visibility === "private"
    ? Boolean(record && record.ownerId === actor.userId)
    : field.visibility !== "finance" || actor.finance;
}

/** Shared by local/server history, agent tools and exports. Input entries must
 * already have their signatures, ordering and projection verified by the host. */
export function readableBackOfficeHistory(options: {
  entries: readonly BackOfficeAuditEntry[];
  model: BackOfficeModel;
  records: readonly HistoryRecord[];
  views: readonly BackOfficeView[];
  actor: BackOfficeActor;
  target: BackOfficeHistoryTarget;
  projectIds: ReadonlySet<string>;
  /** Whether the actor reads the record `id` now through what it follows (its project…): its versions that follow too are readable. */
  followedNow?: (id: string) => boolean;
}): BackOfficeHistoryItem[] {
  const { actor, target } = options;
  const currentRecords = new Map(
    options.records.map((record) => [record.id, record]),
  );
  const historicalRecords = new Map<string, HistoryRecord>();
  const models = new Map<number, BackOfficeModel>();
  const result: BackOfficeHistoryItem[] = [];
  // A time entry's version is read under its project then: its hidden key's (historyRecord), else the signed
  // time state's at or below its revision; one whose states there disagree is never shown. Its values stay as signed.
  const timeProjects = historyTimeProjects(options.entries);
  const unknownProject = new WeakSet<HistoryRecord>(), versionProject = new WeakMap<HistoryRecord, string>();
  const versionRecord = (value: AuditJson | null) => {
    const record = historyRecord(value);
    const revisions = record?.objectId === "timeEntries" ? timeProjects.get(record.id) : undefined;
    if (!record || !revisions) return record;
    const data = BackOfficeStoredRecordSchema.safeParse(value).success ? value
      : value && !Array.isArray(value) && typeof value === "object" ? value.data : null;
    if (data && !Array.isArray(data) && typeof data === "object" && "timesheet" in data) return record;
    // The latest state at or below the version's revision: a state's revision is the record's when it was
    // written, and a write that leaves the state (a sharing change) leaves the project. None: older than
    // the entry's first state (an imported entry's), read by its values.
    const at = Math.max(...[...revisions.keys()].filter(revision => revision <= record.revision));
    if (at === -Infinity) return record;
    const project = revisions.get(at);
    if (project === undefined) unknownProject.add(record);
    else if (project) versionProject.set(record, project);
    return record;
  };
  const readable = (
    record: HistoryRecord,
    records: ReadonlyMap<string, HistoryRecord>,
    visited = new Set<string>(),
  ): boolean => {
    const project = versionProject.get(record);
    if (unknownProject.has(record) || (project !== undefined && !options.projectIds.has(project))) return false;
    if (visited.has(record.id) || !(visibleBackOfficeRecord(record, actor) ||
      (backOfficeSharing(record).follows && options.followedNow?.(record.id))))
      return false;
    visited.add(record.id);
    if (!backOfficeProjectAllowed(record, options.projectIds)) return false;
    const matter = record.values.matter;
    if (typeof matter !== "string" || matter === record.id) return true;
    const parent = records.get(matter),
      currentParent = currentRecords.get(matter);
    return Boolean(
      parent &&
        currentParent &&
        readable(parent, records, visited) &&
        readable(currentParent, currentRecords, new Set()),
    );
  };
  const current = currentRecords.get(target.id);
  const currentObject =
    current &&
    options.model.objects.find((object) => object.id === current.objectId);
  if (
    target.type === "record" &&
    (!current ||
      !currentObject ||
      (currentObject.archived && !actor.model) ||
      !readable(current, currentRecords))
  )
    return [];
  if (target.type === "model" && !actor.model) return [];
  const currentView =
    target.type === "view"
      ? options.views.find((view) => view.id === target.id)
      : null;
  const viewObject =
    currentView &&
    options.model.objects.find((object) => object.id === currentView.objectId);
  if (
    target.type === "view" &&
    (!currentView ||
      !viewObject ||
      viewObject.archived ||
      (!actor.finance &&
        ["feeAgreements", "billingItems", "invoices"].includes(viewObject.id)))
  )
    return [];

  const recordSide = (
    record: HistoryRecord | null,
    state: ReadonlyMap<string, HistoryRecord>,
  ) => {
    if (!record) return { value: null, fields: [] };
    const now = currentRecords.get(record.id);
    if (!now || !readable(now, currentRecords) || !readable(record, state))
      return { value: null, fields: [] };
    const oldObject = models
      .get(record.schemaRevision)
      ?.objects.find((object) => object.id === record.objectId);
    // By the record's type now: on this computer LegalWork may have given the type a new ID since.
    const newObject = options.model.objects.find(
      (object) => object.id === now.objectId,
    );
    if (!newObject) return { value: null, fields: [] };
    // The model it names is nowhere in the chain: the version is shown without values, as no field of it
    // can be judged (what else it holds, its sharing and dates, any readable version shows).
    if (!oldObject) return { value: auditJson({ ...record, values: {} }), fields: [] };
    const fields: BackOfficeField[] = [];
    const values = Object.fromEntries(
      Object.entries(record.values).flatMap(([id, value]) => {
        const oldField = oldObject.fields.find((field) => field.id === id),
          newField = newObject.fields.find((field) => field.id === id);
        if (
          !oldField ||
          !fieldReadable(oldField, record, actor) ||
          (newField ? !fieldReadable(newField, now, actor) : !actor.model)
        )
          return [];
        fields.push(oldField);
        if (oldField.type !== "relation" || value === null)
          return [[id, value]];
        const allowed = (relatedId: string) => {
          const then = state.get(relatedId),
            latest = currentRecords.get(relatedId);
          return Boolean(
            then &&
              latest &&
              readable(then, state) &&
              readable(latest, currentRecords),
          );
        };
        if (typeof value === "string")
          return allowed(value) ? [[id, value]] : [];
        if (
          Array.isArray(value) &&
          value.every((item) => typeof item === "string")
        )
          return [[id, value.filter(allowed)]];
        return [];
      }),
    );
    return { value: auditJson({ ...record, values }), fields };
  };
  const viewSide = (value: AuditJson | null, revision: number) => {
    const parsed = BackOfficeViewSchema.safeParse(value);
    if (!parsed.success) return { value: null, fields: [] };
    const view = parsed.data;
    const oldObject = models
      .get(revision)
      ?.objects.find((object) => object.id === view.objectId);
    const newObject = options.model.objects.find(
      (object) => object.id === (currentView ?? view).objectId,
    );
    if (!oldObject || !newObject) return { value: null, fields: [] };
    const allowed = (id: string) => {
      const before = oldObject.fields.find((field) => field.id === id),
        after = newObject.fields.find((field) => field.id === id);
      return Boolean(
        before &&
          after &&
          fieldReadable(before, null, actor) &&
          fieldReadable(after, null, actor),
      );
    };
    return {
      value: auditJson({
        ...view,
        query: oldObject.fields.every((field) => allowed(field.id))
          ? view.query
          : "",
        columns: view.columns.filter(allowed),
        widths: Object.fromEntries(
          Object.entries(view.widths).filter(([id]) => allowed(id)),
        ),
        filters: Object.fromEntries(
          Object.entries(view.filters).filter(([id, value]) => {
            if (!allowed(id)) return false;
            const field = oldObject.fields.find(field => field.id === id);
            if (field?.type !== "relation" || value === null) return true;
            return (Array.isArray(value) ? value : [value]).every(id => {
              const then = typeof id === "string" ? historicalRecords.get(id) : null;
              const now = typeof id === "string" ? currentRecords.get(id) : null;
              return then && now && readable(then, historicalRecords) && readable(now, currentRecords);
            });
          }),
        ),
        filterCriteria: view.filterCriteria ? {
          ...view.filterCriteria,
          conditions: view.filterCriteria.conditions.filter(condition => {
            if (!allowed(condition.fieldId)) return false;
            const field = oldObject.fields.find(field => field.id === condition.fieldId);
            if (field?.type !== "relation") return true;
            return condition.values.every(id => {
              const then = typeof id === "string" ? historicalRecords.get(id) : null;
              const now = typeof id === "string" ? currentRecords.get(id) : null;
              return then && now && readable(then, historicalRecords) && readable(now, currentRecords);
            });
          }),
        } : view.filterCriteria,
        sortField: allowed(view.sortField) ? view.sortField : "name",
        groupField:
          view.groupField && allowed(view.groupField) ? view.groupField : null,
        dateField:
          view.dateField && allowed(view.dateField) ? view.dateField : null,
      }),
      fields: [],
    };
  };
  let activeModelRevision = 0;
  let activeStream = "";
  for (const entry of options.entries) {
    const payload = entry.payload;
    if (activeStream !== payload.streamId) {
      activeStream = payload.streamId;
      historicalRecords.clear();
      models.clear();
      activeModelRevision = 0;
      // Every model revision of the stream, wherever it is signed: a record's version names the revision it
      // was written under, and chains written before the model's entries were signed first (LegalWork
      // 0.3.2 and earlier, a sync with a model change) hold the record's entry before that revision's. The
      // first state of each revision; walking on, each entry sets what follows it.
      for (const entry of options.entries)
        if (entry.payload.streamId === activeStream && entry.payload.entityType === "model")
          for (const value of [entry.payload.before, entry.payload.after]) {
            const model = historyModel(value);
            if (model && !models.has(model.revision)) models.set(model.revision, model);
          }
      // Baseline rows describe one snapshot. Their SQL enumeration order must
      // not turn an existing parent into an apparently missing relationship.
      for (const baseline of options.entries) {
        if (
          baseline.payload.streamId !== activeStream ||
          !baseline.payload.action.startsWith("baseline.")
        )
          continue;
        if (baseline.payload.entityType === "record") {
          const record = versionRecord(baseline.payload.after);
          if (record) historicalRecords.set(record.id, record);
        }
        if (baseline.payload.entityType === "model") {
          const model = historyModel(baseline.payload.after);
          if (model) {
            models.set(model.revision, model);
            activeModelRevision = model.revision;
          }
        }
      }
    }
    const previousModelRevision = activeModelRevision;
    if (payload.entityType === "model") {
      for (const value of [payload.before, payload.after]) {
        const model = historyModel(value);
        if (model) {
          models.set(model.revision, model);
          activeModelRevision = model.revision;
        }
      }
    }
    const beforeRecord =
      payload.entityType === "record" ? versionRecord(payload.before) : null;
    const afterRecord =
      payload.entityType === "record" ? versionRecord(payload.after) : null;
    const selectedRecord =
      target.type === "record" &&
      payload.entityType === "record" &&
      (payload.entityId === target.id ||
        [beforeRecord, afterRecord].some(
          (record) =>
            record?.objectId === "projectLinks" &&
            record.values.matter === target.id,
        ));
    const beforeDisplay = selectedRecord
      ? recordSide(beforeRecord, historicalRecords)
      : null;
    if (payload.entityType === "record") {
      if (afterRecord) historicalRecords.set(afterRecord.id, afterRecord);
      else if (beforeRecord) historicalRecords.delete(beforeRecord.id);
    }
    let before: { value: AuditJson | null; fields: BackOfficeField[] },
      after: typeof before;
    if (target.type === "record") {
      if (!beforeDisplay) continue;
      before = beforeDisplay;
      after = recordSide(afterRecord, historicalRecords);
    } else if (target.type === "model") {
      if (payload.entityType !== "model") continue;
      before = {
        value: historyModel(payload.before)
          ? auditJson(historyModel(payload.before))
          : null,
        fields: [],
      };
      after = {
        value: historyModel(payload.after)
          ? auditJson(historyModel(payload.after))
          : null,
        fields: [],
      };
    } else {
      const embedded = (value: AuditJson | null) => {
        if (!value || Array.isArray(value) || typeof value !== "object")
          return null;
        const views = z.array(BackOfficeViewSchema).safeParse(value.views);
        return views.success
          ? auditJson(views.data.find((view) => view.id === target.id) ?? null)
          : null;
      };
      if (payload.entityType === "view" && payload.entityId === target.id) {
        before = viewSide(payload.before, previousModelRevision);
        after = viewSide(payload.after, activeModelRevision);
      } else if (payload.entityType === "model") {
        const old = embedded(payload.before),
          next = embedded(payload.after);
        if (canonicalBackOfficeAudit(old) === canonicalBackOfficeAudit(next))
          continue;
        before = viewSide(old, previousModelRevision);
        after = viewSide(next, activeModelRevision);
      } else continue;
    }
    if (before.value === null && after.value === null) continue;
    // Server row envelopes and field-filtered displays are deliberately not
    // represented as the original signed payload.
    const originalBefore =
      target.type === "record"
        ? historyComparableRecord(payload.before)
        : payload.before;
    const originalAfter =
      target.type === "record"
        ? historyComparableRecord(payload.after)
        : payload.after;
    const redacted =
      canonicalBackOfficeAudit(before.value) !==
        canonicalBackOfficeAudit(originalBefore) ||
      canonicalBackOfficeAudit(after.value) !==
        canonicalBackOfficeAudit(originalAfter);
    result.push({
      eventId: payload.eventId,
      entityType: target.type,
      entityId: target.type === "view" ? target.id : payload.entityId,
      recordedAt: payload.recordedAt,
      actor: payload.actor,
      action: payload.action,
      modelRevision: payload.modelRevision,
      before: before.value,
      after: after.value,
      beforeFields: before.fields,
      afterFields: after.fields,
      redacted,
      payload: redacted ? null : payload,
      proof: entry.proof,
    });
  }
  return result.reverse();
}

/** The namespace of plain version item ids: the same at the firm and on a computer. */
const VERSION_NAMESPACE = "6f1d2c4e-8a3b-4e5f-9c7d-0b2a4e6c8d10";
type VersionItem = Extract<BackOfficeHistoryEntry, { source: "versions" }>;
/**
 * A record's plain versions (oldest first, as kept) as history items, newest first. Each side is filtered as
 * readableBackOfficeHistory filters a record's state, by the model and records as they are now: `records`
 * holds the record and those its relations name. The caller has decided that the record is readable.
 */
export function readableBackOfficeVersions(options: {
  versions: readonly BackOfficeRecordVersion[];
  model: BackOfficeModel;
  records: readonly HistoryRecord[];
  actor: BackOfficeActor;
  supportsField?: (field: BackOfficeField) => boolean;
  followedNow?: (id: string) => boolean;
}): VersionItem[] {
  const { actor, supportsField } = options;
  const current = new Map(options.records.map(record => [record.id, record]));
  const shown = (id: string) => {
    const record = current.get(id);
    return Boolean(record && (visibleBackOfficeRecord(record, actor) || options.followedNow?.(id)));
  };
  const side = (data: AuditJson | null): { value: AuditJson | null; fields: BackOfficeField[] } => {
    const record = historyRecord(data), now = record && current.get(record.id);
    const object = record && options.model.objects.find(object => object.id === record.objectId);
    if (!record || !now || !object) return { value: null, fields: [] };
    const fields: BackOfficeField[] = [];
    const values = Object.fromEntries(Object.entries(record.values).flatMap(([id, value]) => {
      const field = object.fields.find(field => field.id === id);
      if (!field || (supportsField && !supportsField(field)) || !fieldReadable(field, now, actor)) return [];
      fields.push(field);
      if (field.type !== "relation" || value === null) return [[id, value]];
      if (typeof value === "string") return shown(value) ? [[id, value]] : [];
      return Array.isArray(value) && value.every(item => typeof item === "string") ? [[id, value.filter(shown)]] : [];
    }));
    return { value: auditJson({ ...record, values }), fields };
  };
  return options.versions.map((version, index): VersionItem => {
    const previous = options.versions[index - 1]?.data ?? null;
    const before = side(previous), after = side(version.data);
    const record = historyRecord(version.data);
    return {
      source: "versions",
      eventId: uuidV5(`${version.recordId.toLowerCase()}\n${version.version}`, VERSION_NAMESPACE),
      entityType: "record",
      entityId: version.recordId,
      recordedAt: version.recordedAt,
      actor: version.actor,
      action: version.action,
      modelRevision: record?.schemaRevision ?? 0,
      before: before.value,
      after: after.value,
      beforeFields: before.fields,
      afterFields: after.fields,
      redacted: canonicalBackOfficeAudit(before.value) !== canonicalBackOfficeAudit(previous)
        || canonicalBackOfficeAudit(after.value) !== canonicalBackOfficeAudit(version.data),
      payload: null,
      proof: null,
    };
  }).reverse();
}

export function pageBackOfficeHistory<T extends Pick<BackOfficeHistoryItem, "eventId">>(
  items: readonly T[],
  limit = 50,
  cursor?: string | null,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Choose a history page size between 1 and 100.");
  const start = cursor
    ? items.findIndex((item) => item.eventId === cursor) + 1
    : 0;
  if (cursor && start === 0)
    throw new Error(
      "History access changed. Refresh the history before continuing.",
    );
  const page = items.slice(start, start + limit);
  return {
    items: page,
    nextCursor:
      start + page.length < items.length ? page.at(-1)!.eventId : null,
  };
}

export function backOfficeHistoryDisplayMatchesPayload(
  item: BackOfficeHistoryItem,
): boolean {
  const payload = item.payload;
  if (
    !payload ||
    item.redacted ||
    payload.eventId !== item.eventId ||
    payload.entityType !== item.entityType ||
    payload.entityId !== item.entityId ||
    payload.action !== item.action ||
    payload.recordedAt !== item.recordedAt ||
    payload.modelRevision !== item.modelRevision ||
    canonicalBackOfficeAudit(payload.actor) !==
      canonicalBackOfficeAudit(item.actor)
  )
    return false;
  const before =
    item.entityType === "record"
      ? historyComparableRecord(payload.before)
      : payload.before;
  const after =
    item.entityType === "record"
      ? historyComparableRecord(payload.after)
      : payload.after;
  return (
    canonicalBackOfficeAudit(before) ===
      canonicalBackOfficeAudit(item.before) &&
    canonicalBackOfficeAudit(after) === canonicalBackOfficeAudit(item.after)
  );
}

/** Bucket by UUID prefix so inserting a row does not shift later pages. */
export function directoryBuckets(records: readonly BackOfficeRecord[]) {
  const buckets: BackOfficeRecord[][] = Array.from({ length: 16 }, () => []);
  for (const record of records) buckets[parseInt(record.id[0], 16)].push(record);
  return buckets;
}

export function directoryBucketHashes(buckets: BackOfficeRecord[][], digest: (text: string) => string) {
  // PostgreSQL jsonb can reorder keys. Compare the canonical wire representation
  // so equivalent records have the same digest after storage and transport.
  return buckets.map(bucket => {
    const rows = bucket.map(record => canonicalBackOfficeAudit(JSON.parse(JSON.stringify(record))));
    return digest(rows.sort().join("\n"));
  });
}

export const BackOfficeDeltaSchema = BackOfficeSnapshotSchema.omit({ records: true }).extend({
  recordDelta: z.object({
    replaced: z.array(z.number().int().min(0).max(15)).max(16),
    records: z.array(BackOfficeRecordSchema),
  }),
});

export function expandDirectoryDelta(base: BackOfficeRecord[][], delta: z.infer<typeof BackOfficeDeltaSchema>): BackOfficeSnapshot {
  const { recordDelta, ...metadata } = delta;
  const replaced = new Set(recordDelta.replaced);
  if (recordDelta.records.some(record => !replaced.has(parseInt(record.id[0], 16)))) {
    throw new Error("The directory update contains an unexpected record.");
  }
  return { ...metadata, records: [...base.flatMap((bucket, index) => replaced.has(index) ? [] : bucket), ...recordDelta.records] };
}
