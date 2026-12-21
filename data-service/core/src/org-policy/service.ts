// The firm's policy: the settings and permissions its
// admins set on the Policies page, which LegalWork enforces for every member
// (contract/org-policy.ts). Admins edit it in a browser session; a
// member's LegalWork reads it, and the secrets it refers to, with its token.
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ORG_POLICY_SCHEMA_VERSION,
  canonicalBackOfficeAudit,
  orgPolicyIssues,
  orgPolicySecretRefs,
  parseOrgPolicyEntries,
  type OrgPolicyAdminView,
  type OrgPolicyEntries,
  type OrgPolicyKey,
  type OrgPolicyUpdate,
  type OrgPolicyValue,
} from "../contract/index.ts";
import { db } from "../db/client.ts";
import { dataDirUsers, orgPolicies, orgPolicyRevisions, orgPolicySecrets } from "../db/schema.ts";
import { decryptSecret, encryptSecret } from "../secrets/crypto.ts";
import { lockBackOfficeRevisions, withBackOfficeRevisions } from "../back-office/revision-history.ts";

export class OrgPolicyError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export type OrgPolicy = {
  revision: number;
  entries: OrgPolicyEntries;
  updatedAt: Date | null;
  updatedByUserId: string | null;
};

// Bound to the firm, the secret's name and who set it: a value never opens under another.
const secretContext = (orgId: string, ref: string, userId: string) => ({
  orgId,
  hubItemId: `policy:${ref}`,
  createdByUserId: userId,
});

/** Revision 0 and no entries when the firm has none. */
export async function getOrgPolicy(orgId: string): Promise<OrgPolicy> {
  const [row] = await db.select().from(orgPolicies).where(eq(orgPolicies.orgId, orgId)).limit(1);
  if (!row) return { revision: 0, entries: {}, updatedAt: null, updatedByUserId: null };
  return {
    revision: row.revision,
    entries: parseOrgPolicyEntries(row.entries),
    updatedAt: row.updatedAt,
    updatedByUserId: row.updatedByUserId,
  };
}

/** What desktop exchange and refresh carry, so LegalWork pulls a policy it does not have yet. */
export async function getOrgPolicyRevision(orgId: string): Promise<number> {
  const [row] = await db
    .select({ revision: orgPolicies.revision })
    .from(orgPolicies)
    .where(eq(orgPolicies.orgId, orgId))
    .limit(1);
  return row?.revision ?? 0;
}

/** The value of a key the firm enforces; undefined when it is a default or not managed. */
export async function enforcedOrgPolicy<K extends OrgPolicyKey>(
  orgId: string,
  key: K,
): Promise<OrgPolicyValue<K> | undefined> {
  const entry = (await getOrgPolicy(orgId)).entries[key];
  return entry?.mode === "enforced" ? entry.value : undefined;
}

/**
 * Check an update against the stored policy (pure): the entries to store, the
 * secrets to write, and the stored ones the policy no longer refers to.
 */
export function planOrgPolicyUpdate(current: { revision: number; secretRefs: readonly string[] }, update: OrgPolicyUpdate) {
  if (update.revision !== current.revision) throw new OrgPolicyError(409, "org_policy_conflict");
  const issues = orgPolicyIssues(update.entries);
  if (issues.length > 0) throw new OrgPolicyError(400, "org_policy_invalid", { issues });
  const entries = parseOrgPolicyEntries(update.entries);
  const referenced = orgPolicySecretRefs(entries);
  const changes = new Map(Object.entries(update.secrets ?? {}));
  const missing = referenced.filter((ref) =>
    changes.has(ref) ? changes.get(ref) === null : !current.secretRefs.includes(ref),
  );
  if (missing.length > 0) throw new OrgPolicyError(400, "org_policy_secret_missing", { refs: missing });
  const set: [string, string][] = [];
  for (const ref of referenced) {
    const value = changes.get(ref);
    if (typeof value === "string") set.push([ref, value]);
  }
  return { entries, set, remove: current.secretRefs.filter((ref) => !referenced.includes(ref)) };
}

/** Replace the whole policy; a stale `revision` is a conflict. Every save leaves a history row. */
export async function saveOrgPolicy(orgId: string, actorUserId: string, update: OrgPolicyUpdate): Promise<OrgPolicy> {
  return db.transaction(async (tx) => {
    // All writers acquire the revision lock before the policy lock/row. This
    // also serializes first-stream baselines with permission changes.
    await lockBackOfficeRevisions(tx, orgId);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`policy:${orgId}`}))`);
    const [row] = await tx.select({ revision: orgPolicies.revision, entries: orgPolicies.entries }).from(orgPolicies).where(eq(orgPolicies.orgId, orgId));
    const stored = await tx.select({ ref: orgPolicySecrets.ref }).from(orgPolicySecrets).where(eq(orgPolicySecrets.orgId, orgId));
    const current = { revision: row?.revision ?? 0, secretRefs: stored.map((secret) => secret.ref) };
    const plan = planOrgPolicyUpdate(current, update);
    const write = async () => {
      const now = new Date();
      // Encryption happens before any write. Missing/invalid keys fail closed.
      const sealed = plan.set.map(([ref, value]) => ({
        orgId,
        ref,
        ...encryptSecret(value, secretContext(orgId, ref, actorUserId)),
        updatedByUserId: actorUserId,
        updatedAt: now,
      }));
      const values = { revision: current.revision + 1, entries: plan.entries, updatedByUserId: actorUserId, updatedAt: now };
      await tx.insert(orgPolicies).values({ orgId, ...values }).onConflictDoUpdate({ target: orgPolicies.orgId, set: values });
      await tx.insert(orgPolicyRevisions).values({ orgId, revision: values.revision, entries: plan.entries, actorUserId, createdAt: now });
      const replaced = [...plan.remove, ...plan.set.map(([ref]) => ref)];
      if (replaced.length > 0)
        await tx.delete(orgPolicySecrets).where(and(eq(orgPolicySecrets.orgId, orgId), inArray(orgPolicySecrets.ref, replaced)));
      if (sealed.length > 0) await tx.insert(orgPolicySecrets).values(sealed);
      return { revision: values.revision, entries: plan.entries, updatedAt: now, updatedByUserId: actorUserId };
    };
    // `records.sync` turns Back Office sync on or off too (migrations/0007).
    const subset = (entries: OrgPolicyEntries) => canonicalBackOfficeAudit(z.json().parse(Object.fromEntries(Object.entries(entries).filter(([key]) => key.startsWith("backOffice.") || key === "records.sync"))));
    if (subset(parseOrgPolicyEntries(row?.entries)) !== subset(plan.entries)) {
      const initialized = await tx.execute(sql`SELECT 1 FROM back_office_revision_streams WHERE org_id=${orgId}`);
      if (initialized.rows.length)
        return withBackOfficeRevisions({ orgId, userId: actorUserId }, "policy.permissions", write, tx);
    }
    return write();
  });
}

/** The values of the secrets the current policy refers to, read with the revision they belong to. */
export async function getOrgPolicySecrets(orgId: string): Promise<{ revision: number; secrets: Record<string, string> }> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx.select().from(orgPolicies).where(eq(orgPolicies.orgId, orgId));
      if (!row) return { revision: 0, secrets: {} };
      const refs = orgPolicySecretRefs(parseOrgPolicyEntries(row.entries));
      const rows = refs.length
        ? await tx
            .select()
            .from(orgPolicySecrets)
            .where(and(eq(orgPolicySecrets.orgId, orgId), inArray(orgPolicySecrets.ref, refs)))
        : [];
      return {
        revision: row.revision,
        secrets: Object.fromEntries(
          rows.map((secret) => [secret.ref, decryptSecret(secret, secretContext(orgId, secret.ref, secret.updatedByUserId))]),
        ),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * The firm's key of one of its own chat or SystemOne providers, for the
 * endpoint it was saved with only: a stored key never goes to another address.
 */
export async function getOrgProviderKey(
  orgId: string,
  kind: "chat" | "systemOne",
  providerId: string,
  endpoint: string,
): Promise<string | undefined> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx.select().from(orgPolicies).where(eq(orgPolicies.orgId, orgId));
      const entries = parseOrgPolicyEntries(row?.entries);
      const provider = kind === "chat"
        ? entries["ai.chat.providers"]?.value.find((each) => each.id === providerId && each.source.type === "custom" && each.source.baseURL === endpoint)
        : entries["ai.systemOne.providers"]?.value.find((each) => each.id === providerId && each.endpoint === endpoint);
      if (provider?.key.by !== "firm") return undefined;
      const [secret] = await tx
        .select()
        .from(orgPolicySecrets)
        .where(and(eq(orgPolicySecrets.orgId, orgId), eq(orgPolicySecrets.ref, provider.key.secretRef)));
      return secret ? decryptSecret(secret, secretContext(orgId, secret.ref, secret.updatedByUserId)) : undefined;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** What the Policies and Models pages edit. Secret values never leave the platform: only which are set. */
export async function getOrgPolicyAdminView(orgId: string, canManage: boolean): Promise<OrgPolicyAdminView> {
  const policy = await getOrgPolicy(orgId);
  const [secrets, [author]] = await Promise.all([
    db.select({ ref: orgPolicySecrets.ref }).from(orgPolicySecrets).where(eq(orgPolicySecrets.orgId, orgId)).orderBy(orgPolicySecrets.ref),
    policy.updatedByUserId
      ? db.select({ name: dataDirUsers.name, email: dataDirUsers.email }).from(dataDirUsers).where(eq(dataDirUsers.userId, policy.updatedByUserId)).limit(1)
      : [],
  ]);
  return {
    schemaVersion: ORG_POLICY_SCHEMA_VERSION,
    revision: policy.revision,
    entries: policy.entries,
    configuredSecrets: secrets.map((secret) => secret.ref),
    canManage,
    updatedAt: policy.updatedAt?.toISOString() ?? null,
    updatedByName: author?.name?.trim() || author?.email?.trim() || null,
  };
}
