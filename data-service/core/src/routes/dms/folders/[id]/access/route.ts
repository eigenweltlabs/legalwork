import { z } from "zod";

import { folderAccess } from "../../../../../dms/service.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";

export const dynamic = "force-dynamic";

const AskSchema = z.object({ userIds: z.array(z.string().min(1).max(255)).max(500) }).strict();

/** Which of these people may open the folder, with which role. */
export const POST = memberRoute<{ id: string }>("read", async (caller, req, { id }) =>
  folderAccess(caller, parseOrThrow(UuidSchema, id, "folder id"), parseOrThrow(AskSchema, await readIntakeJson(req), "people").userIds));
