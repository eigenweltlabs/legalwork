import { createBlobConfirmHandlers } from "../../../../../../projects/http/blob-confirm-route.ts";
import { withTenantRequest } from "../../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createBlobConfirmHandlers("project");
const POSTWithDatabase = handlers.POST;

export const POST = withTenantRequest(POSTWithDatabase, "member");
