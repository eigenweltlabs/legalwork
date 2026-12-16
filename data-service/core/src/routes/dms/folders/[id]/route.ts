import { z } from "zod";

import { deleteFolder, folderInfo, updateFolder } from "../../../../dms/service.ts";
import { DmsNameSchema, DmsRecordSchema } from "../../../../dms/wire.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";
import { memberRoute } from "../../../../http/route.ts";

export const dynamic = "force-dynamic";

/** The folder, where it is, and who has access from the folders above. */
export const GET = memberRoute<{ id: string }>("transfer", async (caller, _req, { id }) =>
  folderInfo(caller, parseOrThrow(UuidSchema, id, "folder id")));

const PatchSchema = z.object({
  name: DmsNameSchema.optional(),
  parentId: UuidSchema.nullable().optional(),
  record: DmsRecordSchema.nullable().optional(),
}).strict();

/** Rename, move, and the Back Office record it is about. */
export const PATCH = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => ({
  folder: await updateFolder(caller, parseOrThrow(UuidSchema, id, "folder id"), parseOrThrow(PatchSchema, await readIntakeJson(req), "folder change")),
}));

/** To trash, with everything in it. */
export const DELETE = memberRoute<{ id: string }>("transfer", async (caller, _req, { id }) => {
  await deleteFolder(caller, parseOrThrow(UuidSchema, id, "folder id"));
  return { ok: true };
});
