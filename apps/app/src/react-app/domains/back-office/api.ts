import type { NativeKind } from "./native-model";
import type { QueryClient } from "@tanstack/react-query";
import { LegalworkServerError, LegalworkTransportError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { z } from "@legalwork/types/back-office";
import {
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  BackOfficeViewSchema,
} from "@legalwork/types/back-office";
import { t } from "@/i18n";
import { patchRecordPages } from "./record-pages";
/** The directory without its records: model, views, permissions, sync (records: record-pages.ts). */
export const BackOfficeDirectorySchema = z.object({
  scope: z.string().default("local"),
  directoryId: z.string().optional(),
  captureProfileId: z.string().optional(),
  orderedListFields: z.boolean().optional(),
  model: BackOfficeModelSchema,
  views: z.array(BackOfficeViewSchema),
  permissions: z.object({
    userId: z.string(),
    principalKey: z.string().optional(),
    replicaId: z.string().optional(),
    model: z.boolean(),
    edit: z.boolean(),
    finance: z.boolean(),
  }),
  /** Records linked from these that this user cannot read: shown as Restricted. */
  restricted: z.array(z.string()).optional(),
  /** Linked billing records not read because the firm could not be reached: shown as Not available offline. */
  unavailable: z.array(z.string()).optional(),
  localChoices: z.array(BackOfficeRecordSchema).optional(),
  localRows: z.array(BackOfficeRecordSchema).optional(),
  firstSync: z.object({ unassigned: z.number(), selection: z.string().nullable(), waiting: z.number(), firm: z.string() }).optional(),
  /** This computer's own objects LegalWork gave a new ID, as their IDs were taken by its own (once seen, the notice is gone). */
  movedObjects: z.array(z.object({ fromId: z.string(), toId: z.string(), plural: z.string(), movedAt: z.string(), seen: z.boolean() })).optional(),
  sync: z.object({
    enabled: z.boolean(),
    cursor: z.number(),
    pending: z.number(),
    error: z.string().nullable(),
  }),
});
export type BackOfficeDirectory = z.infer<typeof BackOfficeDirectorySchema>;
/** `pendingLocalObject`: also this computer's records of that type not at the firm yet (first sync). */
export async function loadBackOfficeDirectory(client: Pick<LegalworkServerClient, "backOffice">, pendingLocalObject?: string) {
  // `manifest`: the sync runs in the background instead of before the answer.
  return BackOfficeDirectorySchema.parse(await client.backOffice(`?manifest=1&schema=1${pendingLocalObject ? "&pendingLocalObject=" + encodeURIComponent(pendingLocalObject) : ""}`));
}

const accessCodes = ["back_office_account_changed", "back_office_directory_changed", "back_office_permissions_changed"];
export function isBackOfficeAccessError(error: unknown) {
  return error instanceof LegalworkServerError && ([401, 403].includes(error.status) || accessCodes.includes(error.code));
}

export type BackOfficeReadFailure = { loadError: Error };
export function backOfficeReadFailure(error: unknown): BackOfficeReadFailure {
  if (error instanceof LegalworkTransportError || (error instanceof LegalworkServerError && !isBackOfficeAccessError(error) &&
    [408, 429, 500, 502, 503, 504].includes(error.status) && !["timesheet", "intake_bad_response", "intake_redirected"].includes(error.code))) throw error;
  // An outcome without data replaces previously verified results. A later
  // timeout must never bring back records after an auth or validation failure.
  return { loadError: error instanceof Error ? error : new Error(String(error)) };
}

// A replica identifies a replaceable read cache. Writes target the directory and
// account, and the server checks current record and field access on every request.
export async function writeBackOfficeRecord(client: Pick<LegalworkServerClient, "backOffice">, state: BackOfficeDirectory, values: Record<string, unknown>) {
  if (!state.directoryId) throw new Error(t("back_office.write.account_unavailable"));
  const body = { ...values, directoryId: state.directoryId, expectedUserId: state.permissions.userId, expectedPrincipalKey: state.permissions.principalKey };
  const post = () => client.backOffice("/records", { method: "POST", body });
  for (let attempt = 0; ; attempt++) {
    try { return await post(); }
    catch (error) {
      if (!(error instanceof LegalworkServerError)) throw error;
      // Retry only a retired server read context, always with the original identity.
      if (!attempt && error.code === "back_office_replica_changed") continue;
      if (accessCodes.includes(error.code))
        throw new Error(t("back_office.write.account_unavailable"));
      throw error;
    }
  }
}

/** Shows a saved record at once in what is loaded, then reads it again (the returned promise: once read). */
export async function applySavedRecord(cache: QueryClient, baseUrl: string, state: BackOfficeDirectory, record: z.infer<typeof BackOfficeRecordSchema>, localCopy = false) {
  const filter = { queryKey: ["back-office", baseUrl, "auto"], predicate: (query: { queryKey: readonly unknown[] }) => query.queryKey.length <= 4 };
  await cache.cancelQueries(filter);
  if (!localCopy) patchRecordPages(cache, baseUrl, record);
  // This computer's own rows not at the firm yet (first sync) are in the directory; the firm's are in the record pages.
  if (localCopy) cache.setQueriesData<BackOfficeDirectory>(filter, previous => {
    if (!previous || previous.directoryId !== state.directoryId || previous.permissions.userId !== state.permissions.userId ||
        previous.permissions.principalKey !== state.permissions.principalKey || previous.permissions.replicaId !== state.permissions.replicaId) return previous;
    const latest = previous.localRows?.find(row => row.id === record.id);
    if (latest && latest.revision > record.revision) return previous;
    const rows = (previous.localRows ?? []).filter(row => row.id !== record.id);
    return { ...previous, localRows: record.archivedAt ? rows : [...rows, record],
      ...(previous.localChoices ? { localChoices: [...previous.localChoices.filter(row => row.id !== record.id), ...(record.archivedAt ? [] : [record])] } : {}) };
  });
  return { read: cache.invalidateQueries({ queryKey: ["back-office", baseUrl] }, { cancelRefetch: false }) };
}

export const ModelPreviewSchema = z.object({
  changes: z.array(
    z.object({ object: z.string(), action: z.string(), records: z.number() }),
  ),
  valid: z.boolean(),
  errors: z.array(z.string()),
});
export type ModelPreview = z.infer<typeof ModelPreviewSchema>;

export function linkRecords(
  client: LegalworkServerClient,
  state: BackOfficeDirectory,
  kind: NativeKind,
  id: string,
  workspace: string,
  add: string[],
  remove: string[],
) {
  return client.backOffice("/native-links", {
    method: "POST",
    body: {
      kind,
      sourceId: id,
      projectKey: kind === "task" ? "" : workspace,
      directoryId: state.directoryId,
      userId: state.permissions.userId,
      add,
      remove,
    },
  });
}
