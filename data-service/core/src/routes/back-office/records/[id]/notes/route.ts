import { addNote, listNotes } from "../../../../../back-office/task-parts.ts";
import { withTenantRequest } from "../../../../../host/index.ts";

export const dynamic = "force-dynamic";
export const GET = withTenantRequest(listNotes, "member");
export const POST = withTenantRequest(addNote, "member");
