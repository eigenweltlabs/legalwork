import { createContentHandlers } from "../../../../../../projects/http/content-route.ts";
import { withTenantRequest } from "../../../../../../host/index.ts";

export const dynamic = "force-dynamic";

const handlers = createContentHandlers("folder");
export const GET = withTenantRequest(handlers.GET, "member");
