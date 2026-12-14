// Secrets in firm data (hub credentials, policy provider keys, team storage
// sign-ins, access keys of other systems) are encrypted with the key ring of whoever holds the data: ours
// while a firm is hosted, the firm's own at its data service. Neither side has
// the other's key, so moving a firm's data opens each secret at the platform
// and seals it again at the data service.
//
// In between it never travels in the clear. TLS is decrypted at every proxy on
// the way (our ingress, the firm's reverse proxy, a TLS-inspecting outbound
// proxy), so each secret is sealed to a key the data service makes for the
// move: X25519 with a fresh key per secret, HKDF-SHA256, then AES-256-GCM,
// bound to the secret's table and row. Only the data service opens it. Its key
// pair lives in memory for one run of the copy and is never stored.
//
// The additional data each secret is bound to must match what the services
// use (services/hub-items, org-policy, storage-connections, back-office/external); the move tests
// read the moved secrets back through those services.

import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
  type KeyObject,
} from "node:crypto";
import { decryptSecret, encryptSecret, type SecretContext } from "./crypto.ts";

type Row = Record<string, unknown>;

/** The key a moved secret travels under; the sealed columns stay behind. */
export const MOVED_SECRET = "$secret";
const SEALED_COLUMNS = ["ciphertext", "iv", "auth_tag", "key_version"] as const;
const FORMAT = "v1";
const HKDF_INFO = "LegalWork data service move v1";

/** The data service's key for one run of the copy: the public half goes with each export request. */
export type MoveKey = { publicKey: string; privateKey: KeyObject };

export function createMoveKey(): MoveKey {
  const pair = generateKeyPairSync("x25519");
  const publicKey = pair.publicKey.export({ format: "jwk" }).x;
  if (!publicKey) throw new Error("cannot export the move key");
  return { publicKey, privateKey: pair.privateKey };
}

/** What the data service's signed request token names (`mk`): the move key it sends, hashed. */
export function moveKeyDigest(moveKey: string): string {
  return createHash("sha256").update(moveKey).digest("base64url");
}

/** A move key's public half as sent: 32 bytes, base64url. Anything else is refused. */
export function isMoveKey(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value, "base64url").length === 32;
}

const x25519 = (x: string) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x }, format: "jwk" });

function cipherKey(shared: Buffer, ephemeral: string, recipient: string): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(`${ephemeral}.${recipient}`), HKDF_INFO, 32));
}

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value === "") throw new Error(`a secret row has no ${column}`);
  return value;
}

/** Rows as Postgres renders them in JSON (snake_case columns). */
const CONTEXTS: Record<string, (row: Row) => SecretContext> = {
  hub_secrets: (row) => ({
    orgId: text(row, "org_id"), hubItemId: text(row, "hub_item_id"), createdByUserId: text(row, "created_by_user_id"),
  }),
  org_policy_secrets: (row) => ({
    orgId: text(row, "org_id"), hubItemId: `policy:${text(row, "ref")}`, createdByUserId: text(row, "updated_by_user_id"),
  }),
  org_storage_connections: (row) => ({
    orgId: text(row, "org_id"), hubItemId: `storage:${text(row, "id")}`, createdByUserId: text(row, "created_by_user_id"),
  }),
  back_office_external_sources: (row) => ({
    orgId: text(row, "org_id"), hubItemId: `external:${text(row, "source_key")}\n${text(row, "address")}`, createdByUserId: text(row, "updated_by"),
  }),
};

/** What a moved secret is bound to: its table and row. A secret moved into another row does not open. */
function boundTo(table: string, context: SecretContext): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, table, ...context }));
}

/** Seals one opened secret of `row` to the data service's move key (`recipient`, its public half). */
export function sealForMove(table: string, row: Row, secret: string, recipient: string): Row {
  const context = CONTEXTS[table];
  if (!context) throw new Error(`${table} holds no secrets`);
  if (!isMoveKey(recipient)) throw new Error("not a move key");
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralKey = ephemeral.publicKey.export({ format: "jwk" }).x ?? "";
  const key = cipherKey(diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519(recipient) }), ephemeralKey, recipient);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(boundTo(table, context(row)));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const moved: Row = {
    ...row,
    [MOVED_SECRET]: [FORMAT, ephemeralKey, iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join("."),
  };
  for (const column of SEALED_COLUMNS) delete moved[column];
  return moved;
}

/** At the platform: the row with its secret opened and sealed to the data service's move key. Other tables' rows pass unchanged. */
export function openSecretForMove(table: string, row: Row, recipient: string): Row {
  const context = CONTEXTS[table];
  if (!context) return row;
  let secret: string;
  try {
    secret = decryptSecret({
      ciphertext: text(row, "ciphertext"), iv: text(row, "iv"), authTag: text(row, "auth_tag"),
      keyVersion: Number(row.key_version),
    }, context(row));
  } catch (cause) {
    throw new Error(`cannot open a secret in ${table} for the move`, { cause });
  }
  return sealForMove(table, row, secret, recipient);
}

/** At the data service: the row with its secret opened with the move key and sealed under this service's key ring. Other tables' rows pass unchanged. */
export function sealMovedSecret(table: string, row: Row, moveKey: MoveKey): Row {
  const context = CONTEXTS[table];
  if (!context) return row;
  const moved = row[MOVED_SECRET];
  if (typeof moved !== "string") throw new Error(`the platform sent a row of ${table} without its secret`);
  const [format, ephemeralKey, iv, ciphertext, authTag, ...rest] = moved.split(".");
  if (format !== FORMAT || !isMoveKey(ephemeralKey) || !iv || !ciphertext || !authTag || rest.length > 0) {
    throw new Error(`the platform sent a secret of ${table} that is not sealed to this data service`);
  }
  const rowContext = context(row);
  let secret: string;
  try {
    const key = cipherKey(diffieHellman({ privateKey: moveKey.privateKey, publicKey: x25519(ephemeralKey) }), ephemeralKey, moveKey.publicKey);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAAD(boundTo(table, rowContext));
    decipher.setAuthTag(Buffer.from(authTag, "base64url"));
    secret = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw new Error(`cannot open a moved secret of ${table}: it was sealed to another key or for another row`, { cause });
  }
  const sealed = encryptSecret(secret, rowContext);
  const stored: Row = {
    ...row, ciphertext: sealed.ciphertext, iv: sealed.iv, auth_tag: sealed.authTag, key_version: sealed.keyVersion,
  };
  delete stored[MOVED_SECRET];
  return stored;
}
