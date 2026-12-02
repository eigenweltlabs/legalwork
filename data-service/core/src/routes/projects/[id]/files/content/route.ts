import { createContentHandlers } from "../../../../../projects/http/content-route.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createContentHandlers("project");
const GETWithDatabase = handlers.GET;

export const GET = withTenantRequest(GETWithDatabase, "member");
