import { z } from "zod";

import { restoreRevision } from "../../../../../../../dms/service.ts";
import { parseOrThrow, UuidSchema } from "../../../../../../../http/request.ts";
import { memberRoute } from "../../../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** A new revision with revision `n`'s content. */
export const POST = memberRoute<{ id: string; n: string }>("transfer", async (caller, _req, { id, n }) =>
  restoreRevision(caller, parseOrThrow(UuidSchema, id, "file id"), parseOrThrow(z.coerce.number().int().positive(), n, "revision")));
