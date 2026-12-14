// The contract between the Eigenwelt platform and a firm's own data service
// (data-service/self-hosted; docs/data-service.md). The data service only ever calls the platform,
// never the reverse: it pairs once, then fetches our signing keys, the firm's
// directory, revoked members and intake's handed-over tasks, and reports its
// health and workflows. LegalWork and the platform's pages call the data
// service with short-lived data tokens we sign.

import { z } from "zod";

// --- Data tokens --------------------------------------------------------------

/** The audience of every data token. A platform route never accepts one. */
export const DATA_TOKEN_AUDIENCE = "eigenwelt-data";
export const DATA_TOKEN_TTL_SECONDS = 15 * 60;

export const DataPlanSchema = z.object({
  entitled: z.boolean(),
  features: z.array(z.string().max(64)).max(64),
  adminDashboard: z.boolean(),
});

/**
 * What a data token says. The data service checks the signature against our
 * published keys, that `org` is the firm it serves, and that the member is not
 * on the revocation list; it asks nothing else.
 */
export const DataTokenClaimsSchema = z.object({
  iss: z.string().url(),
  aud: z.literal(DATA_TOKEN_AUDIENCE),
  sub: z.string().min(1).max(256),
  org: z.string().min(1).max(256),
  orgName: z.string().max(512),
  /** Clerk's role: "org:admin" or "org:member". */
  role: z.string().min(1).max(64),
  /** LegalWork, or the platform's web pages in the member's browser. */
  via: z.enum(["desktop", "browser"]),
  plan: DataPlanSchema,
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
  jti: z.string().min(16).max(64),
});
export type DataTokenClaims = z.infer<typeof DataTokenClaimsSchema>;

/**
 * Where LegalWork (or a platform page) reaches the firm's data, and with what.
 * Present in sign-in and refresh answers only for a firm whose data lives at
 * its own data service.
 */
export const DataServiceAccessSchema = z.object({
  url: z.string().url(),
  token: z.string().min(1),
  /** Epoch millis. */
  expiresAt: z.number().int().positive(),
});
export type DataServiceAccess = z.infer<typeof DataServiceAccessSchema>;

// --- Connecting a data service -------------------------------------------------------------

/**
 * A data service has its own Ed25519 key. It signs every data-plane request
 * with a short JWT bound to the request's method and path (as DPoP does), and
 * Eigenwelt knows it by the key's RFC 7638 thumbprint. No shared secret exists.
 */
export const DATA_REQUEST_TOKEN_TYPE = "data-service-request+jwt";
export const DATA_PLANE_AUDIENCE = "eigenwelt-data-plane";
/** The longest a request token may live; the data service signs each for 60 seconds. */
export const DATA_REQUEST_TOKEN_MAX_SECONDS = 120;

/**
 * What a data service's request token names of the request's body (`bh`):
 * SHA-256 of the exact body text, base64url. Eigenwelt refuses a body that
 * does not match, so a proxy on the way (a TLS-inspecting one, say) cannot
 * change what a signed request says, only drop it.
 */
export async function dataRequestBodyHash(body: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The public half of an Ed25519 key as in a JWK (`x`, base64url). */
const Ed25519PublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * POST /api/data-plane/enroll, signed with the key it registers: the data
 * service asks to be connected. A firm admin approves it with the code it
 * shows; until then it is connected to nothing (RFC 8628's device flow).
 */
export const DataEnrollRequestSchema = z.object({
  publicKey: Ed25519PublicKeySchema,
  /** Where LegalWork and the platform's pages reach this data service (HTTPS). */
  dataURL: z.string().url().max(2048),
  version: z.string().min(1).max(64),
  /** The firm whose data this data service already holds, or null while it is empty. */
  holdsOrgId: z.string().min(1).max(128).nullable(),
  /** The connect token a firm admin created on the Data service page (DATA_SERVICE_CONNECT_TOKEN). */
  connectToken: z.string().min(1).max(256),
});
export type DataEnrollRequest = z.infer<typeof DataEnrollRequestSchema>;

export const DataEnrollResponseSchema = z.object({
  id: z.string().uuid(),
  /** What a firm admin enters on the Data service page, e.g. "BDKM-QTWZ". */
  userCode: z.string(),
  /** The key's fingerprint, which the page shows next to the address for comparison. */
  fingerprint: z.string(),
  expiresAt: z.string(),
  /** How often to ask whether an admin approved, in seconds. */
  interval: z.number().int().positive(),
});
export type DataEnrollResponse = z.infer<typeof DataEnrollResponseSchema>;

/** What an approved data service needs to serve the firm. */
export const DataConnectionSchema = z.object({
  orgId: z.string(),
  orgName: z.string(),
  /** The `iss` of the firm's data tokens. */
  issuer: z.string().url(),
  /** Where our signing keys are published. */
  jwksURL: z.string().url(),
  /** The origin of the platform's web pages, which call the data service from the browser. */
  platformOrigin: z.string().url(),
  /** True when the firm had data with us that the data service must copy first. */
  moveRequired: z.boolean(),
  /** The approval it is connected under; it names it (`cid`) in every call it signs. */
  connectionId: z.string().uuid(),
});
export type DataConnection = z.infer<typeof DataConnectionSchema>;

/** POST /api/data-plane/enroll/:id, signed: whether a firm admin approved yet. */
export const DataEnrollStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("approved"), connection: DataConnectionSchema }),
]);
export type DataEnrollStatus = z.infer<typeof DataEnrollStatusSchema>;

/**
 * How people compare a data service's key: the first 12 bytes of its RFC 7638
 * thumbprint in hex, in groups of four, e.g. "3F2A 91C0 7B44 0E1D 5A6C 22F9".
 */
export function dataServiceFingerprint(keyId: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let bits = 0;
  let value = 0;
  let hex = "";
  for (const char of keyId) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error("not a key thumbprint");
    value = (value << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      hex += ((value >> bits) & 0xff).toString(16).padStart(2, "0");
      if (hex.length === 24) break;
    }
  }
  return hex.toUpperCase().match(/.{4}/g)?.join(" ") ?? "";
}

// --- The directory ------------------------------------------------------------------

export const TaskVisibilitySchema = z.enum(["everyone", "assignee_and_admins"]);
export const DirectoryTaskStatusSchema = z.enum(["open", "in_progress", "done", "cancelled"]);

/** What the data service knows about our records: names, roles, intake addresses. */
export const DataDirectorySchema = z.object({
  firm: z.object({
    orgId: z.string(),
    name: z.string(),
    plan: DataPlanSchema,
    /** Who sees a task filed from LegalWork (intake settings). */
    desktopVisibility: TaskVisibilitySchema,
  }),
  users: z.array(z.object({ userId: z.string(), name: z.string().nullable(), email: z.string().nullable() })),
  members: z.array(z.object({ userId: z.string(), role: z.string() })),
  taskSources: z.array(z.object({
    endpointId: z.string().uuid(),
    name: z.string(),
    visibility: TaskVisibilitySchema,
    initialStatus: DirectoryTaskStatusSchema,
    maxAttachmentBytes: z.number().int().nonnegative(),
    maxSubmissionBytes: z.number().int().nonnegative(),
  })),
});
export type DataDirectory = z.infer<typeof DataDirectorySchema>;

// --- Tasks intake hands over --------------------------------------------------------------

export const HandoverTaskSchema = z.object({
  task: z.object({
    id: z.string().uuid(),
    orgId: z.string(),
    endpointId: z.string().uuid().nullable(),
    submissionId: z.string().uuid().nullable(),
    title: z.string(),
    description: z.string(),
    dueDate: z.string().nullable(),
    status: DirectoryTaskStatusSchema,
    priority: z.number().int().min(0).max(4),
    assigneeUserId: z.string().nullable(),
    assignmentNote: z.string().nullable(),
    workflowHubItemId: z.string().uuid().nullable(),
    workflowVersion: z.number().int().nullable(),
  }),
  submission: z.object({
    id: z.string().uuid(),
    channel: z.enum(["email", "api"]),
    senderEmail: z.string().nullable(),
    authResults: z.unknown(),
    rawPayload: z.unknown(),
    permissionDecision: z.enum(["allowed", "rejected"]),
    permissionReason: z.string(),
    receivedAt: z.string(),
  }).nullable(),
});
export type HandoverTask = z.infer<typeof HandoverTaskSchema>;

export const HandoverItemSchema = z.object({
  id: z.string().uuid(),
  payload: HandoverTaskSchema,
  files: z.array(z.object({ idx: z.number().int().nonnegative(), filename: z.string(), contentType: z.string(), size: z.number().int().nonnegative() })),
});
export type HandoverItem = z.infer<typeof HandoverItemSchema>;

// --- The state the data service polls ----------------------------------------------------------

export const DataServiceStatusSchema = z.enum(["invited", "moving", "active", "disabled"]);

/** GET /api/data-plane/state?directory=<hash> — everything the data service follows. */
export const DataStateResponseSchema = z.object({
  status: DataServiceStatusSchema,
  /** Omitted when it still matches the hash the data service sent. */
  directory: DataDirectorySchema.optional(),
  directoryHash: z.string(),
  /** Members whose data tokens issued before the instant no longer count. */
  revocations: z.array(z.object({ userId: z.string(), revokedBefore: z.string() })),
  handover: z.array(HandoverItemSchema),
  /** Absent from platforms before updates: nothing to update to. */
  update: z.lazy(() => DataUpdateAnswerSchema).optional(),
});
export type DataStateResponse = z.infer<typeof DataStateResponseSchema>;

/** Sent with every state poll: what the operators and LegalWork's sign-in need to know. */
export const DataStatusReportSchema = z.object({
  version: z.string().min(1).max(64),
  /** The firm's policy revision, handed to LegalWork at sign-in. */
  policyRevision: z.number().int().nonnegative(),
  database: z.boolean(),
  storage: z.boolean(),
  /** What the firm's updater last reported, if it runs one. */
  updater: z.lazy(() => DataUpdaterStatusSchema).optional(),
});
export type DataStatusReport = z.infer<typeof DataStatusReportSchema>;

/** PUT /api/data-plane/workflows — the workflows intake triage may pick. */
export const DataWorkflowReportSchema = z.object({
  workflows: z.array(z.object({
    hubItemId: z.string().uuid(),
    name: z.string().max(512),
    description: z.string().max(8192).nullable(),
    version: z.number().int().nonnegative(),
  })).max(1000),
});
export type DataWorkflowReport = z.infer<typeof DataWorkflowReportSchema>;

/**
 * PUT /api/data-plane/calendar-feeds — the calendar subscription links the firm's
 * data service has, by hash and member (nothing of the calendars), so calendar apps
 * that ask Eigenwelt are sent on to it.
 */
export const DataCalendarFeedReportSchema = z.object({
  feeds: z.array(z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/), userId: z.string().min(1).max(256) })).max(20_000),
});
export type DataCalendarFeedReport = z.infer<typeof DataCalendarFeedReportSchema>;

// --- Moving a hosted firm's data ------------------------------------------------------------------

/**
 * The firm-data tables in the order a copy must insert them (parents first).
 * The Back Office revision history stays with us: it is sealed with our audit
 * keys and pinned to our signing identity. The firm's data service begins its
 * own signed history with its own keys, whose baseline embeds the copied audit
 * rows; the signed history before the move is available as an export.
 */
export const DATA_EXPORT_TABLES = [
  "projects",
  "project_members",
  "project_calendars",
  "project_calendar_history",
  "project_files",
  "project_file_removals",
  "project_blob_chunks",
  "dms_folders",
  "dms_folder_members",
  "dms_files",
  "dms_revisions",
  "dms_chunks",
  "dms_blobs",
  "dms_audit",
  "project_folders",
  "project_items",
  "calendar_feeds",
  "calendar_reminders",
  "calendar_reminder_deliveries",
  "hub_items",
  "hub_secrets",
  "org_storage_connections",
  "org_policies",
  "org_policy_revisions",
  "org_policy_secrets",
  "desktop_settings",
  "intake_tasks",
  "intake_task_notes",
  "intake_attachments",
  "back_office_models",
  "back_office_records",
  "native_record_links",
  "native_link_receipts",
  "back_office_operations",
  "back_office_audit",
  "back_office_files",
  "back_office_history_releases",
  "back_office_erasures",
  "back_office_record_versions",
  "back_office_time_states",
  "back_office_invoice_numbers",
  "back_office_external_sources",
  "back_office_external_records",
  "back_office_external_passes",
] as const;
export type DataExportTable = (typeof DATA_EXPORT_TABLES)[number];

/** The directory relations a copy also carries: the submissions behind the tasks. */
export const DATA_EXPORT_DIRECTORY = ["data_dir_submissions"] as const;

export const DATA_EXPORT_PAGE_SIZE = 500;

/**
 * The export request's header with the public half of the data service's move
 * key (X25519, base64url). Secrets in the page are sealed to it, so no proxy on
 * the way can read them (secrets/moving.ts).
 */
export const DATA_MOVE_KEY_HEADER = "x-data-move-key";

/** GET /api/data-plane/export?table=&offset= — one page of the firm's rows, as Postgres renders them. */
export const DataExportPageSchema = z.object({
  table: z.string(),
  rows: z.array(z.record(z.string(), z.unknown())),
  /** Object-store keys the rows refer to, for the copy to fetch. */
  objectKeys: z.array(z.string()),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type DataExportPage = z.infer<typeof DataExportPageSchema>;

// --- Updates ----------------------------------------------------------------------

/** A released version: major.minor.patch, with an optional pre-release ("1.4.0-rc.1"). */
export const DATA_SERVICE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Orders two released versions; null when either is no released version (a local
 * build says "development"). A pre-release comes before its release.
 */
export function compareDataServiceVersions(a: string, b: string): number | null {
  if (!DATA_SERVICE_VERSION_PATTERN.test(a) || !DATA_SERVICE_VERSION_PATTERN.test(b)) return null;
  const parse = (version: string) => {
    const dash = version.indexOf("-");
    const core = dash < 0 ? version : version.slice(0, dash);
    return { numbers: core.split(".").map(Number), pre: dash < 0 ? null : version.slice(dash + 1) };
  };
  const left = parse(a), right = parse(b);
  for (let index = 0; index < 3; index++) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] < right.numbers[index] ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  // Pre-releases part by part, numbers as numbers ("rc.2" before "rc.10"), as semver orders them.
  const leftParts = left.pre.split("."), rightParts = right.pre.split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const l = leftParts[index], r = rightParts[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const ln = /^\d+$/.test(l), rn = /^\d+$/.test(r);
    if (ln && rn) return Number(l) < Number(r) ? -1 : 1;
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

/**
 * A release of the data service, as Eigenwelt's release key signs it: the image
 * pinned by digest, and the oldest version still supported once it is out. The
 * platform only passes it on; the updater at the firm checks the signature itself.
 */
export const DataServiceReleaseSchema = z.object({
  version: z.string().regex(DATA_SERVICE_VERSION_PATTERN),
  image: z.string().max(512).regex(/^[a-z0-9][a-z0-9.\-_/:]*@sha256:[a-f0-9]{64}$/),
  minimum: z.string().regex(DATA_SERVICE_VERSION_PATTERN),
  releasedAt: z.string().datetime(),
}).refine((release) => (compareDataServiceVersions(release.minimum, release.version) ?? 1) <= 0, {
  // A release that supported nothing up to itself would pause every firm with no way out.
  message: "minimum must not be above version",
});
export type DataServiceRelease = z.infer<typeof DataServiceReleaseSchema>;

/**
 * Eigenwelt's release keys (Ed25519, base64url "x"): an updater at a firm runs only a release
 * one of them signed (data-service/RELEASING.md). Made on 2 December 2026.
 */
export const DATA_SERVICE_RELEASE_KEYS: readonly string[] = ["Ix8vKjlTAmbxVOvLyQwzKY3Jnm8RABsGg41_gZgYF_4"];

/** The manifest exactly as signed (its bytes, not a re-serialization) and its Ed25519 signature (base64url). */
export const SignedDataServiceReleaseSchema = z.object({
  manifest: z.string().min(2).max(4096),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export type SignedDataServiceRelease = z.infer<typeof SignedDataServiceReleaseSchema>;

/**
 * When a firm lets its data service update itself: on these days (0 = Sunday), from
 * `start` for `hours`, in the firm's time zone. A window may run past midnight.
 */
export const DataUpdateWindowSchema = z.object({
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  hours: z.number().int().min(1).max(12),
  timeZone: z.string().min(1).max(64).refine((zone) => {
    try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
  }, "unknown time zone"),
});
export type DataUpdateWindow = z.infer<typeof DataUpdateWindowSchema>;

/** Whether `now` falls in the window, in the window's time zone. */
export function inDataUpdateWindow(window: DataUpdateWindow, now: Date): boolean {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: window.timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((part) => [part.type, part.value]));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const [hour, minute] = window.start.split(":").map(Number);
  const start = hour * 60 + minute, end = start + window.hours * 60;
  // Started today, or started yesterday and still running past midnight.
  return (window.days.includes(day) && minutes >= start && minutes < end)
    || (window.days.includes((day + 6) % 7) && minutes + 24 * 60 < end);
}

/** What the updater at the firm last did, as the data service reports it to Eigenwelt. */
export const DataUpdaterStatusSchema = z.object({
  state: z.enum(["idle", "verifying", "pulling", "swapping", "checking", "updated", "rolled_back", "refused", "failed"]),
  /** The version it is working on or finished with. */
  version: z.string().max(64).nullable(),
  message: z.string().max(500).nullable(),
  at: z.string().datetime(),
  /**
   * The highest oldest-supported version a signed release named so far: the
   * updater installs nothing older. The firm's data service keeps it and hands
   * it back, so it outlives the updater's restarts; Eigenwelt cannot lower it.
   */
  floor: z.string().regex(DATA_SERVICE_VERSION_PATTERN).nullable().optional(),
});
export type DataUpdaterStatus = z.infer<typeof DataUpdaterStatusSchema>;

/** The poll answer's part about updates: the newest release, the one to run now, and the oldest still supported. */
export const DataUpdateAnswerSchema = z.object({
  latest: SignedDataServiceReleaseSchema.nullable(),
  target: SignedDataServiceReleaseSchema.nullable(),
  minimum: z.string().regex(DATA_SERVICE_VERSION_PATTERN).nullable(),
});
export type DataUpdateAnswer = z.infer<typeof DataUpdateAnswerSchema>;
