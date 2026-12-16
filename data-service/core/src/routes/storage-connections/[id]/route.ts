import { z } from "zod";
import { storageUpdateSchema } from "../../../team-storage/schema.ts";
import { removeStorageConnection, saveStorageConnection, StorageSettingsError } from "../../../team-storage/connections.ts";
import { withTenantRequest, storageCaller } from "../../../host/index.ts";
import { storageBody, storageError, storageResponse } from "../../../team-storage/wire.ts";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
async function connectionId(params: Params["params"]) {
  const id = z
    .string()
    .uuid()
    .safeParse((await params).id);
  if (!id.success) throw new StorageSettingsError(400, "invalid_storage_id");
  return id.data;
}
async function PUTWithDatabase(req: Request, { params }: Params) {
  try {
    const caller = await storageCaller(req, true);
    const id = await connectionId(params);
    const value = await storageBody(req, storageUpdateSchema);
    return storageResponse({
      connection: await saveStorageConnection(caller.orgId, caller.userId, value.input, {
        id,
        version: value.version,
      }),
    });
  } catch (error) {
    return storageError(error);
  }
}
async function DELETEWithDatabase(req: Request, { params }: Params) {
  try {
    const caller = await storageCaller(req, true);
    const id = await connectionId(params);
    const value = await storageBody(req, z.object({ version: z.number().int().positive() }));
    await removeStorageConnection(caller.orgId, id, value.version);
    return storageResponse({ ok: true });
  } catch (error) {
    return storageError(error);
  }
}

export const PUT = withTenantRequest(PUTWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
