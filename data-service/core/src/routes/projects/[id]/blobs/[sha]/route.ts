import { createBlobUploadHandlers } from "../../../../../projects/http/blob-upload-route.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createBlobUploadHandlers("project");
const POSTWithDatabase = handlers.POST;

export const POST = withTenantRequest(POSTWithDatabase, "member");
