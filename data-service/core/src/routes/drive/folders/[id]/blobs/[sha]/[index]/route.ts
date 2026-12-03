import { createBlobConfirmHandlers } from "../../../../../../../projects/http/blob-confirm-route.ts";
import { withTenantRequest } from "../../../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createBlobConfirmHandlers("folder");
export const POST = withTenantRequest(handlers.POST, "member");
