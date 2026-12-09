import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client.ts";
import { dataDirMembers, dataDirUsers, hubItems, hubSecrets } from "../../db/schema.ts";
import {
  HUB_MAX_ITEMS_PER_ORG,
  HUB_MAX_PAYLOAD_BYTES,
  HUB_MAX_REQUEST_BYTES,
  HUB_MAX_SECRET_BYTES,
  HUB_MAX_STORAGE_BYTES_PER_ORG,
  formatMiB,
} from "../../hub/limits.ts";
import { HubRequestBodyError, readLimitedJson } from "../../hub/request.ts";
import { findSecretInPayload } from "../../hub/sanitize.ts";
import { APP_KIND, HUB_INSTALLATIONS, HUB_KINDS, KIND_FEATURE, KindSchema, isAddableKind, type AddableKind, type HubInstallation } from "../../hub/kinds.ts";
import {
  allowPermitsUser,
  encryptSecret,
  normalizeAllow,
} from "../../secrets/crypto.ts";
import {
  HubItemError,
  checkedPayload,
  connectorCredential,
  connectorOf,
  firmSecretKind,
  requireAppPackage,
  requireFreeName,
  requireRoom,
  saveCredential,
} from "../../hub/items.ts";
import { enforcedOrgPolicy } from "../../org-policy/service.ts";
import { withTenantRequest, isBrowserRequest, requireSameOrigin, resolveHubCaller } from "../../host/index.ts";
import { enforceHubRateLimit, hubErrorResponse } from "../../hub/errors.ts";
import { type DataCaller } from "../../host/contract.ts";

export const dynamic = "force-dynamic";

const UpsertSchema = z.object({
  kind: KindSchema,
  // A prompt set keeps the name a person gave it; everything else is installed
  // under its name as a folder or config key, so letters, digits, - and _ only.
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  description: z.string().max(500).optional(),
  payload: z.unknown(),
  // null explicitly removes a prior credential. For MCP items omission is also
  // treated as removal so an older client cannot accidentally preserve a key.
  secret: z
    .object({
      value: z.string().min(1),
      allow: z.union([z.literal("all"), z.array(z.string().min(1).max(128)).max(100)]),
    })
    .nullable()
    .optional(),
  // Only an admin adding an item on the platform: who gets it, and the
  // connector's key or OAuth client secret, which the platform keeps.
  installation: z.enum(HUB_INSTALLATIONS).optional(),
  firmSecret: z.string().min(1).max(HUB_MAX_SECRET_BYTES).optional(),
}).refine((item) => item.kind === "review_set" || /^[a-z0-9][a-z0-9-_]*$/i.test(item.name), {
  message: "letters, digits, - and _ only",
  path: ["name"],
});

/**
 * List the firm's shared items (metadata only — payloads via /api/hub/{id}).
 * `?kind=` returns one category; `?all=1` returns every team category at once
 * (for the team hub's cross-category browse; never apps, see APP_KIND). Each
 * row carries the sharer's identity (for "filter by team member") and whether
 * a key is attached.
 */
async function GETWithDatabase(req: Request) {
  const url = new URL(req.url);
  const all = url.searchParams.get("all") === "1";
  const kind = KindSchema.safeParse(url.searchParams.get("kind") ?? "workflow");
  if (!all && !kind.success) return new Response("invalid kind", { status: 400 });

  try {
    const caller = await resolveHubCaller(
      req,
      all ? "admin_hub" : KIND_FEATURE[kind.data!],
    );
    enforceHubRateLimit(caller, "read");
    const kindFilter = all
      ? inArray(hubItems.kind, [...HUB_KINDS, "integration"])
      : eq(hubItems.kind, kind.data!);
    const rows = await db
      .select({
        id: hubItems.id,
        kind: hubItems.kind,
        name: hubItems.name,
        description: hubItems.description,
        createdByUserId: hubItems.createdByUserId,
        createdByName: dataDirUsers.name,
        createdByEmail: dataDirUsers.email,
        version: hubItems.version,
        updatedAt: hubItems.updatedAt,
        pinned: hubItems.pinned,
        installation: hubItems.installation,
        hasSecret: sql<boolean>`${hubSecrets.id} is not null`,
        secretAllow: hubSecrets.allow,
      })
      .from(hubItems)
      .leftJoin(dataDirUsers, eq(dataDirUsers.userId, hubItems.createdByUserId))
      .leftJoin(hubSecrets, eq(hubSecrets.hubItemId, hubItems.id))
      .where(and(eq(hubItems.orgId, caller.orgId), kindFilter))
      .orderBy(desc(hubItems.pinned), desc(hubItems.updatedAt));
    const items = rows.map(({ secretAllow, ...item }) => ({
      ...item,
      canAccessSecret:
        item.hasSecret && secretAllow !== null
          ? allowPermitsUser(secretAllow, caller.userId)
          : false,
    }));
    return Response.json(
      { items },
      { headers: { "Cache-Control": "no-store, private", Pragma: "no-cache" } },
    );
  } catch (err) {
    return hubErrorResponse(err);
  }
}

type Upsert = z.infer<typeof UpsertSchema>;

/**
 * An admin adds an item on the platform and decides who gets it. Its name is
 * the only one of its kind in the firm: LegalWork installs it under that name.
 */
async function addFromPlatform(
  caller: DataCaller,
  item: Upsert & { kind: AddableKind; installation: HubInstallation },
): Promise<Response> {
  const payloadJson = checkedPayload(item.kind, item.payload);
  const connector = item.kind === "mcp" ? connectorOf(item.payload) : null;
  const secretKind = connector ? firmSecretKind(connector) : null;
  if (secretKind === "key" && !item.firmSecret) throw new HubItemError(400, "firm_secret_required");
  const credential = connector && secretKind && item.firmSecret ? connectorCredential(connector, item.firmSecret) : null;
  const saved = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`hub:${caller.orgId}`}))`);
    await requireFreeName(tx, caller.orgId, item.kind, item.name);
    await requireRoom(tx, caller.orgId, null, Buffer.byteLength(payloadJson, "utf8"));
    const [row] = await tx
      .insert(hubItems)
      .values({
        orgId: caller.orgId,
        kind: item.kind,
        name: item.name,
        description: item.description || null,
        createdByUserId: caller.userId,
        payload: payloadJson,
        installation: item.installation,
      })
      .returning({ id: hubItems.id, version: hubItems.version });
    if (credential) await saveCredential(tx, { orgId: caller.orgId, hubItemId: row.id, userId: caller.userId, value: credential });
    return row;
  });
  return Response.json({ id: saved.id, version: saved.version });
}

/**
 * Share (upsert by org+author+kind+name): any member publishes their OWN item;
 * re-sharing bumps the version. Per-author scoping lets teammates share
 * same-named items without colliding. With `installation`, an admin adds an
 * item on the platform instead (addFromPlatform).
 */
async function POSTWithDatabase(req: Request) {
  // Who asks comes first: a request nobody signed in never has its body (up to
  // 24 MB) read and parsed. Every plan with the hub has both of its features,
  // so the kind's own is checked once the body names it.
  let caller: DataCaller;
  try {
    // The firm's real role, from LegalWork too: only the policy check below reads it.
    caller = await resolveHubCaller(req, "admin_hub", { allowDesktopAdmin: true });
  } catch (err) {
    return hubErrorResponse(err);
  }
  let rawBody: unknown;
  try {
    rawBody = await readLimitedJson(req, HUB_MAX_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof HubRequestBodyError) {
      return new Response(err.message, { status: err.status });
    }
    throw err;
  }
  const body = UpsertSchema.safeParse(rawBody);
  if (!body.success) return new Response("invalid item", { status: 400 });

  const payloadJson = JSON.stringify(body.data.payload ?? null);
  const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
  if (payloadBytes > HUB_MAX_PAYLOAD_BYTES) {
    return new Response(`payload too large (${formatMiB(HUB_MAX_PAYLOAD_BYTES)} max)`, {
      status: 413,
    });
  }

  const secretValue = body.data.secret?.value;
  if (secretValue !== undefined && Buffer.byteLength(secretValue, "utf8") > HUB_MAX_SECRET_BYTES) {
    return new Response("shared credential too large (64 KiB max)", { status: 413 });
  }
  if (body.data.secret && body.data.kind !== "mcp" && body.data.kind !== "integration") {
    return new Response("credentials may only be attached to MCP integrations", { status: 400 });
  }

  // Backstop: the payload must stay secret-free. Integration keys ride the
  // separate encrypted hub_secrets channel (POST /api/hub/{id}/secret), never
  // the payload — so this guard remains fully in force.
  const secretPath = findSecretInPayload(body.data.payload, {
    allowTopLevelStructuralKey:
      body.data.kind === "mcp" || body.data.kind === "integration",
    allowColumnKeys: body.data.kind === "review_set",
    allowFilePaths: body.data.kind === APP_KIND,
  });
  if (secretPath) {
    return new Response(
      `payload contains a secret-shaped field (${secretPath}); strip secrets before sharing`,
      { status: 400 },
    );
  }

  try {
    const feature = KIND_FEATURE[body.data.kind];
    if (!caller.plan.features.includes(feature)) return new Response(`subscription feature ${feature} required`, { status: 403 });
    enforceHubRateLimit(caller, "write");
    const { installation, firmSecret, kind } = body.data;
    if (installation !== undefined) {
      // Who gets an item is decided on the platform, never pushed from LegalWork.
      if (!isBrowserRequest(req) || !caller.isAdmin) return Response.json({ error: "admin_required" }, { status: 403 });
      requireSameOrigin(req);
      if (!isAddableKind(kind)) return Response.json({ error: "invalid_kind" }, { status: 400 });
      return await addFromPlatform(caller, { ...body.data, kind, installation });
    }
    if (firmSecret !== undefined) return Response.json({ error: "firm_secret_from_platform_only" }, { status: 400 });
    if (!caller.isAdmin && (await enforcedOrgPolicy(caller.orgId, "hub.whoCanShare")) === "admins") {
      return Response.json(
        { code: "org_policy_hub_admins_only", message: "Your firm lets only its admins share to the Firm Hub." },
        { status: 403 },
      );
    }
    // An app is named by its ID, the one its manifest carries.
    if (kind === APP_KIND) requireAppPackage(body.data.name, body.data.payload);
    const allow = body.data.secret?.allow ?? "all";
    if (allow !== "all" && allow.length > 0) {
      const valid = await db
        .select({ userId: dataDirMembers.userId })
        .from(dataDirMembers)
        .where(and(eq(dataDirMembers.orgId, caller.orgId), inArray(dataDirMembers.userId, allow)));
      if (new Set(valid.map((row) => row.userId)).size !== new Set(allow).size) {
        return new Response("credential allow-list contains a non-member", { status: 400 });
      }
    }

    const item = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`hub:${caller.orgId}`}))`);
      const [existing] = await tx
        .select({ id: hubItems.id, payload: hubItems.payload })
        .from(hubItems)
        .where(and(
          eq(hubItems.orgId, caller.orgId),
          eq(hubItems.createdByUserId, caller.userId),
          eq(hubItems.kind, body.data.kind),
          eq(hubItems.name, body.data.name),
        ))
        .limit(1);
      const [usage] = await tx
        .select({
          itemCount: sql<string>`count(*)`,
          payloadBytes: sql<string>`coalesce(sum(octet_length(${hubItems.payload})), 0)`,
        })
        .from(hubItems)
        .where(eq(hubItems.orgId, caller.orgId));
      const projectedCount = Number(usage.itemCount) + (existing ? 0 : 1);
      const projectedBytes =
        Number(usage.payloadBytes) -
        (existing ? Buffer.byteLength(existing.payload, "utf8") : 0) +
        payloadBytes;
      if (projectedCount > HUB_MAX_ITEMS_PER_ORG) {
        throw new HubRequestBodyError(413, `firm hub item limit reached (${HUB_MAX_ITEMS_PER_ORG})`);
      }
      if (projectedBytes > HUB_MAX_STORAGE_BYTES_PER_ORG) {
        throw new HubRequestBodyError(
          413,
          `firm hub storage limit reached (${formatMiB(HUB_MAX_STORAGE_BYTES_PER_ORG)})`,
        );
      }

      const [saved] = await tx
        .insert(hubItems)
        .values({
          orgId: caller.orgId,
          kind: body.data.kind,
          name: body.data.name,
          description: body.data.description,
          createdByUserId: caller.userId,
          payload: payloadJson,
        })
        .onConflictDoUpdate({
          target: [hubItems.orgId, hubItems.createdByUserId, hubItems.kind, hubItems.name],
          set: {
            description: body.data.description,
            payload: payloadJson,
            version: sql`${hubItems.version} + 1`,
            updatedAt: new Date(),
          },
        })
        .returning({ id: hubItems.id, version: hubItems.version });

      if (secretValue !== undefined) {
        const context = {
          orgId: caller.orgId,
          hubItemId: saved.id,
          createdByUserId: caller.userId,
        };
        const encrypted = encryptSecret(secretValue, context);
        await tx
          .insert(hubSecrets)
          .values({
            ...context,
            ciphertext: encrypted.ciphertext,
            iv: encrypted.iv,
            authTag: encrypted.authTag,
            keyVersion: encrypted.keyVersion,
            allow: normalizeAllow(allow),
          })
          .onConflictDoUpdate({
            target: hubSecrets.hubItemId,
            set: {
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              authTag: encrypted.authTag,
              keyVersion: encrypted.keyVersion,
              allow: normalizeAllow(allow),
              updatedAt: new Date(),
            },
          });
      } else if (
        body.data.secret === null ||
        body.data.kind === "mcp" ||
        body.data.kind === "integration"
      ) {
        await tx.delete(hubSecrets).where(eq(hubSecrets.hubItemId, saved.id));
      }
      return saved;
    });
    return Response.json({ id: item.id, version: item.version });
  } catch (err) {
    if (err instanceof HubRequestBodyError) {
      return new Response(err.message, { status: err.status });
    }
    if (err instanceof HubItemError) return Response.json({ error: err.code, message: err.message }, { status: err.status });
    return hubErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
