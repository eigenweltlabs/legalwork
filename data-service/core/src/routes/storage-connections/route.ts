import { storageInputSchema } from "../../team-storage/schema.ts";
import { listStorageConnections, saveStorageConnection } from "../../team-storage/connections.ts";
import { withTenantRequest, storageCaller } from "../../host/index.ts";
import { storageBody, storageError, storageResponse } from "../../team-storage/wire.ts";

export const dynamic = "force-dynamic";
async function GETWithDatabase(req: Request) {
  try {
    const caller = await storageCaller(req);
    return storageResponse({
      schemaVersion: 1,
      orgId: caller.orgId,
      canManage: caller.isAdmin,
      connections: await listStorageConnections(caller.orgId),
    });
  } catch (error) {
    return storageError(error);
  }
}
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await storageCaller(req, true);
    const value = await storageBody(req, storageInputSchema);
    return storageResponse({ connection: await saveStorageConnection(caller.orgId, caller.userId, value) }, 201);
  } catch (error) {
    return storageError(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
