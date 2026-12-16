import { z } from "zod";

import { trash } from "../../../dms/service.ts";
import { parseOrThrow } from "../../../http/request.ts";
import { memberRoute } from "../../../http/route.ts";

export const dynamic = "force-dynamic";

const CursorSchema = z.string().regex(/^\d{1,20}\.[0-9a-f-]{36}$/).transform((cursor) => {
  const [micros, id] = cursor.split(".");
  return { micros, id };
});

/** What the caller may restore from trash, newest first, a page at a time (`?cursor=`). */
export const GET = memberRoute("transfer", async (caller, req) => {
  const cursor = new URL(req.url).searchParams.get("cursor");
  return trash(caller, cursor === null ? null : parseOrThrow(CursorSchema, cursor, "cursor"));
});
