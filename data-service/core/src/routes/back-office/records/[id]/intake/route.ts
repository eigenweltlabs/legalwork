import { readIntake } from "../../../../../back-office/task-parts.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";
export const GET = withTenantRequest(readIntake, "member");
