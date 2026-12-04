import { BackOfficeModelSchema, BackOfficeRecordSchema, z } from "@legalwork/types/back-office";
import {
  APP_BRIDGE, AppBridgeParams, AppBridgeRequestSchema, appCanRead, appCanWrite,
  type AppBridgeError, type AppBridgeRequest, type AppBridgeResponse, type AppContext, type AppSummary,
} from "@legalwork/types/apps";

import { LegalworkServerError, LegalworkTransportError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";

/**
 * The host side of an app's bridge: every call an app's frame makes arrives
 * here as a message, is checked against the contract and the app's declared
 * permissions, and only then forwarded to the Back Office routes the app
 * window itself uses. The frame never sees the server, a token or an object
 * of this window; it gets plain data back.
 */
export type AppBridgeHost = {
  client: Pick<LegalworkServerClient, "backOffice">;
  app: Pick<AppSummary, "id" | "permissions">;
  mode: AppContext["mode"];
  context: () => AppContext;
  toast: (message: string, tone: z.infer<(typeof AppBridgeParams)["ui.toast"]>["tone"]) => void;
  openRecord: (objectId: string, id: string) => void;
  /** A record was written through this bridge. */
  onSaved: () => void;
};

/** What the schema read answers, as far as apps need it. */
export const AppDirectorySchema = z.object({
  directoryId: z.string().optional(),
  model: BackOfficeModelSchema,
  permissions: z.object({ edit: z.boolean(), model: z.boolean() }),
});
export type AppDirectory = z.infer<typeof AppDirectorySchema>;

const RecordReplySchema = z.object({ record: BackOfficeRecordSchema });
const RecordsReplySchema = z.object({ records: z.array(BackOfficeRecordSchema) });
const RecordPageSchema = z.object({ rows: z.array(z.object({ record: BackOfficeRecordSchema })) });
const FieldConflictSchema = z.object({ record: BackOfficeRecordSchema, fields: z.array(z.string()) });

/** The directory is switching account or updating: nothing the app or the member did wrong. */
const DIRECTORY_MOVED = ["back_office_account_changed", "back_office_directory_changed", "back_office_replica_changed"];

class BridgeFailure extends Error {
  constructor(readonly failure: AppBridgeError) {
    super(failure.message);
  }
}

/** A Back Office reply the bridge relies on. One that does not fit is LegalWork's problem, never the app's `bad_request`. */
function reply<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BridgeFailure({ code: "unknown", message: "Back Office answered in a form LegalWork does not know." });
  return parsed.data;
}

/** Null when the app declared the object for this call; otherwise the refusal, naming the app.json key to add it to. */
export function appScopeError(app: Pick<AppSummary, "id" | "permissions">, access: "read" | "write", objectId: string): AppBridgeError | null {
  if (access === "read" ? appCanRead(app.permissions, objectId) : appCanWrite(app.permissions, objectId)) return null;
  return {
    code: "scope",
    message: access === "read"
      ? `The app "${app.id}" may not read "${objectId}". Add "${objectId}" to permissions.backOffice.read (or .write) in app.json and register the app again.`
      : `The app "${app.id}" may not change "${objectId}". Add "${objectId}" to permissions.backOffice.write in app.json and register the app again.`,
  };
}

/** A failed call as the app sees it. Server messages are written for members, so they pass through. */
export function appBridgeError(error: unknown): AppBridgeError {
  if (error instanceof BridgeFailure) return error.failure;
  if (error instanceof z.ZodError)
    return { code: "bad_request", message: error.issues.map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`).join("; ") };
  if (error instanceof LegalworkTransportError) return { code: "unavailable", message: t("apps.bridge.unavailable") };
  if (!(error instanceof LegalworkServerError)) return { code: "unknown", message: error instanceof Error ? error.message : String(error) };
  const { status, code, message } = error;
  if (DIRECTORY_MOVED.includes(code) || [408, 429, 502, 503, 504].includes(status)) return { code: "unavailable", message: t("apps.bridge.unavailable") };
  if (status === 409) {
    const details = code === "back_office_field_conflict" ? FieldConflictSchema.safeParse(error.details) : null;
    return { code: "conflict", message, ...(details?.success ? { details: details.data } : {}) };
  }
  if (status === 401 || status === 403) return { code: "forbidden", message };
  if (status === 404) return { code: "not_found", message };
  if (status === 400) return { code: "invalid", message };
  return { code: "unknown", message };
}

export function createAppBridge(host: AppBridgeHost) {
  const { client, app } = host;
  /** The directory the app's records live in, remembered from the last schema read. */
  let directoryId: string | null = null;

  const requireScope = (access: "read" | "write", objectId: string) => {
    const refusal = appScopeError(app, access, objectId);
    if (refusal) throw new BridgeFailure(refusal);
  };
  const readDirectory = async () => {
    const directory = reply(AppDirectorySchema, await client.backOffice("?schema=1", { app: app.id }));
    if (!directory.directoryId) throw new BridgeFailure({ code: "unavailable", message: t("apps.bridge.unavailable") });
    directoryId = directory.directoryId;
    return { ...directory, directoryId: directory.directoryId };
  };
  const recordPage = async (id: string, archivedObject?: string) =>
    reply(RecordPageSchema, await client.backOffice(`/record-page?ids=${encodeURIComponent(id)}${archivedObject ? `&archivedObject=${encodeURIComponent(archivedObject)}` : ""}`, { app: app.id })).rows[0]?.record;

  async function call(request: AppBridgeRequest): Promise<unknown> {
    switch (request.method) {
      case "context.get":
        AppBridgeParams["context.get"].parse(request.params);
        return host.context();
      case "db.schema": {
        AppBridgeParams["db.schema"].parse(request.params);
        const directory = await readDirectory();
        return {
          directoryId: directory.directoryId,
          objects: directory.model.objects.filter((object) => !object.archived && appCanRead(app.permissions, object.id)),
          canEdit: directory.permissions.edit,
        };
      }
      case "db.list": {
        const params = AppBridgeParams["db.list"].parse(request.params);
        requireScope("read", params.objectId);
        return reply(RecordsReplySchema, await client.backOffice(`/records/${encodeURIComponent(params.objectId)}?archived=${params.archived}`, { app: app.id }));
      }
      case "db.get": {
        const params = AppBridgeParams["db.get"].parse(request.params);
        requireScope("read", params.objectId);
        // The page lists what is in use; an archived record is read from its object's archive.
        const record = await recordPage(params.id) ?? await recordPage(params.id, params.objectId);
        return { record: record?.objectId === params.objectId ? record : null };
      }
      case "db.save": {
        const params = AppBridgeParams["db.save"].parse(request.params);
        requireScope("write", params.objectId);
        if (host.mode === "check") throw new BridgeFailure({ code: "dry_run", message: "LegalWork is test-mounting the app: nothing is written." });
        const post = async () => reply(RecordReplySchema, await client.backOffice("/records", {
          method: "POST",
          app: app.id,
          body: {
            directoryId: directoryId ?? (await readDirectory()).directoryId,
            id: params.id,
            objectId: params.objectId,
            ...(params.create ? { create: true } : {}),
            revision: params.revision,
            values: params.values,
            ...(params.expectedValues ? { expectedValues: params.expectedValues } : {}),
            ...(params.archived === undefined ? {} : { archived: params.archived }),
          },
        }));
        const saved = await post().catch((error: unknown) => {
          if (!(error instanceof LegalworkServerError) || error.code !== "back_office_directory_changed") throw error;
          // The member's directory changed since the app read it: look again, once.
          directoryId = null;
          return post();
        });
        host.onSaved();
        return saved;
      }
      case "ui.toast": {
        const params = AppBridgeParams["ui.toast"].parse(request.params);
        if (host.mode === "live") host.toast(params.message, params.tone);
        return null;
      }
      case "ui.openRecord": {
        const params = AppBridgeParams["ui.openRecord"].parse(request.params);
        if (host.mode === "live") host.openRecord(params.objectId, params.id);
        return null;
      }
    }
  }

  /** Answers one message of the frame. Null for anything that is no request and cannot be answered. */
  return async function handle(message: unknown): Promise<AppBridgeResponse | null> {
    const request = AppBridgeRequestSchema.safeParse(message);
    if (!request.success) {
      const id = z.object({ lw: z.literal(APP_BRIDGE), id: z.number().int().nonnegative() }).safeParse(message);
      return id.success ? { lw: APP_BRIDGE, id: id.data.id, ok: false, error: { code: "bad_request", message: "This is not a call LegalWork knows." } } : null;
    }
    try {
      return { lw: APP_BRIDGE, id: request.data.id, ok: true, result: await call(request.data) };
    } catch (error) {
      return { lw: APP_BRIDGE, id: request.data.id, ok: false, error: appBridgeError(error) };
    }
  };
}

// Every mounted app frame hears that records changed: after a save through any
// bridge of this window, and when the server announces a change. A burst (a
// save and the server's announcement of it) reaches the frames once.
const dataListeners = new Set<() => void>();
let dataChange: ReturnType<typeof setTimeout> | null = null;

export function onAppDataChanged(listener: () => void): () => void {
  dataListeners.add(listener);
  return () => {
    dataListeners.delete(listener);
  };
}

export function announceAppDataChanged(): void {
  dataChange ??= setTimeout(() => {
    dataChange = null;
    for (const listener of dataListeners) listener();
  }, 150);
}
