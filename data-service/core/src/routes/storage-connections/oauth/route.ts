import { z } from "zod";
import { cloudStorageProviders, sharedStorageOwner } from "../../../team-storage/connections.ts";
import { withTenantRequest, storageCaller, teamStorageConnector } from "../../../host/index.ts";
import { storageBody, storageError, storageResponse } from "../../../team-storage/wire.ts";
import { ConnectorError } from "../../../team-storage/connector-error.ts";

export const dynamic = "force-dynamic";
const input = z.object({ provider: z.string(), flowId: z.uuid(), storageId: z.uuid().optional() }).strict();
/** Browser and desktop admins can explicitly authorize a team storage account.
 * This creates a scoped sign-in session, never returns provider credentials. */
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await storageCaller(req, true);
    const body = await storageBody(req, input);
    if (!cloudStorageProviders.includes(body.provider)) return storageResponse({ code: "invalid_storage_provider" }, 400);
    const grant = body.storageId ? await sharedStorageOwner(caller.orgId, body.storageId) : undefined;
    if (grant && grant.provider !== body.provider) return storageResponse({ code: "invalid_storage_provider" }, 400);
    return storageResponse(await teamStorageConnector.startConnection(grant?.owner ?? caller, body.provider, body.flowId, grant?.connectionId), 201);
  } catch (error) {
    if (error instanceof ConnectorError) return storageResponse({ code: error.code }, error.status);
    return storageError(error);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
