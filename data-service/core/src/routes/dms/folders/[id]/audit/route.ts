import { z } from "zod";

import { folderAudit } from "../../../../../dms/service.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** Who did what in the folder and everything in it, newest first, a page at a time (managers). */
export const GET = memberRoute<{ id: string }>("read", async (caller, req, { id }) => {
  const cursor = new URL(req.url).searchParams.get("cursor");
  return folderAudit(caller, parseOrThrow(UuidSchema, id, "folder id"), cursor === null ? null : parseOrThrow(z.coerce.number().int().positive(), cursor, "cursor"));
});
