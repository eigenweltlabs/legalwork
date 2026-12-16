import { z } from "zod";

import { deleteFile, fileInfo, updateFile } from "../../../../dms/service.ts";
import { DmsNameSchema } from "../../../../dms/wire.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";
import { memberRoute } from "../../../../http/route.ts";
import { Sha256Schema } from "../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

/** The file, its revisions (newest first) and where it is. */
export const GET = memberRoute<{ id: string }>("transfer", async (caller, _req, { id }) =>
  fileInfo(caller, parseOrThrow(UuidSchema, id, "file id")));

const PatchSchema = z.object({ name: DmsNameSchema.optional(), folderId: UuidSchema.optional() }).strict();

/** Rename, and move. */
export const PATCH = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => ({
  file: await updateFile(caller, parseOrThrow(UuidSchema, id, "file id"), parseOrThrow(PatchSchema, await readIntakeJson(req), "file change")),
}));

/** To trash; `?ifSha256=` only while that is its content. */
export const DELETE = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => {
  const ifSha256 = new URL(req.url).searchParams.get("ifSha256");
  await deleteFile(caller, parseOrThrow(UuidSchema, id, "file id"), ifSha256 === null ? null : parseOrThrow(Sha256Schema, ifSha256, "hash"));
  return { ok: true };
});
