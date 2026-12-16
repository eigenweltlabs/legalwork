import { z } from "zod";

import { fileContent } from "../../../../../dms/service.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** Download links for a revision's chunks, in order (`?revision=`, the current one by default). */
export const GET = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => {
  const revision = new URL(req.url).searchParams.get("revision");
  return fileContent(caller, parseOrThrow(UuidSchema, id, "file id"), revision === null ? null : parseOrThrow(z.coerce.number().int().positive(), revision, "revision"));
});
