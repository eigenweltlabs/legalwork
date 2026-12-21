import { addAttachments, listTaskAttachments } from "../../../../../back-office/task-parts.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";
export const GET = withTenantRequest(listTaskAttachments, "member");
export const POST = withTenantRequest(addAttachments, "member");
