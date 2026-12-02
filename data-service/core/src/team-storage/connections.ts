import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { orgStorageConnections } from "../db/schema.ts";
import { decryptSecret, encryptSecret } from "../secrets/crypto.ts";
import { teamStorageConnector } from "../host/index.ts";
import {
  storageInputSchema,
  storageSecretKeys,
  type StorageInput,
  type TeamStorageConnection,
} from "./schema.ts";

export class StorageSettingsError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
  }
}
type Row = typeof orgStorageConnections.$inferSelect;
const context = (row: Pick<Row, "orgId" | "id" | "createdByUserId">) => ({
  orgId: row.orgId,
  hubItemId: `storage:${row.id}`,
  createdByUserId: row.createdByUserId,
});
function input(row: Row): StorageInput {
  return storageInputSchema.parse(JSON.parse(decryptSecret(row, context(row))));
}
function view(row: Row, value: StorageInput): TeamStorageConnection {
  const { secrets, ...settings } = value;
  return {
    ...settings,
    id: row.id,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
    configuredSecrets: storageSecretKeys.filter((key) => Boolean(secrets[key])),
  };
}
export const cloudStorageProviders = ["google-drive", "onedrive", "onedrive-personal", "sharepoint-files"];
// Connection capabilities never leave the encrypted platform record, including
// in the desktop sync feed. Members use the team entry's public ID instead.
function withoutGrant(value: StorageInput): StorageInput {
  const secrets = { ...value.secrets };
  delete secrets.nangoConnectionId;
  delete secrets.nangoOwnerId;
  return { ...value, secrets };
}
async function storedConnection(orgId: string, id: string) {
  const [row] = await db.select().from(orgStorageConnections)
    .where(and(eq(orgStorageConnections.orgId, orgId), eq(orgStorageConnections.id, id)));
  if (!row) throw new StorageSettingsError(404, "storage_not_found");
  return input(row);
}
export async function sharedStorageToken(orgId: string, id: string, version: number, forceRefresh: boolean, writing: boolean) {
  const [row] = await db.select().from(orgStorageConnections)
    .where(and(eq(orgStorageConnections.orgId, orgId), eq(orgStorageConnections.id, id)));
  if (!row) throw new StorageSettingsError(404, "storage_not_found");
  const value = input(row);
  if (row.version !== version) throw new StorageSettingsError(409, "storage_settings_conflict");
  if (!value.enabled || value.config.kind !== "oauth" || value.config.sharingMode !== "team"
    || !cloudStorageProviders.includes(value.config.provider) || !value.secrets.nangoConnectionId || !value.secrets.nangoOwnerId)
    throw new StorageSettingsError(403, "storage_forbidden");
  // `writing` is what LegalWork says it is about to do. Read-only and the folder
  // are kept by LegalWork, not by this token: it can do whatever the connected
  // account can, as the admin's settings page says, which is why a firm connects
  // a dedicated account here, not a person's own.
  if (writing && value.readOnly) throw new StorageSettingsError(403, "storage_read_only");
  const result = await teamStorageConnector.accessToken({ orgId, userId: value.secrets.nangoOwnerId }, value.config.provider, value.secrets.nangoConnectionId, forceRefresh);
  const [current] = await db.select({ version: orgStorageConnections.version }).from(orgStorageConnections)
    .where(and(eq(orgStorageConnections.orgId, orgId), eq(orgStorageConnections.id, id)));
  if (current?.version !== version) throw new StorageSettingsError(409, "storage_settings_conflict");
  return result;
}
export async function sharedStorageOwner(orgId: string, id: string) {
  const value = await storedConnection(orgId, id);
  if (value.config.kind !== "oauth" || value.config.sharingMode !== "team" || !value.secrets.nangoOwnerId || !value.secrets.nangoConnectionId)
    throw new StorageSettingsError(400, "invalid_storage_configuration");
  return { owner: { orgId, userId: value.secrets.nangoOwnerId }, provider: value.config.provider, connectionId: value.secrets.nangoConnectionId };
}
export async function listStorageConnections(orgId: string) {
  const rows = await db
    .select()
    .from(orgStorageConnections)
    .where(eq(orgStorageConnections.orgId, orgId))
    .orderBy(orgStorageConnections.createdAt);
  return rows.map((row) => view(row, input(row)));
}
export async function syncStorageConnections(orgId: string, nativeCloudSharing = false) {
  const rows = await db
    .select()
    .from(orgStorageConnections)
    .where(eq(orgStorageConnections.orgId, orgId))
    .orderBy(orgStorageConnections.createdAt);
  return rows.filter(row => {
    const value = input(row);
    return nativeCloudSharing || value.config.kind !== "oauth" || !cloudStorageProviders.includes(value.config.provider);
  }).map((row) => {
    const value = input(row);
    return {
      id: row.id,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      input: value.enabled ? withoutGrant(value) : { ...value, secrets: {} },
      configuredSecrets: storageSecretKeys.filter((key) => Boolean(value.secrets[key])),
    };
  });
}
export async function saveStorageConnection(
  orgId: string,
  userId: string,
  value: StorageInput,
  existing?: { id: string; version: number },
) {
  return db.transaction(async (tx) => {
    // Serialize the small per-firm catalog, including its quota and revisions.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`storage:${orgId}`}))`);
    const rows = await tx.select().from(orgStorageConnections).where(eq(orgStorageConnections.orgId, orgId));
    const previous = existing ? rows.find((row) => row.id === existing.id) : undefined;
    if (existing && !previous) throw new StorageSettingsError(404, "storage_not_found");
    if (previous && previous.version !== existing!.version)
      throw new StorageSettingsError(409, "storage_settings_conflict");
    if (!previous && rows.length >= 100) throw new StorageSettingsError(409, "storage_connection_limit");
    const old = previous ? input(previous) : undefined;
    if (old && old.config.kind !== value.config.kind) throw new StorageSettingsError(400, "storage_kind_mismatch");
    const merged = storageInputSchema.parse({
      ...value,
      teamInstallation: value.teamInstallation ?? old?.teamInstallation,
      secrets: { ...old?.secrets, ...value.secrets },
    });
    if (value.secrets.nangoOwnerId !== undefined) throw new StorageSettingsError(400, "invalid_storage_configuration");
    if (merged.config.kind === "oauth" && cloudStorageProviders.includes(merged.config.provider)) {
      // Local handles are not meaningful on another member's machine.
      delete merged.config.accountId;
      if (merged.config.provider === "sharepoint-files" && !merged.config.driveId)
        throw new StorageSettingsError(400, "storage_drive_required");
      if (merged.config.sharingMode === "team") {
        const capability = value.secrets.nangoConnectionId;
        if (capability === "") {
          delete merged.secrets.nangoConnectionId;
          delete merged.secrets.nangoOwnerId;
          merged.enabled = false;
        } else if (capability) {
          // Reconnecting an existing grant preserves its original owner. An
          // arbitrary new reference must belong to the admin doing the save.
          const ownerId = capability === old?.secrets.nangoConnectionId ? old.secrets.nangoOwnerId : userId;
          if (!ownerId) throw new StorageSettingsError(400, "invalid_storage_configuration");
          await teamStorageConnector.connectionStatus({ orgId, userId: ownerId }, merged.config.provider, capability);
          merged.secrets.nangoOwnerId = ownerId;
        }
        if (merged.enabled && (!merged.secrets.nangoConnectionId || !merged.secrets.nangoOwnerId))
          throw new StorageSettingsError(400, "storage_signin_required");
      } else {
        merged.config.sharingMode = "member";
        delete merged.secrets.nangoConnectionId;
        delete merged.secrets.nangoOwnerId;
      }
      if (old?.config.kind === "oauth" && old.config.provider !== merged.config.provider && !value.secrets.nangoConnectionId)
        throw new StorageSettingsError(400, "storage_kind_mismatch");
    } else if (value.secrets.nangoConnectionId !== undefined || merged.secrets.nangoOwnerId) {
      throw new StorageSettingsError(400, "invalid_storage_configuration");
    }
    const identity = {
      id: previous?.id ?? randomUUID(),
      orgId,
      createdByUserId: previous?.createdByUserId ?? userId,
    };
    // Encryption happens before any write. Missing/invalid keys fail closed.
    const encrypted = encryptSecret(JSON.stringify(merged), context(identity));
    const changes = {
      ...encrypted,
      version: (previous?.version ?? 0) + 1,
      updatedByUserId: userId,
      updatedAt: new Date(),
    };
    const [row] = previous
      ? await tx
          .update(orgStorageConnections)
          .set(changes)
          .where(and(eq(orgStorageConnections.id, identity.id), eq(orgStorageConnections.orgId, orgId)))
          .returning()
      : await tx
          .insert(orgStorageConnections)
          .values({ ...identity, ...changes })
          .returning();
    return view(row!, merged);
  });
}
export async function removeStorageConnection(orgId: string, id: string, version: number) {
  const deleted = await db
    .delete(orgStorageConnections)
    .where(
      and(
        eq(orgStorageConnections.orgId, orgId),
        eq(orgStorageConnections.id, id),
        eq(orgStorageConnections.version, version),
      ),
    )
    .returning({ id: orgStorageConnections.id });
  if (!deleted.length) throw new StorageSettingsError(409, "storage_settings_conflict");
}
