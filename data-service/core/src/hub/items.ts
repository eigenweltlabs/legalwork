// What an admin adds to the firm's Knowledge Hub on the platform, or changes
// there: its payload checked like a share from LegalWork and for its shape, a
// name only one item of its kind carries, and a connector's credential.
//
// A connector the firm gives its key or OAuth app keeps it in `hub_secrets`
// the way a share from LegalWork does: the whole server entry, secret
// included, which LegalWork installs. The payload says how members get in
// (`access`), so the secret is read back when the rest of it changes.
//
// And the one shape checked on a share from LegalWork: an app's.
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { db, type db as Db } from "../db/client.ts";
import { dataDirUsers, hubItems, hubSecrets } from "../db/schema.ts";
import { HUB_MAX_ITEMS_PER_ORG, HUB_MAX_PAYLOAD_BYTES, HUB_MAX_STORAGE_BYTES_PER_ORG, formatMiB } from "./limits.ts";
import type { AddableKind } from "./kinds.ts";
import { decodeJsonBody } from "./request.ts";
import { findSecretInPayload } from "./sanitize.ts";
import { encryptSecret, normalizeAllow } from "../secrets/crypto.ts";

type Tx = Parameters<Parameters<typeof Db.transaction>[0]>[0];

/** Something the hub refuses, as `{ error }` in the answer. */
export class HubItemError extends Error {
  constructor(public status: number, public code: string, message = code) {
    super(message);
    this.name = "HubItemError";
  }
}

const AccessSchema = z.object({
  by: z.enum(["none", "firm", "member", "oauth"]),
  /** The header (server) or environment variable (program) the key goes in. */
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/).optional(),
  /** The firm's own OAuth app, for a service that sets up no sign-in by itself. */
  client: z.object({ id: z.string().trim().min(1).max(500), scope: z.string().max(1000).optional() }).optional(),
});
const ConnectorSchema = z.object({
  key: z.string().min(1),
  mcp: z.union([
    z.object({ type: z.literal("remote"), url: z.string().url().startsWith("https://"), enabled: z.boolean().optional() }),
    z.object({ type: z.literal("local"), command: z.array(z.string().min(1)).min(1), enabled: z.boolean().optional() }),
  ]),
  access: AccessSchema.optional(),
});
export type Connector = z.infer<typeof ConnectorSchema>;

const SkillSchema = z.object({
  files: z.array(z.object({ path: z.string().min(1).max(500), contentBase64: z.string() })).min(1)
    .refine((files) => files.some((file) => file.path === "SKILL.md"), "SKILL.md missing"),
});
const PromptSetSchema = z.object({
  set: z.object({ name: z.string().min(1), language: z.enum(["en", "de"]), columns: z.array(z.unknown()).min(1) }).passthrough(),
});
// A LegalWork app: its source files, the manifest `app.json` at the root. As
// AppPackageSchema and AppIdSchema of LegalWork's packages/types (apps.ts).
const APP_MAX_FILES = 200;
const AppPackageSchema = z.strictObject({
  files: z.array(z.strictObject({
    path: z.string().max(200).regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/),
    contentBase64: z.string(),
  })).min(1).max(APP_MAX_FILES),
});
const AppManifestSchema = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/) });

/**
 * Refuses an app LegalWork shares unless it is its files with one manifest at
 * the root, whose `id` is the item's name. Only its structure: every LegalWork
 * that installs it checks and compiles it again.
 */
export function requireAppPackage(name: string, payload: unknown): void {
  const parsed = AppPackageSchema.safeParse(payload);
  if (!parsed.success) {
    throw new HubItemError(400, "invalid_payload", `an app is { files: [{ path, contentBase64 }] } with 1 to ${APP_MAX_FILES} files, each at a relative path`);
  }
  const manifests = parsed.data.files.filter((file) => file.path === "app.json");
  if (manifests.length !== 1) throw new HubItemError(400, "invalid_app_manifest", "an app has exactly one app.json, at its root");
  let manifest: z.infer<typeof AppManifestSchema>;
  try {
    manifest = AppManifestSchema.parse(decodeJsonBody(Buffer.from(manifests[0].contentBase64, "base64")));
  } catch {
    throw new HubItemError(400, "invalid_app_manifest", "app.json is not a JSON object with the app's id (3 to 64 lowercase letters, digits and hyphens)");
  }
  if (manifest.id !== name) {
    throw new HubItemError(400, "app_id_mismatch", `an app is shared under its id: app.json says "${manifest.id}", the item is named "${name}"`);
  }
}

/** A connector's payload, or null when it is none (a share from LegalWork it cannot read). */
export function connectorOf(payload: unknown): Connector | null {
  const parsed = ConnectorSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

/** The payload as the hub keeps it (JSON), refused unless it is what an item of `kind` carries. */
export function checkedPayload(kind: AddableKind, payload: unknown): string {
  const shaped = kind === "mcp" ? ConnectorSchema : kind === "review_set" ? PromptSetSchema : SkillSchema;
  if (!shaped.safeParse(payload).success) throw new HubItemError(400, "invalid_payload");
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") > HUB_MAX_PAYLOAD_BYTES) {
    throw new HubItemError(413, "payload_too_large", `payload too large (${formatMiB(HUB_MAX_PAYLOAD_BYTES)} max)`);
  }
  if (findSecretInPayload(payload, { allowTopLevelStructuralKey: kind === "mcp", allowColumnKeys: kind === "review_set" })) {
    throw new HubItemError(400, "secret_in_payload");
  }
  return json;
}

/** What the firm keeps for a connector: its key, its OAuth app's client secret, or nothing. */
export function firmSecretKind(connector: Connector): "key" | "app" | null {
  if (connector.access?.by === "firm") return "key";
  if (connector.access?.by === "oauth" && connector.access.client) return "app";
  return null;
}

/** The server entry LegalWork installs, with the firm's key or client secret in it. */
export function connectorCredential(connector: Connector, secret: string): string {
  const { mcp, access } = connector;
  if (access?.by === "oauth" && access.client) {
    const { id, scope } = access.client;
    return JSON.stringify({ ...mcp, oauth: { clientId: id, clientSecret: secret, ...(scope ? { scope } : {}) } });
  }
  const name = access?.name ?? "Authorization";
  return JSON.stringify(
    mcp.type === "remote" ? { ...mcp, oauth: false, headers: { [name]: secret } } : { ...mcp, environment: { [name]: secret } },
  );
}

const CredentialSchema = z.object({
  headers: z.record(z.string(), z.string()).optional(),
  environment: z.record(z.string(), z.string()).optional(),
  oauth: z.union([z.boolean(), z.object({ clientSecret: z.string().optional() })]).optional(),
});

/**
 * The firm's secret in a connector's credential, read back so a change of the
 * rest keeps it, with the header or variable it is in; null when it is for
 * something else now. A share from LegalWork says nothing of its access: then
 * its one header or variable.
 */
export function firmSecretIn(previous: Connector | null, credentialJson: string, want: "key" | "app"): { value: string; name?: string } | null {
  let parsed: z.infer<typeof CredentialSchema>;
  try {
    const result = CredentialSchema.safeParse(JSON.parse(credentialJson));
    if (!result.success) return null;
    parsed = result.data;
  } catch {
    return null;
  }
  const { headers = {}, environment = {}, oauth } = parsed;
  if (previous?.access) {
    if (firmSecretKind(previous) !== want) return null;
    if (want === "app") return typeof oauth === "object" && oauth.clientSecret ? { value: oauth.clientSecret } : null;
    const name = previous.access.name ?? "Authorization";
    const value = headers[name] ?? environment[name];
    return value ? { value, name } : null;
  }
  if (want !== "key") return null;
  const entries = [...Object.entries(headers), ...Object.entries(environment)];
  return entries.length === 1 ? { value: entries[0][1], name: entries[0][0] } : null;
}

/** Refused when another item of the firm already carries `name` for `kind`. */
export async function requireFreeName(tx: Tx, orgId: string, kind: AddableKind, name: string, exceptId?: string): Promise<void> {
  const [taken] = await tx
    .select({ id: hubItems.id })
    .from(hubItems)
    .where(and(eq(hubItems.orgId, orgId), eq(hubItems.kind, kind), eq(hubItems.name, name), ...(exceptId ? [ne(hubItems.id, exceptId)] : [])))
    .limit(1);
  if (taken) throw new HubItemError(409, "name_taken");
}

/** Refused when the firm's hub would hold too many items or too much. `previousBytes`: what the item held, or null for a new one. */
export async function requireRoom(tx: Tx, orgId: string, previousBytes: number | null, nextBytes: number): Promise<void> {
  const [usage] = await tx
    .select({
      itemCount: sql<string>`count(*)`,
      payloadBytes: sql<string>`coalesce(sum(octet_length(${hubItems.payload})), 0)`,
    })
    .from(hubItems)
    .where(eq(hubItems.orgId, orgId));
  if (Number(usage.itemCount) + (previousBytes === null ? 1 : 0) > HUB_MAX_ITEMS_PER_ORG) {
    throw new HubItemError(413, "item_limit", `firm hub item limit reached (${HUB_MAX_ITEMS_PER_ORG})`);
  }
  if (Number(usage.payloadBytes) - (previousBytes ?? 0) + nextBytes > HUB_MAX_STORAGE_BYTES_PER_ORG) {
    throw new HubItemError(413, "storage_limit", `firm hub storage limit reached (${formatMiB(HUB_MAX_STORAGE_BYTES_PER_ORG)})`);
  }
}

/** New firm credentials are shared with everyone. Updates retain the existing
 * credential's audience and owner; public item edits cannot broaden that grant. */
export async function saveCredential(tx: Tx, input: { orgId: string; hubItemId: string; userId: string; value: string | null }): Promise<void> {
  if (input.value === null) {
    await tx.delete(hubSecrets).where(eq(hubSecrets.hubItemId, input.hubItemId));
    return;
  }
  const [existing] = await tx.select().from(hubSecrets).where(and(
    eq(hubSecrets.orgId, input.orgId), eq(hubSecrets.hubItemId, input.hubItemId),
  )).for("update");
  const context = { orgId: input.orgId, hubItemId: input.hubItemId, createdByUserId: existing?.createdByUserId ?? input.userId };
  const encrypted = encryptSecret(input.value, context);
  const sealed = { ciphertext: encrypted.ciphertext, iv: encrypted.iv, authTag: encrypted.authTag, keyVersion: encrypted.keyVersion, allow: existing?.allow ?? normalizeAllow("all") };
  await tx
    .insert(hubSecrets)
    .values({ ...context, ...sealed })
    .onConflictDoUpdate({ target: hubSecrets.hubItemId, set: { ...sealed, createdByUserId: context.createdByUserId, updatedAt: new Date() } });
}

// --- The hub pages (also served to the platform from a firm's data service) ---------------

export type HubPageItem = {
  id: string;
  name: string;
  description: string | null;
  createdByUserId: string;
  sharerEmail: string | null;
  sharerName: string | null;
  version: number;
  pinned: boolean;
  installation: (typeof hubItems.$inferSelect)["installation"];
  updatedAt: Date;
  hasSecret: boolean;
  secretAllow: string | null;
};

/** Everyone who shared something to the hub, for the member filter. */
export async function hubSharers(orgId: string): Promise<{ id: string; email: string | null; name: string | null }[]> {
  return db
    .selectDistinct({ id: hubItems.createdByUserId, email: dataDirUsers.email, name: dataDirUsers.name })
    .from(hubItems)
    .leftJoin(dataDirUsers, eq(dataDirUsers.userId, hubItems.createdByUserId))
    .where(eq(hubItems.orgId, orgId));
}

/** One kind's items as the hub page lists them. */
export async function hubPageItems(
  orgId: string,
  kind: (typeof hubItems.$inferSelect)["kind"],
  options: { member?: string; installationFirst: boolean },
): Promise<HubPageItem[]> {
  const where = options.member
    ? and(eq(hubItems.orgId, orgId), eq(hubItems.kind, kind), eq(hubItems.createdByUserId, options.member))
    : and(eq(hubItems.orgId, orgId), eq(hubItems.kind, kind));
  return db
    .select({
      id: hubItems.id,
      name: hubItems.name,
      description: hubItems.description,
      createdByUserId: hubItems.createdByUserId,
      sharerEmail: dataDirUsers.email,
      sharerName: dataDirUsers.name,
      version: hubItems.version,
      pinned: hubItems.pinned,
      installation: hubItems.installation,
      updatedAt: hubItems.updatedAt,
      hasSecret: sql<boolean>`${hubSecrets.id} is not null`,
      secretAllow: hubSecrets.allow,
    })
    .from(hubItems)
    .leftJoin(dataDirUsers, eq(dataDirUsers.userId, hubItems.createdByUserId))
    .leftJoin(hubSecrets, eq(hubSecrets.hubItemId, hubItems.id))
    .where(where)
    // What everyone gets first; prompt sets as their admins pinned them.
    .orderBy(options.installationFirst ? asc(hubItems.installation) : desc(hubItems.pinned), desc(hubItems.updatedAt));
}


