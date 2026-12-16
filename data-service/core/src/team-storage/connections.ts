import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { orgStorageConnections } from "../db/schema.ts";
import { decryptSecret, encryptSecret } from "../secrets/crypto.ts";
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
  return asMemberSignIn(storageInputSchema.parse(JSON.parse(decryptSecret(row, context(row)))));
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
// Every member signs in to Google and Microsoft storage with their own
// account. Firms could once share one account's sign-in with everyone; a
// record saved that way reads as each member signing in, and its grant is
// dropped here, so it is never used or synced and goes at the next save.
function asMemberSignIn(value: StorageInput): StorageInput {
  if (value.config.kind !== "oauth" || value.config.sharingMode !== "team") return value;
  const secrets = { ...value.secrets };
  delete secrets.nangoConnectionId;
  delete secrets.nangoOwnerId;
  return { ...value, config: { ...value.config, sharingMode: "member" }, secrets };
}
export async function listStorageConnections(orgId: string) {
  const rows = await db
    .select()
    .from(orgStorageConnections)
    .where(eq(orgStorageConnections.orgId, orgId))
    .orderBy(orgStorageConnections.createdAt);
  return rows.map((row) => view(row, input(row)));
}
/** Apps that announce no `driveConnections` refuse a feed with a kind they do not know, so they get it without drive connections. */
export async function syncStorageConnections(orgId: string, nativeCloudSharing = false, driveConnections = false) {
  const rows = await db
    .select()
    .from(orgStorageConnections)
    .where(eq(orgStorageConnections.orgId, orgId))
    .orderBy(orgStorageConnections.createdAt);
  return rows.filter(row => {
    const value = input(row);
    if (value.config.kind === "drive") return driveConnections;
    return nativeCloudSharing || value.config.kind !== "oauth" || !cloudStorageProviders.includes(value.config.provider);
  }).map((row) => {
    const value = input(row);
    return {
      id: row.id,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      input: value.enabled ? value : { ...value, secrets: {} },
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
    // Sign-in grants are never taken: every member signs in with their own account.
    if (value.secrets.nangoConnectionId !== undefined || value.secrets.nangoOwnerId !== undefined)
      throw new StorageSettingsError(400, "invalid_storage_configuration");
    if (merged.config.kind === "oauth" && cloudStorageProviders.includes(merged.config.provider)) {
      if (merged.config.sharingMode === "team") throw new StorageSettingsError(400, "storage_shared_account_unsupported");
      merged.config.sharingMode = "member";
      // Local handles are not meaningful on another member's machine.
      delete merged.config.accountId;
      if (merged.config.provider === "sharepoint-files" && !merged.config.driveId)
        throw new StorageSettingsError(400, "storage_drive_required");
      if (old?.config.kind === "oauth" && old.config.provider !== merged.config.provider)
        throw new StorageSettingsError(400, "storage_kind_mismatch");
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
