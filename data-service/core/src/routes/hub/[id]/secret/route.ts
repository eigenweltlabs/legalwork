import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../../../db/client.ts";
import { dataDirMembers, hubItems, hubSecrets } from "../../../../db/schema.ts";
import { KIND_FEATURE } from "../../../../hub/kinds.ts";
import { HUB_MAX_SECRET_BYTES, HUB_MAX_SECRET_REQUEST_BYTES } from "../../../../hub/limits.ts";
import { HubRequestBodyError, readLimitedJson } from "../../../../hub/request.ts";
import {
  allowPermitsUser,
  decryptSecret,
  encryptSecret,
  normalizeAllow,
} from "../../../../secrets/crypto.ts";
import { withTenantRequest, resolveHubCaller } from "../../../../host/index.ts";
import { enforceHubRateLimit, hubErrorResponse } from "../../../../hub/errors.ts";

export const dynamic = "force-dynamic";

const IdSchema = z.string().uuid();

const AttachSchema = z.object({
  secret: z.string().min(1),
  // "all" (any firm member may copy) or an explicit clerk-user-id allow-list.
  allow: z.union([z.literal("all"), z.array(z.string().min(1).max(128)).max(100)]).optional(),
});

type RouteParams = { params: Promise<{ id: string }> };

async function loadItem(id: string) {
  const [item] = await db.select().from(hubItems).where(eq(hubItems.id, id)).limit(1);
  return item ?? null;
}

/**
 * Attach (or replace) the encrypted key for an integration the caller OWNS.
 * The plaintext is encrypted here and stored in hub_secrets — never in the hub
 * payload. `allow` decides who may later copy it. Owner-only.
 */
async function POSTWithDatabase(req: Request, { params }: RouteParams) {
  const id = IdSchema.safeParse((await params).id);
  if (!id.success) return new Response("invalid id", { status: 400 });
  try {
    const item = await loadItem(id.data);
    if (!item) return new Response("not found", { status: 404 });
    const caller = await resolveHubCaller(req, KIND_FEATURE[item.kind]);
    enforceHubRateLimit(caller, "write");
    if (item.orgId !== caller.orgId) return new Response("not found", { status: 404 });
    if (item.createdByUserId !== caller.userId) {
      return new Response("only the sharer can attach a key to this item", { status: 403 });
    }

    // Read once the caller may attach a key here.
    let rawBody: unknown;
    try {
      rawBody = await readLimitedJson(req, HUB_MAX_SECRET_REQUEST_BYTES);
    } catch (err) {
      if (err instanceof HubRequestBodyError) {
        return new Response(err.message, { status: err.status });
      }
      throw err;
    }
    const body = AttachSchema.safeParse(rawBody);
    if (!body.success) return new Response("invalid body", { status: 400 });
    if (Buffer.byteLength(body.data.secret, "utf8") > HUB_MAX_SECRET_BYTES) {
      return new Response("shared credential too large (64 KiB max)", { status: 413 });
    }
    if (item.kind !== "mcp" && item.kind !== "integration") {
      return new Response("credentials may only be attached to MCP integrations", { status: 400 });
    }

    const allowInput = body.data.allow ?? "all";
    if (allowInput !== "all" && allowInput.length > 0) {
      const valid = await db
        .select({ userId: dataDirMembers.userId })
        .from(dataDirMembers)
        .where(and(eq(dataDirMembers.orgId, caller.orgId), inArray(dataDirMembers.userId, allowInput)));
      if (new Set(valid.map((row) => row.userId)).size !== new Set(allowInput).size) {
        return new Response("credential allow-list contains a non-member", { status: 400 });
      }
    }
    const context = {
      orgId: caller.orgId,
      hubItemId: item.id,
      createdByUserId: caller.userId,
    };
    const enc = encryptSecret(body.data.secret, context);
    const allow = normalizeAllow(allowInput);
    await db
      .insert(hubSecrets)
      .values({
        orgId: caller.orgId,
        hubItemId: item.id,
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        keyVersion: enc.keyVersion,
        allow,
        createdByUserId: caller.userId,
      })
      .onConflictDoUpdate({
        target: hubSecrets.hubItemId,
        set: {
          ciphertext: enc.ciphertext,
          iv: enc.iv,
          authTag: enc.authTag,
          keyVersion: enc.keyVersion,
          allow,
          updatedAt: new Date(),
        },
      });
    return Response.json({ ok: true });
  } catch (err) {
    return hubErrorResponse(err);
  }
}

/**
 * Return the decrypted key on install — ONLY to a member in the share's
 * allow-list (or "all"). Everyone else gets 403 and installs the template.
 */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  const id = IdSchema.safeParse((await params).id);
  if (!id.success) return new Response("invalid id", { status: 400 });

  try {
    const item = await loadItem(id.data);
    if (!item) return new Response("not found", { status: 404 });
    const caller = await resolveHubCaller(req, KIND_FEATURE[item.kind]);
    enforceHubRateLimit(caller, "secret");
    if (item.orgId !== caller.orgId) return new Response("not found", { status: 404 });
    const [secret] = await db
      .select()
      .from(hubSecrets)
      .where(eq(hubSecrets.hubItemId, item.id))
      .limit(1);
    if (!secret) return new Response("no key attached", { status: 404 });
    if (!allowPermitsUser(secret.allow, caller.userId)) {
      return new Response("not authorized to copy this key", { status: 403 });
    }

    const plaintext = decryptSecret({
      ciphertext: secret.ciphertext,
      iv: secret.iv,
      authTag: secret.authTag,
      keyVersion: secret.keyVersion,
    }, {
      orgId: secret.orgId,
      hubItemId: secret.hubItemId,
      createdByUserId: secret.createdByUserId,
    });
    return Response.json(
      { secret: plaintext },
      { headers: { "Cache-Control": "no-store, private", Pragma: "no-cache" } },
    );
  } catch (err) {
    return hubErrorResponse(err);
  }
}

/** Remove an attached credential. Owner-only; deleting the hub item also cascades. */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  const id = IdSchema.safeParse((await params).id);
  if (!id.success) return new Response("invalid id", { status: 400 });
  try {
    const item = await loadItem(id.data);
    if (!item) return new Response("not found", { status: 404 });
    const caller = await resolveHubCaller(req, KIND_FEATURE[item.kind]);
    enforceHubRateLimit(caller, "write");
    if (item.orgId !== caller.orgId) return new Response("not found", { status: 404 });
    if (item.createdByUserId !== caller.userId) {
      return new Response("only the sharer can remove this credential", { status: 403 });
    }
    await db.delete(hubSecrets).where(and(
      eq(hubSecrets.hubItemId, item.id),
      eq(hubSecrets.orgId, caller.orgId),
    ));
    return Response.json({ ok: true });
  } catch (err) {
    return hubErrorResponse(err);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
export const GET = withTenantRequest(GETWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
