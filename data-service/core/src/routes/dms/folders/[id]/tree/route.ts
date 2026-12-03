import { folderTree } from "../../../../../dms/service.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** Everything below the folder, by relative path: what a mirror of it holds. */
export const GET = memberRoute<{ id: string }>("transfer", async (caller, _req, { id }) =>
  folderTree(caller, parseOrThrow(UuidSchema, id, "folder id")));
