import { shareFolder } from "../../../../../dms/service.ts";
import { DmsSharingSchema } from "../../../../../dms/wire.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** Who has access, with which role (managers). `folder` is null once the caller has none. */
export const PUT = memberRoute<{ id: string }>("write", async (caller, req, { id }) => ({
  folder: await shareFolder(caller, parseOrThrow(UuidSchema, id, "folder id"), parseOrThrow(DmsSharingSchema, await readIntakeJson(req), "sharing")),
}));
