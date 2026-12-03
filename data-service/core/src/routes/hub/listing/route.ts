import { z } from "zod";
import { resolveHubCaller, withTenantRequest } from "../../../host/index.ts";
import { HubAuthError, hubErrorResponse } from "../../../hub/errors.ts";
import { isAddableKind, KIND_FEATURE, KindSchema, sharerLabel } from "../../../hub/kinds.ts";
import { hubPageItems, hubSharers } from "../../../hub/items.ts";

export const dynamic = "force-dynamic";

const QuerySchema = z.object({ kind: KindSchema, member: z.string().min(1).max(256).optional() });

/**
 * One hub kind as the platform's hub page lists it. The page renders it in
 * the browser for a firm whose hub lives at its own data service.
 */
async function GETWithDatabase(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = QuerySchema.safeParse({ kind: params.get("kind"), member: params.get("member") ?? undefined });
    if (!query.success) throw new HubAuthError(404, "unknown hub kind");
    const caller = await resolveHubCaller(req, KIND_FEATURE[query.data.kind]);
    const [sharers, items] = await Promise.all([
      hubSharers(caller.orgId),
      hubPageItems(caller.orgId, query.data.kind, { member: query.data.member, installationFirst: isAddableKind(query.data.kind) }),
    ]);
    return Response.json({
      isAdmin: caller.isAdmin,
      userId: caller.userId,
      members: sharers.map((row) => ({ id: row.id, label: sharerLabel(row.id, row.email, row.name) })),
      items: items.map((item) => ({ ...item, updatedAt: item.updatedAt.toISOString() })),
    }, { headers: { "Cache-Control": "no-store, private" } });
  } catch (error) {
    return hubErrorResponse(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
