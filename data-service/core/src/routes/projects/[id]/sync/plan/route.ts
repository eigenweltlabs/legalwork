import { createSyncHandlers } from "../../../../../projects/http/sync-routes.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createSyncHandlers("project");
const POSTWithDatabase = handlers.plan;

export const POST = withTenantRequest(POSTWithDatabase, "member");
