import { createBlobUploadHandlers } from "../../../../../../projects/http/blob-upload-route.ts";
import { withTenantRequest } from "../../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createBlobUploadHandlers("folder");
export const POST = withTenantRequest(handlers.POST, "member");
