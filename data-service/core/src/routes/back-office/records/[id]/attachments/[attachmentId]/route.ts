import { deleteTaskAttachment, readTaskAttachment } from "../../../../../../back-office/task-parts.ts";
import { withTenantRequest } from "../../../../../../host/index.ts";

export const dynamic = "force-dynamic";
export const GET = withTenantRequest(readTaskAttachment, "member");
export const DELETE = withTenantRequest(deleteTaskAttachment, "member");
