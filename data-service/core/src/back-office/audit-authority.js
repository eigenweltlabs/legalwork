// The Back Office audit authority: a purpose-derived database authorization
// key in an owner-only schema. Plain JavaScript, so that a deploy step can run
// it with node alone (the platform's scripts/configure-back-office-audit.mjs);
// a data service runs it before its migrations.
import { createHmac } from "node:crypto";

/**
 * Run with the migration owner. Application database roles cannot access this schema.
 * @param {{ query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }} client
 * @param {string | undefined} encryptionKey 64 lowercase hexadecimal characters
 * @returns {Promise<void>}
 */
export async function configureBackOfficeAuditAuthority(client, encryptionKey) {
  if (!/^[a-f0-9]{64}$/.test(encryptionKey ?? ""))
    throw new Error(
      "BACK_OFFICE_AUDIT_ENCRYPTION_KEY must contain 64 lowercase hexadecimal characters.",
    );
  const authority = createHmac("sha256", Buffer.from(encryptionKey, "hex"))
    .update("LegalWork.BackOffice.DatabaseAuthority.v1")
    .digest();
  await client.query(
    "INSERT INTO back_office_private.revision_authority(id,key) VALUES(1,$1) ON CONFLICT DO NOTHING",
    [authority],
  );
  const stored = await client.query(
    "SELECT key FROM back_office_private.revision_authority WHERE id=1",
  );
  if (stored.rows.length !== 1 || !authority.equals(stored.rows[0].key))
    throw new Error(
      "Back Office database signing authority differs from the configured key. Preserve the existing key; replacement requires a reviewed migration.",
    );
}
