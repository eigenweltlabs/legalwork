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
import { CalendarDaySchema, CalendarValueSchema } from "./calendar.js";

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

/** How far an app reaches into one of LegalWork's own areas. Writing includes reading. */
export const AppAccessSchema = z.enum(["none", "read", "write"]);
export type AppAccess = z.infer<typeof AppAccessSchema>;
/** The areas of LegalWork besides Back Office that an app can ask for. An app only reads the project it is open in. */
export const APP_AREAS = ["tasks", "calendar", "project"] as const;
export type AppArea = (typeof APP_AREAS)[number];

export const AppPermissionsSchema = z.strictObject({
  backOffice: z.strictObject({
    read: z.array(identifier).max(100).default([])
      .describe("Back Office object IDs the app may read, for example [\"matters\", \"clients\"]."),
    write: z.array(identifier).max(100).default([])
      .describe("Back Office object IDs the app may create, change and archive records of. Writing includes reading."),
  }).default({ read: [], write: [] }),
  tasks: AppAccessSchema.default("none")
    .describe("The member's tasks. \"read\": list and read them. \"write\": also create and change them. Leave it out for an app that uses no tasks."),
  calendar: AppAccessSchema.default("none")
    .describe("The member's calendar: the calendars of their projects and the entries that belong to no project. \"read\": list entries. \"write\": also add, change, confirm and remove entries and deadlines. Leave it out for an app that uses no calendar. The deadline calculator itself needs no permission."),
  project: z.enum(["none", "read"]).default("none")
    .describe("\"read\": the app reads what the member filled in about the project it is open in (its fields: matter number, court, client and so on) with useProject. Leave it out for an app that does not show them."),
  internet: z.boolean().default(false)
    .describe("true lets the app's code request other services over HTTPS (fetch, XMLHttpRequest, WebSocket, EventSource), for example a public API for exchange rates or the weather. The member and the firm see it in the App Store. Set it only when the app needs another service's data; leave it out otherwise. Scripts, styles, fonts and images still never load from a URL."),
});
export type AppPermissions = z.infer<typeof AppPermissionsSchema>;
/** An app that touches nothing. */
export const APP_NO_PERMISSIONS: AppPermissions = { backOffice: { read: [], write: [] }, tasks: "none", calendar: "none", project: "none", internet: false };

/**
 * App secrets: named values an app uses, like environment variables (an API
 * key such as PEP_API_KEY). The member enters a value in the App library; it
 * is kept encrypted on their computer and never reaches the app's frame, its
 * files, its console or an agent. An app names a secret in a request it makes
 * through the bridge (`web.fetch`) as `{{secrets.NAME}}`; LegalWork's server
 * puts the value in when it sends the request, only to the addresses the
 * member approved for that secret, and takes it out of the answer.
 */
export const AppSecretNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
/** An address a secret may be sent to: a host name with at least one dot, lowercase, no scheme, no port. Always over HTTPS. */
export const AppSecretHostSchema = z.string().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
/** How a secret is written into a request an app makes: `{{secrets.PEP_API_KEY}}`. */
export const appSecretPlaceholder = (name: string) => `{{secrets.${name}}}`;
/** Every secret a text names as a placeholder, in order of first mention. */
export function appSecretNames(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{secrets\.([A-Za-z0-9_]+)\}\}/g)].map((match) => match[1] ?? ""))];
}
export const AppSecretDeclarationSchema = z.strictObject({
  name: AppSecretNameSchema.describe("The secret's name, in capitals like an environment variable, e.g. \"PEP_API_KEY\". The app writes it into a request as secret(\"PEP_API_KEY\") from the kit, which stands for {{secrets.PEP_API_KEY}}."),
  description: z.string().trim().max(300).default("").describe("What the member enters, in their words, e.g. \"API key of your PEP screening account\"."),
  hosts: z.array(AppSecretHostSchema).min(1).max(10)
    .describe("The host names the secret is sent to, e.g. [\"api.pep-check.example\"]. Requests go over HTTPS only. The member approves these when they enter the value; LegalWork refuses to send it anywhere else."),
});
export type AppSecretDeclaration = z.infer<typeof AppSecretDeclarationSchema>;
/** How large a secret's value may be. */
export const APP_SECRET_MAX_BYTES = 16 * 1024;

/** How long an app's name may be. */
export const APP_NAME_MAX = 60;

export const AppManifestSchema = z.strictObject({
  id: AppIdSchema
    .describe("Stable ID: 3 to 64 lowercase letters, digits and hyphens. It names the app in the library, the sidebar and the Firm Hub."),
  name: z.string().trim().min(1).max(APP_NAME_MAX).describe("Name shown in the app library, the sidebar tooltip and the tab."),
  description: z.string().trim().max(300).default("").describe("One or two sentences on what the app is for."),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).describe("Version as major.minor.patch. Raise it when you register a changed app."),
  runtime: z.literal(APP_RUNTIME).describe("The LegalWork app runtime this app is written for. Always 1."),
  entry: AppPathSchema.default("src/App.tsx").describe("The module whose default export is the app's root React component."),
  icon: AppPathSchema.default("icon.svg").describe("The app's icon: a square SVG. Either a full app icon with its own colours, drawn edge to edge (LegalWork rounds the corners), or a glyph in one colour (currentColor), which LegalWork draws in the sidebar's colour and puts on a tile in the App library. Design it with the legalwork-app-icon skill."),
  category: AppCategorySchema.default("other").describe("What the app is for; the App library sorts apps by it. intake: taking on clients and matters. matters: working a matter. deadlines: deadlines, dates and tasks. documents: drafting and document handling. compliance: KYC, conflicts, risk. billing: time, fees and invoices. clients: clients and contacts. calculators: calculations. knowledge: know-how and research. firm: running the firm. other: none of these."),
  surfaces: z.array(AppSurfaceSchema).min(1).max(2).default(["page"])
    .describe("Where the app is at home. Every app can open as a tab inside a project, which gives it that project as context. With \"page\" it can also open as a page of its own, from the sidebar and the App library. List only \"project\" for an app that makes no sense without a project."),
  permissions: AppPermissionsSchema.default(APP_NO_PERMISSIONS)
    .describe("What the app may touch. LegalWork refuses everything else, and never gives an app more than the member using it may do."),
  secrets: z.array(AppSecretDeclarationSchema).max(20).default([])
    .refine((secrets) => new Set(secrets.map((secret) => secret.name)).size === secrets.length, "Each secret is declared once.")
    .describe("The secrets the app uses (API keys of other services), by name. The member enters each value in the App library; neither the app nor you ever see it. Declare a secret here, then write secret(\"NAME\") where a request to web.fetch needs it. Leave it out for an app that calls no other service."),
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
/** Whether the app may read, or write, the member's tasks or the projects' calendars, or read its project's details. */
export function appMay(permissions: AppPermissions, area: AppArea, access: "read" | "write"): boolean {
  return permissions[area] === "write" || (access === "read" && permissions[area] === "read");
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
 * local: the member's own, saved to their App library on this computer. firm: installed from the Firm App Store.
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
  /** The secrets it uses, as its app.json declares them. Apps registered before secrets declare none. */
  secrets: z.array(AppSecretDeclarationSchema).default([]),
  data: z.strictObject({ objects: z.array(AppObjectSchema) }),
  origin: AppOriginSchema,
  registeredAt: z.string().datetime(),
  health: AppHealthSchema,
  /** Warnings from registering it and what its mounts reported since. */
  issues: z.array(AppIssueSchema),
  /** The Firm App Store item behind it: a firm app, or a local one its author published. */
  hub: z.strictObject({
    id: z.string(),
    version: z.number().int().nonnegative(),
    /**
     * A local app's: the digest of the saved version it published. Another
     * digest than the app's own means the saved app changed since and can be
     * republished; null where that is not known (a firm app, or a publication
     * from before this was recorded).
     */
    digest: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),
    /** A local app's: the secrets its author shares with the firm's item, by name. Their values travel encrypted, apart from the app's files. */
    secrets: z.array(AppSecretNameSchema).default([]),
  }).nullable(),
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
  /** Its working copy, relative to that project, while LegalWork watches one: where an agent changes it. */
  path: z.string().nullable().optional(),
});
export type AppDraft = z.infer<typeof AppDraftSchema>;

/** A working copy's path as the agent names it: relative to the project, forward slashes, no ./ and no trailing slash. */
export function appCopyPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") || ".";
}
/** Where LegalWork writes a preview's log, in its working copy. Hidden: no part of the app, never synced, never a change to build. */
export const APP_PREVIEW_LOG = ".legalwork/preview.log";
/** The log of the preview built from the working copy at `path`, relative to the project. */
export const appPreviewLog = (path: string) => `${appCopyPath(path)}/${APP_PREVIEW_LOG}`;

/**
 * A working copy LegalWork watches while an agent changes it: a moment after
 * its files stop changing, it is checked again and becomes the preview. The
 * latest of those builds, and where its log is.
 */
export const AppBuildSchema = z.strictObject({
  /** The app the working copy holds. */
  id: z.string(),
  workspaceId: z.string(),
  /** The working copy, relative to its project. */
  path: z.string(),
  /** What each build and each start of the preview found, and what the preview wrote to its console: a file of the working copy, relative to the project. */
  log: z.string(),
  /** building: being checked now. built: the latest check passed and is the preview (or what the library has). failed: the latest check did not pass, and the preview stays as it was. */
  state: z.enum(["building", "built", "failed"]),
  /** What the latest check found. */
  issues: z.array(AppIssueSchema),
  /** The app's files that changed since the build before, relative to the working copy, as the file system reported them. */
  files: z.array(z.string()),
  /** When the latest build started. */
  at: z.string(),
});
export type AppBuild = z.infer<typeof AppBuildSchema>;

export const AppListSchema = z.strictObject({ apps: z.array(AppSummarySchema), drafts: z.array(AppDraftSchema).default([]), builds: z.array(AppBuildSchema).default([]) });
/**
 * What a frame needs to mount an app or its preview: the summary, the module
 * it starts (the manifest's `entry`) and the compiled modules.
 */
export const AppBundleSchema = z.strictObject({ app: z.union([AppDraftSchema, AppSummarySchema]), entry: AppPathSchema, code: z.string() });
export type AppBundle = z.infer<typeof AppBundleSchema>;

/**
 * The app folders a project holds under `Apps/`, whether LegalWork shows them
 * or not: a preview the member discarded, or an app that came with the project.
 * `id` and `name` are what its app.json says, null where that cannot be read.
 */
export const APPS_FOLDER = "Apps";
export const AppFolderListSchema = z.strictObject({
  folders: z.array(z.strictObject({ path: z.string(), id: z.string().nullable(), name: z.string().nullable() })),
});
export type AppFolderList = z.infer<typeof AppFolderListSchema>;

/**
 * A folder of the project `workspaceId` names, `path` relative to it, shown as a preview. What passes is never
 * saved by registering: saving it to the library is the member's choice (`POST /apps/:id/save`).
 */
export const AppRegisterInputSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  workspaceId: z.string().min(1).max(200),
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

/**
 * A working copy of a saved app, for the agent to change: the saved files
 * written to a folder of the project (`Apps/<id>` unless `path` says
 * otherwise). The member's Save makes a preview of it the new version, as
 * long as nobody saved the app since the copy was made.
 */
export const AppCopyInputSchema = z.strictObject({
  workspaceId: z.string().min(1).max(200),
  /** Relative to the project. */
  path: z.string().min(1).max(4096).optional(),
  /** Overwrite a folder that holds other files. */
  replace: z.boolean().default(false),
  /** The chat whose agent changes the copy: its changes become a preview there. */
  sessionId: z.string().min(1).max(200).optional(),
});
export const AppCopyResultSchema = z.strictObject({
  app: AppSummarySchema,
  /** The folder, relative to the project. */
  path: z.string(),
  files: z.number().int().nonnegative(),
  /** The folder held other files, which the saved version replaced. */
  replaced: z.boolean(),
});
export type AppCopyResult = z.infer<typeof AppCopyResultSchema>;

/** Whether the firm has the saved version of a local app: not published, published and current, published with changes since, or not known. */
export function publication(app: Pick<AppSummary, "origin" | "digest" | "hub">): "none" | "current" | "changed" | "unknown" {
  if (app.origin !== "local" || !app.hub) return "none";
  if (app.hub.digest === null) return "unknown";
  return app.hub.digest === app.digest ? "current" : "changed";
}

/** What a mount of a registered snapshot found. `check` mounts are hidden and write nothing. */
export const AppMountReportSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["check", "live"]),
  ok: z.boolean(),
  issues: z.array(AppIssueSchema).max(50),
});
export type AppMountReport = z.infer<typeof AppMountReportSchema>;

/** What a running app wrote to its console, in order. */
export const AppLogEntrySchema = z.strictObject({
  level: z.enum(["debug", "log", "info", "warn", "error"]),
  text: z.string(),
});
export type AppLogEntry = z.infer<typeof AppLogEntrySchema>;
/** A preview's console, as its frames heard it: written to the preview's log for the agent that builds it. */
export const AppLogInputSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["check", "live"]),
  entries: z.array(AppLogEntrySchema).min(1),
});
export type AppLogInput = z.infer<typeof AppLogInputSchema>;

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

/** A secret of an app as the App library shows it: by name, never with its value. */
export const AppSecretStateSchema = z.strictObject({
  name: AppSecretNameSchema,
  description: z.string(),
  /** Where the app's app.json asks to send it. */
  hosts: z.array(AppSecretHostSchema),
  /** Whose value the app uses: the member's own, entered on this computer; the firm's, shared with the app by whoever published it; none yet. */
  source: z.enum(["own", "firm"]).nullable(),
  /** Where that value may be sent, as approved when it was entered or shared. Null while there is none. */
  approved: z.array(AppSecretHostSchema).nullable(),
  /** A local app's: its value goes, encrypted, with the item the member published to the firm. */
  shared: z.boolean(),
});
export type AppSecretState = z.infer<typeof AppSecretStateSchema>;
export const AppSecretListSchema = z.strictObject({ secrets: z.array(AppSecretStateSchema) });
export type AppSecretList = z.infer<typeof AppSecretListSchema>;
/**
 * The member adds or changes a secret's value, and where it may be sent.
 * Without `value` only the addresses change, which needs a value already there.
 */
export const AppSecretInputSchema = z.strictObject({
  value: z.string().min(1).refine((value) => new TextEncoder().encode(value).length <= APP_SECRET_MAX_BYTES, "The value is too long.").optional(),
  hosts: z.array(AppSecretHostSchema).min(1).max(10),
});
export type AppSecretInput = z.infer<typeof AppSecretInputSchema>;
/**
 * LegalWork's card that asks the member for one of an app's keys, in the chat
 * (`legalwork_app_secret_request`, a native form) or over the app: which app
 * and which key, never a value. Its answer says only whether one is entered.
 */
export const AppSecretRequestSchema = z.strictObject({ appId: AppIdSchema, appName: z.string().min(1).max(200), name: AppSecretNameSchema });
export type AppSecretRequest = z.infer<typeof AppSecretRequestSchema>;
/** The key of a native form's metadata that makes it this card. */
export const APP_SECRET_REQUEST_METADATA = "legalworkAppSecret";
export function appSecretRequest(metadata: unknown): AppSecretRequest | null {
  if (!metadata || typeof metadata !== "object") return null;
  const parsed = AppSecretRequestSchema.safeParse(Reflect.get(metadata, APP_SECRET_REQUEST_METADATA));
  return parsed.success ? parsed.data : null;
}
/** Publishing: the secrets whose values go with the app, by name. The others stay on this computer. */
export const AppShareInputSchema = z.strictObject({ secrets: z.array(AppSecretNameSchema).max(20).default([]) });
export type AppShareInput = z.infer<typeof AppShareInputSchema>;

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

// What the bridge carries of LegalWork's own areas. Each is the area's record as an app needs it:
// nothing of how LegalWork syncs or stores it.

export const AppTaskStatusSchema = z.enum(["open", "in_progress", "done", "cancelled"]);
export type AppTaskStatus = z.infer<typeof AppTaskStatusSchema>;
export const AppTaskSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  status: AppTaskStatusSchema,
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority: z.number().int().min(0).max(4),
  tags: z.array(z.string()),
  /** A day (YYYY-MM-DD) or an ISO date-time; null for none. */
  dueDate: z.string().nullable(),
  assigneeUserId: z.string().nullable(),
  assigneeName: z.string().nullable(),
  /** The project the task belongs to; null for one in the member's inbox. */
  projectId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AppTask = z.infer<typeof AppTaskSchema>;
/** The fields of a task an app sets. Only those given change. */
export const AppTaskValuesSchema = z.strictObject({
  title: z.string().trim().min(1).max(1000).optional(),
  description: z.string().max(20000).optional(),
  status: AppTaskStatusSchema.optional(),
  priority: z.number().int().min(0).max(4).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  dueDate: z.string().min(1).max(40).nullable().optional(),
  assigneeUserId: z.string().min(1).max(200).nullable().optional(),
  projectId: z.string().min(1).max(200).nullable().optional(),
});
export type AppTaskValues = z.infer<typeof AppTaskValuesSchema>;

/**
 * What the deadline calculator takes: the rule and the facts it needs. The
 * calculator itself (apps/server/src/calendar/deadline-rules.ts) checks them
 * and says which are missing, so the bridge passes them as they are.
 */
export const AppDeadlineInputSchema = z.record(z.string().min(1).max(60), z.json());
export type AppDeadlineInput = z.infer<typeof AppDeadlineInputSchema>;
/** A calculated deadline with how it was reached: the steps, the sources and the rules' version. */
export const AppDeadlineCalculationSchema = z.strictObject({
  rule: z.string(),
  /** The last day of the period. */
  deadlineDay: CalendarDaySchema,
  /** The instant the deadline passes, as an ISO date-time. */
  cutoff: z.string(),
  timeZone: z.string(),
  /** How the day was reached, step by step. */
  trace: z.array(z.string()),
  /** The statutes and official calendars the rule rests on. */
  sources: z.array(z.string()),
  /** The tested rules that calculated it, and their version. */
  skill: z.string(),
  version: z.string(),
  input: AppDeadlineInputSchema,
});
export type AppDeadlineCalculation = z.infer<typeof AppDeadlineCalculationSchema>;
export const AppDeadlineRuleSchema = z.strictObject({
  rule: z.string(),
  jurisdiction: z.string(),
  /** The time zone the rule always uses; null where the court's zone must be given. */
  timeZone: z.string().nullable(),
  sources: z.array(z.string()),
});
export type AppDeadlineRule = z.infer<typeof AppDeadlineRuleSchema>;

/** What the calendar holds in a span of days: entries and deadlines, and tasks that are due. */
export const AppCalendarEntrySchema = z.strictObject({
  /** This occurrence. A repeating entry has one per day it falls on. */
  id: z.string(),
  /** The calendar entry (or task) behind it. */
  itemId: z.string(),
  kind: z.enum(["event", "deadline", "journal", "freebusy", "task"]),
  title: z.string(),
  start: z.string(),
  end: z.string().nullable(),
  allDay: z.boolean(),
  timeZone: z.string(),
  status: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string(),
  /** An entry that belongs to no project: it is kept with the member's assistant and shows in the Calendar like every other. */
  general: z.boolean(),
  /** A member confirmed the entry. A deadline an app adds starts unconfirmed. */
  verified: z.boolean(),
  recurring: z.boolean(),
  /** How often the entry was saved: a change names the revision it was made from. Null for a due task, which is changed as a task. */
  revision: z.number().int().nonnegative().nullable(),
  /** calculated: by the deadline calculator, with its calculation. manual: entered. imported: from a calendar file. task: a task's due date. */
  origin: z.enum(["calculated", "manual", "imported", "task"]),
  calculation: AppDeadlineCalculationSchema.nullable(),
});
export type AppCalendarEntry = z.infer<typeof AppCalendarEntrySchema>;
/** The project whose calendar an entry goes to. Left out: the project of the app's tab. Null, or left out on a page of its own: no project. */
const calendarProject = z.string().min(1).max(200).nullable().optional();
/** The entry a change is made to, as the app last read it. */
const calendarTarget = { itemId: z.string().uuid(), projectId: z.string().min(1).max(200), revision: z.number().int().nonnegative() };
/** The fields of a calendar entry an app changes. Only those given change. */
export const AppCalendarValuesSchema = z.strictObject({
  title: z.string().trim().min(1).max(1000).optional(),
  description: z.string().max(20000).optional(),
  start: CalendarValueSchema.optional(),
  end: CalendarValueSchema.nullable().optional(),
  timeZone: z.string().min(1).max(100).optional(),
  /** Minutes before the entry at which LegalWork reminds. */
  reminders: z.array(z.number().int().min(0).max(525600)).max(20).optional(),
  status: z.enum(["active", "completed", "cancelled"]).optional(),
  /** Why a calculated deadline gets another day by hand: LegalWork asks for it and keeps it with the entry. */
  reason: z.string().trim().min(1).max(4000).optional(),
  /** The calculator calculates the deadline again from these facts; its day and time zone are then the calculator's. */
  input: AppDeadlineInputSchema.optional(),
});
export type AppCalendarValues = z.infer<typeof AppCalendarValuesSchema>;
/** A project of the member, as an app offers it for choosing. */
export const AppProjectSchema = z.strictObject({ id: z.string(), name: z.string() });
export type AppProject = z.infer<typeof AppProjectSchema>;

/**
 * One field of what the member filled in about a project, as an app reads it.
 * A field that names Back Office records gives their names: the records
 * themselves an app reads only with permissions.backOffice.
 */
export const AppProjectFieldSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  type: z.enum(["text", "number", "date", "select", "record"]),
  /** A date as YYYY-MM-DD; for "record" the records' names, joined. Null when the member left it empty. */
  value: z.union([z.string(), z.number(), z.null()]),
  records: z.array(z.strictObject({ objectId: z.string(), id: z.string(), name: z.string() })),
  /** "record": how many records it names that the member cannot open here (another directory, removed). */
  unavailable: z.number().int().min(0),
});
export type AppProjectField = z.infer<typeof AppProjectFieldSchema>;
export const AppProjectDetailsSchema = AppProjectSchema.extend({ fields: z.array(AppProjectFieldSchema) });
export type AppProjectDetails = z.infer<typeof AppProjectDetailsSchema>;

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
  /** Text for the chat beside the app's tab. It lands in the message box; the member sends it. */
  "ui.askAssistant": z.strictObject({ prompt: z.string().trim().min(1) }),
  /** The Back Office records the project of the app's tab is assigned to (its matter, its client), as far as the app may read them. */
  "project.records": z.strictObject({}),
  /** The project the app is open in, with its fields; null on a page of its own. Needs permissions.project. */
  "project.details": z.strictObject({}),
  /** Every task (with `projectId`: that project's), whatever its status unless `statuses` names some. */
  "tasks.list": z.strictObject({
    projectId: z.string().min(1).max(200).optional(),
    statuses: z.array(AppTaskStatusSchema).min(1).max(4).optional(),
  }),
  "tasks.get": z.strictObject({ id: z.string().min(1).max(200) }),
  "tasks.save": z.strictObject({
    id: z.string().min(1).max(200),
    /** A new task: `id` is the UUID the app chose, so a retry creates nothing twice. */
    create: z.boolean().default(false),
    values: AppTaskValuesSchema,
  }),
  "ui.openTask": z.strictObject({ id: z.string().min(1).max(200) }),
  "deadlines.rules": z.strictObject({}),
  /** Calculates and stores nothing. */
  "deadlines.calculate": z.strictObject({ input: AppDeadlineInputSchema }),
  /** The member's projects, for an app that lets them choose one. */
  "projects.list": z.strictObject({}),
  /** `projectId`: that project's calendar. Else `scope` "project": the calendar of the project the app's tab is in; "all": everything. Both left out: the project's in a project tab, everything on a page of its own. */
  "calendar.list": z.strictObject({ from: CalendarDaySchema, to: CalendarDaySchema, scope: z.enum(["project", "all"]).optional(), projectId: z.string().min(1).max(200).optional() }),
  /** An entry in the calendar. `id` is the UUID the app chose. */
  "calendar.add": z.strictObject({
    id: z.string().uuid(),
    projectId: calendarProject,
    title: z.string().trim().min(1).max(1000),
    description: z.string().max(20000).default(""),
    kind: z.enum(["event", "deadline"]).default("deadline"),
    start: CalendarValueSchema,
    end: CalendarValueSchema.nullable().optional(),
    timeZone: z.string().min(1).max(100).optional(),
    /** Minutes before the entry at which LegalWork reminds. */
    reminders: z.array(z.number().int().min(0).max(525600)).max(20).optional(),
  }),
  /** A deadline the calculator calculates from `input` and enters with that calculation. */
  "calendar.addDeadline": z.strictObject({
    id: z.string().uuid(),
    projectId: calendarProject,
    title: z.string().trim().min(1).max(1000),
    description: z.string().max(20000).default(""),
    input: AppDeadlineInputSchema,
    reminders: z.array(z.number().int().min(0).max(525600)).max(20).optional(),
  }),
  /** Changes an entry. Refused with "conflict" when it was saved since the app read it. */
  "calendar.update": z.strictObject({ ...calendarTarget, values: AppCalendarValuesSchema }),
  /** The member confirms the entry: it no longer needs review. */
  "calendar.confirm": z.strictObject(calendarTarget),
  /** Moves the entry to the Calendar's trash, where the member can restore it. */
  "calendar.remove": z.strictObject(calendarTarget),
  /**
   * A request to another service, sent by LegalWork's server over HTTPS. The
   * URL, header values and body may name the app's secrets as
   * `{{secrets.NAME}}`: the server puts each value in, sends the request only
   * to an address the member approved for every secret it names (or, naming
   * none, for one of the app's secrets), and takes the values out of the answer.
   */
  "web.fetch": z.strictObject({
    url: z.string().min(1).max(8192),
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
    headers: z.record(z.string().min(1).max(200), z.string().max(8192)).default({}),
    body: z.string().max(4 * 1024 * 1024).nullable().default(null),
  }),
} as const;
export type AppBridgeMethod = keyof typeof AppBridgeParams;
/** Every call of the bridge. The request schema below takes exactly these. */
const BRIDGE_METHODS = [
  "context.get", "db.schema", "db.list", "db.get", "db.save", "ui.toast", "ui.openRecord", "ui.askAssistant",
  "project.records", "project.details", "tasks.list", "tasks.get", "tasks.save", "ui.openTask",
  "deadlines.rules", "deadlines.calculate", "calendar.list", "calendar.add", "calendar.addDeadline",
  "calendar.update", "calendar.confirm", "calendar.remove", "projects.list", "web.fetch",
] as const satisfies readonly AppBridgeMethod[];
export const APP_BRIDGE_METHODS: readonly AppBridgeMethod[] = BRIDGE_METHODS;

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
  "ui.askAssistant": z.null(),
  "project.records": z.strictObject({ records: z.array(BackOfficeRecordSchema) }),
  "project.details": z.strictObject({ project: AppProjectDetailsSchema.nullable() }),
  "tasks.list": z.strictObject({ tasks: z.array(AppTaskSchema) }),
  "tasks.get": z.strictObject({ task: AppTaskSchema.nullable() }),
  "tasks.save": z.strictObject({ task: AppTaskSchema }),
  "ui.openTask": z.null(),
  "deadlines.rules": z.strictObject({ rules: z.array(AppDeadlineRuleSchema) }),
  "deadlines.calculate": z.strictObject({ calculation: AppDeadlineCalculationSchema }),
  "calendar.list": z.strictObject({ entries: z.array(AppCalendarEntrySchema) }),
  "calendar.add": z.strictObject({ entry: AppCalendarEntrySchema }),
  "calendar.addDeadline": z.strictObject({ entry: AppCalendarEntrySchema }),
  "calendar.update": z.strictObject({ entry: AppCalendarEntrySchema }),
  "calendar.confirm": z.strictObject({ entry: AppCalendarEntrySchema }),
  "calendar.remove": z.null(),
  "projects.list": z.strictObject({ projects: z.array(AppProjectSchema) }),
  /** The answer as text. Header names are lowercase; no secret's value is in either. */
  "web.fetch": z.strictObject({ status: z.number().int(), statusText: z.string(), headers: z.record(z.string(), z.string()), body: z.string() }),
} as const satisfies Record<AppBridgeMethod, z.ZodType>;

export const AppBridgeErrorCodeSchema = z.enum([
  /** The manifest does not ask for it: the object under permissions.backOffice, or permissions.tasks or .calendar. */
  "scope",
  /** The member may not do this in Back Office. */
  "forbidden",
  "not_found",
  /** Changed elsewhere since the app read it. A record: the same field, details: { record, fields }. A calendar entry: read it again. */
  "conflict",
  /** LegalWork refused the values, or the calculator the facts given; the message says which. */
  "invalid",
  /** A check mount: nothing is written. */
  "dry_run",
  /** LegalWork cannot do this now or here: Back Office cannot be reached, or the call needs the project of a tab and the app is on a page of its own. */
  "unavailable",
  /** A secret the request names has no value yet: the member enters it in the App library. details: { name }. */
  "secret_missing",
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
  method: z.enum(BRIDGE_METHODS),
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
  z.strictObject({ lw: z.literal(APP_BRIDGE), notice: z.literal("log"), entries: z.array(AppLogEntrySchema).min(1) }),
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

/** What an app reads through the bridge and is told about when it changes. `project`: what the project of its tab is assigned to. */
export const AppDataAreaSchema = z.enum(["records", "tasks", "calendar", "project"]);
export type AppDataArea = z.infer<typeof AppDataAreaSchema>;

export const AppBridgeEventSchema = z.discriminatedUnion("event", [
  /** Data changed (here or through sync): re-read what is on screen. `areas` names what changed; left out, everything may have. */
  z.strictObject({ lw: z.literal(APP_BRIDGE), event: z.literal("db.changed"), areas: z.array(AppDataAreaSchema).min(1).optional() }),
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
