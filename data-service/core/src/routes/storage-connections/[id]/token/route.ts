import { z } from "zod";
import { sharedStorageToken } from "../../../../team-storage/connections.ts";
import { withTenantRequest, storageCaller } from "../../../../host/index.ts";
import { storageBody, storageError, storageResponse } from "../../../../team-storage/wire.ts";
import { ConnectorError } from "../../../../team-storage/connector-error.ts";

export const dynamic = "force-dynamic";
const input = z.object({ version: z.number().int().positive(), forceRefresh: z.boolean().default(false), writing: z.boolean().default(false) }).strict();
async function POSTWithDatabase(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    // Credential-bearing responses are desktop-only, with current firm
    // membership and entitlement checked on every request.
    const caller = await storageCaller(req, false, true);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) return storageResponse({ code: "invalid_storage_id" }, 400);
    const body = await storageBody(req, input);
    return storageResponse(await sharedStorageToken(caller.orgId, id, body.version, body.forceRefresh, body.writing));
  } catch (error) {
    if (error instanceof ConnectorError) return storageResponse({ code: error.code }, error.status);
    return storageError(error);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
