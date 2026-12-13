import { eraseRecord } from "../../../../../back-office/erase.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";
export const POST = withTenantRequest(eraseRecord, "member");
