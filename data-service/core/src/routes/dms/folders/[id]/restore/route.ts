import { restoreFolder } from "../../../../../dms/service.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** From trash, with what went with it. */
export const POST = memberRoute<{ id: string }>("transfer", async (caller, _req, { id }) => ({
  folder: await restoreFolder(caller, parseOrThrow(UuidSchema, id, "folder id")),
}));
