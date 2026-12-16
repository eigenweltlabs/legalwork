import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../../db/client.ts";
import { hubItems, hubSecrets } from "../../../db/schema.ts";
import { HUB_INSTALLATIONS, KIND_FEATURE, isAddableKind } from "../../../hub/kinds.ts";
import { HUB_MAX_REQUEST_BYTES, HUB_MAX_SECRET_BYTES } from "../../../hub/limits.ts";
import { HubRequestBodyError, readLimitedJson } from "../../../hub/request.ts";
import { allowPermitsUser, decryptSecret } from "../../../secrets/crypto.ts";
import {
  HubItemError,
  checkedPayload,
  connectorCredential,
  connectorOf,
  firmSecretIn,
  firmSecretKind,
  requireFreeName,
  requireRoom,
  saveCredential,
} from "../../../hub/items.ts";
import { withTenantRequest, requireSameOrigin, resolveHubCaller } from "../../../host/index.ts";
import { enforceHubRateLimit, hubErrorResponse } from "../../../hub/errors.ts";

export const dynamic = "force-dynamic";

const IdSchema = z.string().uuid();

type RouteParams = { params: Promise<{ id: string }> };

/** Fetch one shared item including its payload (install path). */
async function GETWithDatabase(req: Request, { params }: RouteParams) {
  const id = IdSchema.safeParse((await params).id);
  if (!id.success) return new Response("invalid id", { status: 400 });

  try {
    // Feature check needs the item's kind — look it up first, then gate.
    const [item] = await db
      .select()
      .from(hubItems)
      .where(eq(hubItems.id, id.data))
      .limit(1);
    if (!item) return new Response("not found", { status: 404 });

    const caller = await resolveHubCaller(req, KIND_FEATURE[item.kind]);
    enforceHubRateLimit(caller, "read");
    if (item.orgId !== caller.orgId) return new Response("not found", { status: 404 });
    const [secret] = await db
      .select({ id: hubSecrets.id, allow: hubSecrets.allow })
      .from(hubSecrets)
      .where(and(eq(hubSecrets.hubItemId, item.id), eq(hubSecrets.orgId, caller.orgId)))
      .limit(1);

    return Response.json(
      {
        id: item.id,
        kind: item.kind,
        name: item.name,
        description: item.description,
        createdByUserId: item.createdByUserId,
        version: item.version,
        updatedAt: item.updatedAt,
        pinned: item.pinned,
        installation: item.installation,
        hasSecret: Boolean(secret),
        canAccessSecret: secret ? allowPermitsUser(secret.allow, caller.userId) : false,
        payload: JSON.parse(item.payload),
      },
      { headers: { "Cache-Control": "no-store, private", Pragma: "no-cache" } },
    );
  } catch (err) {
    return hubErrorResponse(err);
  }
}

const PatchSchema = z.object({
  pinned: z.boolean().optional(),
  installation: z.enum(HUB_INSTALLATIONS).optional(),
  name: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
  description: z.string().max(500).optional(),
  payload: z.unknown().optional(),
  firmSecret: z.string().min(1).max(HUB_MAX_SECRET_BYTES).optional(),
});

/**
 * Change a shared item: admin-only. Pin / unpin from any admin session; who
 * gets it and what it consists of only on the platform (never from LegalWork,
 * whose token is never an admin's here). A change of its content bumps the
 * version, so LegalWork installs it again. A connector keeps the firm's key or
 * client secret unless a new one comes along.
 */
async function PATCHWithDatabase(req: Request, { params }: RouteParams) {
  const id = IdSchema.safeParse((await params).id);
  if (!id.success) return new Response("invalid id", { status: 400 });

  try {
    const [item] = await db
      .select()
      .from(hubItems)
      .where(eq(hubItems.id, id.data))
      .limit(1);
    if (!item) return new Response("not found", { status: 404 });

    // Who asks comes before the body (up to 24 MB) is read.
    const caller = await resolveHubCaller(req, KIND_FEATURE[item.kind]);
    enforceHubRateLimit(caller, "write");
    if (item.orgId !== caller.orgId) return new Response("not found", { status: 404 });
    if (!caller.isAdmin) {
      return new Response("only an org admin can change items", { status: 403 });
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
    const body = PatchSchema.safeParse(rawBody);
    if (!body.success) return new Response("invalid body", { status: 400 });
    const { pinned, installation, name, description, payload, firmSecret } = body.data;
    const changesContent = name !== undefined || description !== undefined || payload !== undefined || firmSecret !== undefined;
    if (installation === undefined && !changesContent) {
      if (pinned === undefined) return new Response("invalid body", { status: 400 });
      await db
        .update(hubItems)
        .set({ pinned })
        .where(and(eq(hubItems.id, item.id), eq(hubItems.orgId, caller.orgId)));
      return Response.json({ ok: true, pinned });
    }
    requireSameOrigin(req);
    const kind = item.kind;
    if (!isAddableKind(kind)) return Response.json({ error: "invalid_kind" }, { status: 400 });
    if (name !== undefined && kind !== "review_set" && !/^[a-z0-9][a-z0-9-_]*$/i.test(name)) {
      return Response.json({ error: "invalid_name" }, { status: 400 });
    }

    const saved = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`hub:${caller.orgId}`}))`);
      if (name !== undefined && name !== item.name) await requireFreeName(tx, caller.orgId, kind, name, item.id);
      let payloadJson = payload === undefined ? item.payload : checkedPayload(kind, payload);
      if (payload !== undefined) {
        await requireRoom(tx, caller.orgId, Buffer.byteLength(item.payload, "utf8"), Buffer.byteLength(payloadJson, "utf8"));
      }
      if (kind === "mcp" && (payload !== undefined || firmSecret !== undefined)) {
        const [kept] = await tx.select().from(hubSecrets)
          .where(eq(hubSecrets.hubItemId, item.id)).for("update");
        // Editing the public item does not grant access to its attached key.
        if (kept && !allowPermitsUser(kept.allow, caller.userId)) {
          throw new HubItemError(403, "credential_access_required");
        }
        let connector = connectorOf(JSON.parse(payloadJson));
        if (!connector) throw new HubItemError(400, "invalid_payload");
        const want = firmSecretKind(connector);
        let secret = firmSecret ?? null;
        if (want && secret === null) {
          const plaintext = kept
            ? decryptSecret(kept, { orgId: kept.orgId, hubItemId: kept.hubItemId, createdByUserId: kept.createdByUserId })
            : null;
          const found = plaintext ? firmSecretIn(connectorOf(JSON.parse(item.payload)), plaintext, want) : null;
          secret = found?.value ?? null;
          // A share from LegalWork named its header or variable itself: it keeps that name.
          if (want === "key" && found?.name && connector.access && !connector.access.name) {
            connector = { ...connector, access: { ...connector.access, name: found.name } };
            payloadJson = JSON.stringify(connector);
          }
        }
        if (want === "key" && secret === null) throw new HubItemError(400, "firm_secret_required");
        await saveCredential(tx, {
          orgId: caller.orgId,
          hubItemId: item.id,
          userId: caller.userId,
          value: want && secret !== null ? connectorCredential(connector, secret) : null,
        });
      }
      const [row] = await tx
        .update(hubItems)
        .set({
          ...(installation !== undefined ? { installation } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(changesContent
            ? {
                name: name ?? item.name,
                description: description === undefined ? item.description : description || null,
                payload: payloadJson,
                version: sql`${hubItems.version} + 1`,
                updatedAt: new Date(),
              }
            : {}),
        })
        .where(and(eq(hubItems.id, item.id), eq(hubItems.orgId, caller.orgId)))
        .returning({ id: hubItems.id, version: hubItems.version });
      return row;
    });
    return Response.json({ id: saved.id, version: saved.version });
  } catch (err) {
    if (err instanceof HubItemError) return Response.json({ error: err.code, message: err.message }, { status: err.status });
    return hubErrorResponse(err);
  }
}

/** Remove a shared item: the sharer or an org admin (web session). */
async function DELETEWithDatabase(req: Request, { params }: RouteParams) {
  const id = IdSchema.safeParse((await params).id);
  if (!id.success) return new Response("invalid id", { status: 400 });

  try {
    const [item] = await db
      .select()
      .from(hubItems)
      .where(eq(hubItems.id, id.data))
      .limit(1);
    if (!item) return new Response("not found", { status: 404 });

    const caller = await resolveHubCaller(req, KIND_FEATURE[item.kind]);
    enforceHubRateLimit(caller, "write");
    if (item.orgId !== caller.orgId) return new Response("not found", { status: 404 });
    if (item.createdByUserId !== caller.userId && !caller.isAdmin) {
      return new Response("only the sharer or an org admin can remove this", {
        status: 403,
      });
    }

    await db
      .delete(hubItems)
      .where(and(eq(hubItems.id, item.id), eq(hubItems.orgId, caller.orgId)));
    return Response.json({ ok: true });
  } catch (err) {
    return hubErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PATCH = withTenantRequest(PATCHWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
