import { z } from "zod";

import { listFolder, recordFolders } from "../../../dms/access.ts";
import { createFolder } from "../../../dms/service.ts";
import { DmsNameSchema, DmsRecordSchema } from "../../../dms/wire.ts";
import { intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../http/request.ts";
import { memberRoute } from "../../../http/route.ts";

export const dynamic = "force-dynamic";

/**
 * What is in a folder (`?parent=`), or at the top: the caller's folders, and those that lead to what is shared with them.
 * With `?recordKind=&recordId=`: the folders that name that client or matter, of those the caller may open.
 */
export const GET = memberRoute("transfer", async (caller, req) => {
  const params = new URL(req.url).searchParams;
  const recordKind = params.get("recordKind"), recordId = params.get("recordId");
  if (recordKind !== null || recordId !== null) return recordFolders(caller, parseOrThrow(DmsRecordSchema, { kind: recordKind, id: recordId }, "record"));
  const parent = params.get("parent");
  return listFolder(caller, parent === null ? null : parseOrThrow(UuidSchema, parent, "folder id"));
});

const CreateSchema = z.object({ id: UuidSchema.optional(), parentId: UuidSchema.nullable().default(null), name: DmsNameSchema }).strict();

/** A new folder, in a folder the caller edits or at their top. */
export const POST = memberRoute("transfer", async (caller, req) => {
  const { created, folder } = await createFolder(caller, parseOrThrow(CreateSchema, await readIntakeJson(req), "folder"));
  return intakeJson({ folder }, created ? 201 : 200);
});
