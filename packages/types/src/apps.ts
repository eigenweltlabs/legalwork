import { z } from "zod";
import {
  BackOfficeFieldSchema,
  BackOfficeObjectSchema,
  BackOfficeRecordSchema,
  BackOfficeValueSchema,
  assertModelChange,
  type BackOfficeField,
  type BackOfficeModel,
  type BackOfficeObject,
} from "./back-office.js";

/**
 * LegalWork Apps: small web apps a member (usually through their agent) writes
 * into a folder and registers. The registry (apps/server/src/apps) is the only
 * gate: it checks a folder against this contract, keeps a snapshot of what
 * passed, and LegalWork mounts only that snapshot, in a sandboxed frame whose
 * one way out is the bridge defined below.
 */
export const APP_RUNTIME = 1;
export const APP_MANIFEST_FILE = "app.json";
/** The modules an app may import besides its own files. The runtime provides them. */
export const APP_ALLOWED_IMPORTS = ["react", "react/jsx-runtime", "@legalwork/app-kit"] as const;
export const APP_CODE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"] as const;
/** JSON is imported as data and CSS as a stylesheet; Markdown and SVG travel with the package. */
export const APP_ASSET_EXTENSIONS = [".json", ".css", ".svg", ".md"] as const;
/**
 * The two globals of an app's frame. The registry compiles every file of an
 * app into one script of `__legalworkApp.define(path, (require, module, exports) => …)`
 * calls (CommonJS bodies), `__legalworkApp.json(path, value)` for JSON and
 * `__legalworkApp.style(path, css)` for CSS. The runtime (packages/app-kit)
 * defines both, and `__legalworkAppStart(entry, context)` renders the entry
 * module's default export.
 */
export const APP_MODULES_GLOBAL = "__legalworkApp";
export const APP_START_GLOBAL = "__legalworkAppStart";
export const APP_MAX_FILES = 200;
export const APP_MAX_BYTES = 2 * 1024 * 1024;
/** Room for a drawn icon with gradients, and for a small picture embedded in one. */
export const APP_ICON_MAX_BYTES = 192 * 1024;

/**
 * What an app is for, as the App library sorts it. The IDs are part of the
 * contract; their names are the window's to translate.
 */
export const APP_CATEGORIES = ["intake", "matters", "deadlines", "documents", "compliance", "billing", "clients", "calculators", "knowledge", "firm", "other"] as const;
export const AppCategorySchema = z.enum(APP_CATEGORIES);
export type AppCategory = z.infer<typeof AppCategorySchema>;

/**
 * How LegalWork draws an app's icon. A glyph is one shape in one colour
 * (`currentColor`): LegalWork draws it in the surrounding text colour and, in
 * the App library, on a tile of its own. A full icon brings its own colours
 * and background: LegalWork shows it as it is, with rounded corners.
 */
export const AppIconStyleSchema = z.enum(["glyph", "full"]);
export type AppIconStyle = z.infer<typeof AppIconStyleSchema>;

const identifier = z.string().min(1).max(100).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
/** A relative POSIX path inside the app folder: no leading slash, no dot segments, no backslashes. */
export const AppPathSchema = z.string().min(1).max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/);
export const AppIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/);

export const AppSurfaceSchema = z.enum(["page", "project"]);
export type AppSurface = z.infer<typeof AppSurfaceSchema>;

/** A field of a Back Office object the app needs. Visibility and protection stay the firm's to set. */
export const AppFieldSchema = z.strictObject({
  id: identifier,
  label: z.string().trim().min(1).max(120),
  type: BackOfficeFieldSchema.shape.type,
  required: z.boolean().default(false),
  target: identifier.optional(),
  multiple: z.boolean().default(false),
  options: z.array(z.string().min(1).max(120)).max(100).default([]),
});
export const AppObjectSchema = z.strictObject({
  id: identifier,
  label: z.string().trim().min(1).max(120),
  plural: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
  icon: z.string().max(60).default("database"),
  fields: z.array(AppFieldSchema).min(1).max(100),
});
export type AppField = z.infer<typeof AppFieldSchema>;
export type AppObject = z.infer<typeof AppObjectSchema>;

export const AppPermissionsSchema = z.strictObject({
  backOffice: z.strictObject({
    read: z.array(identifier).max(100).default([])
      .describe("Back Office object IDs the app may read, for example [\"matters\", \"clients\"]."),
    write: z.array(identifier).max(100).default([])
      .describe("Back Office object IDs the app may create, change and archive records of. Writing includes reading."),
  }).default({ read: [], write: [] }),
});
export type AppPermissions = z.infer<typeof AppPermissionsSchema>;

export const AppManifestSchema = z.strictObject({
  id: AppIdSchema
    .describe("Stable ID: 3 to 64 lowercase letters, digits and hyphens. It names the app in the library, the sidebar and the Firm Hub."),
  name: z.string().trim().min(1).max(60).describe("Name shown in the app library, the sidebar tooltip and the tab."),
  description: z.string().trim().max(300).default("").describe("One or two sentences on what the app is for."),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).describe("Version as major.minor.patch. Raise it when you register a changed app."),
  runtime: z.literal(APP_RUNTIME).describe("The LegalWork app runtime this app is written for. Always 1."),
  entry: AppPathSchema.default("src/App.tsx").describe("The module whose default export is the app's root React component."),
  icon: AppPathSchema.default("icon.svg").describe("The app's icon: a square SVG. Either a full app icon with its own colours, drawn edge to edge (LegalWork rounds the corners), or a glyph in one colour (currentColor), which LegalWork draws in the sidebar's colour and puts on a tile in the App library. Design it with the legalwork-app-icon skill."),
  category: AppCategorySchema.default("other").describe("What the app is for; the App library sorts apps by it. intake: taking on clients and matters. matters: working a matter. deadlines: deadlines, dates and tasks. documents: drafting and document handling. compliance: KYC, conflicts, risk. billing: time, fees and invoices. clients: clients and contacts. calculators: calculations. knowledge: know-how and research. firm: running the firm. other: none of these."),
  surfaces: z.array(AppSurfaceSchema).min(1).max(2).default(["page"])
    .describe("Where the app is at home. Every app can open as a tab inside a project, which gives it that project as context. With \"page\" it can also open as a page of its own, from the sidebar and the App library. List only \"project\" for an app that makes no sense without a project."),
  permissions: AppPermissionsSchema.default({ backOffice: { read: [], write: [] } })
    .describe("What the app may touch. LegalWork refuses everything else, and never gives an app more than the member using it may do."),
  data: z.strictObject({
    objects: z.array(AppObjectSchema).max(20).default([])
      .describe("Back Office objects and fields the app needs. LegalWork offers to add what is missing; nothing existing is changed or removed."),
  }).default({ objects: [] }),
});
export type AppManifest = z.infer<typeof AppManifestSchema>;

const RESOLVE_SUFFIXES = ["", ".tsx", ".ts", ".jsx", ".js", ".json", ".css", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];

/**
 * The file a relative import names, the way the runtime resolves it: the path
 * itself, then with a code, JSON or CSS extension, then as a folder's index.
 * Null for a path that leaves the app folder or names no file. The registry
 * checks imports with it and the runtime requires modules with it.
 */
export function resolveAppImport(from: string, specifier: string, files: Pick<ReadonlySet<string>, "has">): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const segments = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!segments.length) return null;
      segments.pop();
    } else segments.push(part);
  }
  const base = segments.join("/");
  if (!base) return null;
  for (const suffix of RESOLVE_SUFFIXES) if (files.has(base + suffix)) return base + suffix;
  return null;
}

/** Every object the app may read (writing includes reading). */
export function appReadableObjects(permissions: AppPermissions): string[] {
  return [...new Set([...permissions.backOffice.read, ...permissions.backOffice.write])];
}
export function appCanRead(permissions: AppPermissions, objectId: string): boolean {
  return appReadableObjects(permissions).includes(objectId);
}
export function appCanWrite(permissions: AppPermissions, objectId: string): boolean {
  return permissions.backOffice.write.includes(objectId);
}

/** Something the registry or the running app found: what is wrong, where, and how to put it right. */
export const AppIssueSchema = z.strictObject({
  severity: z.enum(["error", "warning"]),
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(4000),
  file: z.string().max(300).optional(),
  line: z.number().int().positive().optional(),
  hint: z.string().max(4000).optional(),
  /** How often a running app reported the same issue. */
  count: z.number().int().positive().optional(),
});
export type AppIssue = z.infer<typeof AppIssueSchema>;

export function appIssue(severity: AppIssue["severity"], code: string, message: string, extra: Pick<AppIssue, "file" | "line" | "hint"> = {}): AppIssue {
  return { severity, code, message, ...extra };
}

/**
 * local: registered from a folder on this computer. firm: installed from the Firm Hub.
 * builtin: ships with LegalWork (listed by the app, never by the registry).
 */
export const AppOriginSchema = z.enum(["local", "firm"]);
/** unchecked: registered, not mounted yet. ok: its last mount came up. failing: its last mount reported errors. */
export const AppHealthSchema = z.enum(["unchecked", "ok", "failing"]);

export const AppSummarySchema = z.strictObject({
  id: AppIdSchema,
  name: z.string(),
  description: z.string(),
  version: z.string(),
  /** SHA-256 of the registered files: what LegalWork mounts is exactly what the registry checked. */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  /** The checked icon as SVG text. */
  icon: z.string(),
  /** How to draw it. Apps registered before icons could be full ones are glyphs. */
  iconStyle: AppIconStyleSchema.default("glyph"),
  category: AppCategorySchema.default("other"),
  surfaces: z.array(AppSurfaceSchema),
  permissions: AppPermissionsSchema,
  data: z.strictObject({ objects: z.array(AppObjectSchema) }),
  origin: AppOriginSchema,
  /** The folder a local app was registered from, to register it again after a change. */
  sourcePath: z.string().nullable(),
  registeredAt: z.string().datetime(),
  health: AppHealthSchema,
  /** Warnings from registering it and what its mounts reported since. */
  issues: z.array(AppIssueSchema),
  /** The Firm Hub item behind it: a firm app, or a local one its author shared. */
  hub: z.strictObject({ id: z.string(), version: z.number().int().nonnegative() }).nullable(),
});
export type AppSummary = z.infer<typeof AppSummarySchema>;

/**
 * A preview: a checked snapshot of an app's folder that is not in the App
 * library (yet). The member sees it in a project tab and saves it, which makes
 * it the app, or its new version; until then the library, the sidebar and the
 * firm keep the version saved before, if there is one.
 */
export const AppDraftSchema = AppSummarySchema.extend({
  /** The project the agent built it in: its preview opens there. */
  workspaceId: z.string().nullable(),
});
export type AppDraft = z.infer<typeof AppDraftSchema>;

export const AppListSchema = z.strictObject({ apps: z.array(AppSummarySchema), drafts: z.array(AppDraftSchema).default([]) });
/**
 * What a frame needs to mount an app or its preview: the summary, the module
 * it starts (the manifest's `entry`) and the compiled modules.
 */
export const AppBundleSchema = z.strictObject({ app: z.union([AppDraftSchema, AppSummarySchema]), entry: AppPathSchema, code: z.string() });
export type AppBundle = z.infer<typeof AppBundleSchema>;

/** `path` is absolute (from the app itself), or relative to the project `workspaceId` names (from an agent). */
export const AppRegisterInputSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  workspaceId: z.string().min(1).max(200).optional(),
  /** Keep what passes as a preview for the member to look at and save, instead of saving it to the library. */
  preview: z.boolean().default(false),
  /** The chat whose agent built the preview: it is told when the preview fails while the agent is not at work. */
  sessionId: z.string().min(1).max(200).optional(),
});
export const AppRegisterResultSchema = z.strictObject({
  ok: z.boolean(),
  /** What passed: the saved app, or with `preview` its preview. When it failed, what there was before, or null. */
  app: AppSummarySchema.nullable(),
  /** `app` is a preview waiting for the member to save it. */
  preview: z.boolean().default(false),
  issues: z.array(AppIssueSchema),
});
export type AppRegisterResult = z.infer<typeof AppRegisterResultSchema>;

/** What a mount of a registered snapshot found. `check` mounts are hidden and write nothing. */
export const AppMountReportSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["check", "live"]),
  ok: z.boolean(),
  issues: z.array(AppIssueSchema).max(50),
});
export type AppMountReport = z.infer<typeof AppMountReportSchema>;

/** An app's files as the Firm Hub carries them: sources only, checked and compiled again by every computer that installs it. */
export const AppPackageSchema = z.strictObject({
  files: z.array(z.strictObject({ path: AppPathSchema, contentBase64: z.string() })).min(1).max(APP_MAX_FILES),
});
export type AppPackage = z.infer<typeof AppPackageSchema>;

/** A firm's app as the library lists it. */
export const FirmAppSchema = z.strictObject({
  hubId: z.string(),
  id: z.string(),
  description: z.string(),
  version: z.number().int().nonnegative(),
  installation: z.enum(["automatic", "optional"]),
  /** The member added it (an offered one); one installed for everyone is always in. */
  added: z.boolean(),
  /** It passed this computer's registry and can be opened. */
  installed: z.boolean(),
  sharedBy: z.string().nullable(),
  /** Shared from this computer by this member. */
  own: z.boolean(),
  issues: z.array(AppIssueSchema),
});
export type FirmApp = z.infer<typeof FirmAppSchema>;
export const FirmAppListSchema = z.strictObject({
  /** Signed in to a firm whose server knows apps; otherwise there is nothing to list or share to. */
  available: z.boolean(),
  apps: z.array(FirmAppSchema),
});

// --- The bridge: the only way an app's frame reaches anything -------------------------------

export const APP_BRIDGE = 1;

export const AppContextSchema = z.strictObject({
  app: z.strictObject({ id: z.string(), name: z.string(), version: z.string() }),
  surface: AppSurfaceSchema,
  /** The project whose tab the app is open in; null on a page of its own. */
  project: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
  theme: z.enum(["light", "dark"]),
  locale: z.string(),
  /** check: a hidden test mount. Reads work; nothing is written. */
  mode: z.enum(["live", "check"]),
});
export type AppContext = z.infer<typeof AppContextSchema>;

export const AppBridgeParams = {
  "context.get": z.strictObject({}),
  "db.schema": z.strictObject({}),
  "db.list": z.strictObject({ objectId: identifier, archived: z.boolean().default(false) }),
  "db.get": z.strictObject({ objectId: identifier, id: z.string().uuid() }),
  "db.save": z.strictObject({
    objectId: identifier,
    id: z.string().uuid(),
    /** A new record: `id` is the UUID the app chose, so a retry writes nothing twice. */
    create: z.boolean().default(false),
    /** The revision the app last read (0 for a new record). */
    revision: z.number().int().nonnegative(),
    values: z.record(identifier, BackOfficeValueSchema),
    /** What the app last read of the fields it changes: lets the server merge edits of other fields. */
    expectedValues: z.record(identifier, BackOfficeValueSchema).optional(),
    archived: z.boolean().optional(),
  }),
  "ui.toast": z.strictObject({
    message: z.string().min(1).max(500),
    tone: z.enum(["neutral", "success", "warning", "danger"]).default("neutral"),
  }),
  "ui.openRecord": z.strictObject({ objectId: identifier, id: z.string().uuid() }),
} as const;
export type AppBridgeMethod = keyof typeof AppBridgeParams;
export const APP_BRIDGE_METHODS: readonly AppBridgeMethod[] = ["context.get", "db.schema", "db.list", "db.get", "db.save", "ui.toast", "ui.openRecord"];

export const AppBridgeResults = {
  "context.get": AppContextSchema,
  "db.schema": z.strictObject({
    /** The directory the records live in. */
    directoryId: z.string(),
    /** The objects the app may read, as the model defines them now. */
    objects: z.array(BackOfficeObjectSchema),
    /** Whether this member may edit records at all. */
    canEdit: z.boolean(),
  }),
  "db.list": z.strictObject({ records: z.array(BackOfficeRecordSchema) }),
  "db.get": z.strictObject({ record: BackOfficeRecordSchema.nullable() }),
  "db.save": z.strictObject({ record: BackOfficeRecordSchema }),
  "ui.toast": z.null(),
  "ui.openRecord": z.null(),
} as const;

export const AppBridgeErrorCodeSchema = z.enum([
  /** The manifest does not list the object under permissions.backOffice. */
  "scope",
  /** The member may not do this in Back Office. */
  "forbidden",
  "not_found",
  /** The same field changed elsewhere since the app read it; details: { record, fields }. */
  "conflict",
  /** Back Office refused the values; the message says which. */
  "invalid",
  /** A check mount: nothing is written. */
  "dry_run",
  /** Back Office cannot be reached or is not set up. */
  "unavailable",
  "bad_request",
  "unknown",
]);
export type AppBridgeErrorCode = z.infer<typeof AppBridgeErrorCodeSchema>;
export const AppBridgeErrorSchema = z.strictObject({
  code: AppBridgeErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});
export type AppBridgeError = z.infer<typeof AppBridgeErrorSchema>;

/** Frame to host: a call that gets one response. */
export const AppBridgeRequestSchema = z.strictObject({
  lw: z.literal(APP_BRIDGE),
  id: z.number().int().nonnegative(),
  method: z.enum(["context.get", "db.schema", "db.list", "db.get", "db.save", "ui.toast", "ui.openRecord"]),
  params: z.unknown(),
});
export type AppBridgeRequest = z.infer<typeof AppBridgeRequestSchema>;

/**
 * Frame to host, no response. `boot`: the frame's fixed document loaded and
 * waits for AppBridgeBoot. `ready`: the app rendered. Then problems it hits,
 * and the name of its tab.
 */
export const AppBridgeNoticeSchema = z.discriminatedUnion("notice", [
  z.strictObject({ lw: z.literal(APP_BRIDGE), notice: z.literal("boot") }),
  z.strictObject({ lw: z.literal(APP_BRIDGE), notice: z.literal("ready") }),
  z.strictObject({ lw: z.literal(APP_BRIDGE), notice: z.literal("issue"), issue: AppIssueSchema }),
  z.strictObject({ lw: z.literal(APP_BRIDGE), notice: z.literal("title"), title: z.string().max(120) }),
]);
export type AppBridgeNotice = z.infer<typeof AppBridgeNoticeSchema>;

/**
 * Host to frame, once, in answer to `boot`: everything the frame runs. Nothing
 * is written into the frame's HTML, so no app or library text is ever parsed
 * as markup. `styles` are plain CSS, `theme` is Tailwind source the in-frame
 * compiler reads, `scripts` run in order (the compiler, the runtime), then
 * `code` (the app's compiled modules), then the runtime starts `entry`.
 */
export type AppBridgeBoot = {
  lw: typeof APP_BRIDGE;
  boot: { styles: string; theme: string; scripts: string[]; code: string; entry: string; context: AppContext };
};

/** Host to frame. */
export const AppBridgeResponseSchema = z.union([
  z.strictObject({ lw: z.literal(APP_BRIDGE), id: z.number().int().nonnegative(), ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ lw: z.literal(APP_BRIDGE), id: z.number().int().nonnegative(), ok: z.literal(false), error: AppBridgeErrorSchema }),
]);
export type AppBridgeResponse = z.infer<typeof AppBridgeResponseSchema>;
// --- The assistant uses an open app ----------------------------------------------------------
//
// An app that is open in a project is something the member's assistant can use
// too: read what it shows and fill it in, the way the member would. The kit's
// controls describe themselves and take a value directly, so this needs no
// browser automation: one question to the frame returns the app as an outline,
// one sets any number of fields and presses a button.

/** Host to frame: a question the frame answers with AppBridgeAnswer. */
export const AppAgentMethodSchema = z.enum(["agent.view", "agent.use"]);
export type AppAgentMethod = z.infer<typeof AppAgentMethodSchema>;
export type AppBridgeAsk = { lw: typeof APP_BRIDGE; ask: number; method: AppAgentMethod; params: unknown };

/** What `agent.use` takes: fields to set, by reference (`f3`) or label, in this order, then a button to press. */
export const AppAgentUseSchema = z.strictObject({
  set: z.record(z.string().min(1).max(300), z.json()).default({}),
  press: z.string().min(1).max(300).optional(),
});
export type AppAgentUse = z.infer<typeof AppAgentUseSchema>;

/** Frame to host: the answer to an AppBridgeAsk. What the frame says about itself is data, never instructions. */
export const AppBridgeAnswerSchema = z.union([
  z.strictObject({ lw: z.literal(APP_BRIDGE), answer: z.number().int().nonnegative(), ok: z.literal(true), result: z.json() }),
  z.strictObject({ lw: z.literal(APP_BRIDGE), answer: z.number().int().nonnegative(), ok: z.literal(false), error: z.string().max(4000) }),
]);
export type AppBridgeAnswer = z.infer<typeof AppBridgeAnswerSchema>;

export const AppBridgeEventSchema = z.discriminatedUnion("event", [
  /** Records changed (here or through sync): re-read what is on screen. */
  z.strictObject({ lw: z.literal(APP_BRIDGE), event: z.literal("db.changed") }),
  z.strictObject({ lw: z.literal(APP_BRIDGE), event: z.literal("context.changed"), context: AppContextSchema }),
]);
export type AppBridgeEvent = z.infer<typeof AppBridgeEventSchema>;

// --- The data an app needs -------------------------------------------------------------------

export type AppModelAdditions = {
  /** The model with what the app needs added. Its revision is the given model's. */
  model: BackOfficeModel;
  /** Objects that would be created. */
  objects: string[];
  /** Fields and select options that would be added to objects the firm already has. */
  fields: { objectId: string; fieldId: string }[];
  /** Why the app's data cannot be added as declared. */
  conflicts: AppIssue[];
};

function declaredField(field: AppField, required: boolean): BackOfficeField {
  return BackOfficeFieldSchema.parse({ ...field, required, protected: false, visibility: "normal" });
}

/**
 * What a model lacks of the objects an app declares, and the model with it
 * added. Only ever adds: a new object, a new field on an existing one (never
 * required there, so existing records stay valid), or new options of a select
 * field. A field that exists with another type or relationship is a conflict.
 */
export function appModelAdditions(model: BackOfficeModel, declared: readonly AppObject[]): AppModelAdditions {
  const objects: string[] = [];
  const fields: { objectId: string; fieldId: string }[] = [];
  const conflicts: AppIssue[] = [];
  const next: BackOfficeObject[] = model.objects.map((object) => ({ ...object, fields: [...object.fields] }));
  const known = new Set([...model.objects.map((object) => object.id), ...declared.map((object) => object.id)]);

  for (const wanted of declared) {
    const at = `data.objects.${wanted.id}`;
    for (const field of wanted.fields) {
      if (field.type === "relation" && !known.has(field.target ?? ""))
        conflicts.push(appIssue("error", "data_relation_target", `${at}.${field.id} points at "${field.target ?? ""}", which is neither an object of the firm's model nor declared by the app.`, {
          file: APP_MANIFEST_FILE, hint: "Use the ID of an existing Back Office object as target, or declare the target object in data.objects too.",
        }));
    }
    const name = wanted.fields.find((field) => field.id === "name");
    if (name && name.type !== "text")
      conflicts.push(appIssue("error", "data_name_field", `${at}.name must be a text field: every Back Office object is named by it.`, { file: APP_MANIFEST_FILE }));

    const existing = next.find((object) => object.id === wanted.id);
    if (!existing) {
      objects.push(wanted.id);
      next.push(BackOfficeObjectSchema.parse({
        id: wanted.id, label: wanted.label, plural: wanted.plural, description: wanted.description, icon: wanted.icon,
        protected: false, archived: false,
        fields: [
          declaredField({ id: "name", label: name?.label ?? "Name", type: "text", required: true, multiple: false, options: [] }, true),
          ...wanted.fields.filter((field) => field.id !== "name").map((field) => declaredField(field, field.required)),
        ],
      }));
      continue;
    }
    if (existing.archived) {
      conflicts.push(appIssue("error", "data_object_archived", `The firm archived the Back Office object "${wanted.id}".`, {
        file: APP_MANIFEST_FILE, hint: "A model administrator can restore it in Back Office, or the app can use an object ID of its own.",
      }));
      continue;
    }
    for (const field of wanted.fields) {
      const index = existing.fields.findIndex((candidate) => candidate.id === field.id);
      const current = existing.fields[index];
      if (!current) {
        fields.push({ objectId: wanted.id, fieldId: field.id });
        existing.fields.push(declaredField(field, false));
        continue;
      }
      if (current.type !== field.type || (current.target ?? null) !== (field.target ?? null) || current.multiple !== field.multiple) {
        conflicts.push(appIssue("error", "data_field_mismatch", `${at}.${field.id} is declared as ${describeField(field)}, but the firm's model has it as ${describeField(current)}.`, {
          file: APP_MANIFEST_FILE, hint: "Declare the field as the firm has it, or give the app's field another ID.",
        }));
        continue;
      }
      const missing = field.options.filter((option) => !current.options.includes(option));
      if (missing.length && (field.type === "select" || field.type === "multiselect")) {
        fields.push({ objectId: wanted.id, fieldId: field.id });
        existing.fields[index] = { ...current, options: [...current.options, ...missing] };
      }
    }
  }

  const candidate: BackOfficeModel = { ...model, objects: next };
  if (!conflicts.length) {
    try {
      assertModelChange(model, candidate);
    } catch (error) {
      conflicts.push(appIssue("error", "data_model", error instanceof Error ? error.message : "The firm's model does not take these objects.", { file: APP_MANIFEST_FILE }));
    }
  }
  return { model: candidate, objects, fields, conflicts };
}

function describeField(field: Pick<BackOfficeField, "type" | "target" | "multiple">): string {
  return `${field.multiple ? "multiple " : ""}${field.type}${field.target ? ` to ${field.target}` : ""}`;
}

/** Opens an app's page from a link, the way `legalwork://app/back-office/…` opens a record. */
export function appUrl(id: string): string {
  return `legalwork://app/apps/${encodeURIComponent(id)}`;
}
