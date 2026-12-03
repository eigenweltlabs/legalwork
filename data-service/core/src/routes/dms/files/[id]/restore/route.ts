import { restoreFile } from "../../../../../dms/service.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** From trash. */
export const POST = memberRoute<{ id: string }>("transfer", async (caller, _req, { id }) => ({
  file: await restoreFile(caller, parseOrThrow(UuidSchema, id, "file id")),
}));
