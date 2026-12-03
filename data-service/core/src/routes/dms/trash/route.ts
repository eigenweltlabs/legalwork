import { trash } from "../../../dms/service.ts";
import { memberRoute } from "../../../http/route.ts";

export const dynamic = "force-dynamic";

/** What the caller may restore from trash, newest first. */
export const GET = memberRoute("transfer", async (caller) => trash(caller));
