import { createFilesHandlers } from "../../../../projects/http/file-routes.ts";
import { withTenantRequest } from "../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createFilesHandlers("project");
const GETWithDatabase = handlers.GET;
const POSTWithDatabase = handlers.POST;
const DELETEWithDatabase = handlers.DELETE;

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
