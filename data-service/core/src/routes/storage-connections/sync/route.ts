import { syncStorageConnections } from "../../../team-storage/connections.ts";
import { withTenantRequest, storageCaller } from "../../../host/index.ts";
import { storageError, storageResponse } from "../../../team-storage/wire.ts";

export const dynamic = "force-dynamic";
async function GETWithDatabase(req: Request) {
  try {
    const caller = await storageCaller(req, false, true);
    return storageResponse({
      schemaVersion: 1,
      orgId: caller.orgId,
      canManage: caller.isAdmin,
      connections: await syncStorageConnections(caller.orgId, req.headers.get("x-legalwork-storage-capabilities") === "native-cloud-sharing-v1",
        req.headers.get("x-legalwork-storage-drive-connections") === "v1"),
    });
  } catch (error) {
    return storageError(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
