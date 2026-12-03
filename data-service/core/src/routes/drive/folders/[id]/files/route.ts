import { createFilesHandlers } from "../../../../../projects/http/file-routes.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createFilesHandlers("folder");
export const GET = withTenantRequest(handlers.GET, "member");
export const POST = withTenantRequest(handlers.POST, "member");
export const DELETE = withTenantRequest(handlers.DELETE, "member");
