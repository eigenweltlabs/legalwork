import { z } from "zod";

import { putFile } from "../../../dms/service.ts";
import { DmsNameSchema } from "../../../dms/wire.ts";
import { intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../http/request.ts";
import { memberRoute } from "../../../http/route.ts";
import { PROJECT_MAX_FILE_BYTES } from "../../../projects/storage.ts";
import { Sha256Schema } from "../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const PutSchema = z.object({
  folderId: UuidSchema,
  name: DmsNameSchema,
  sha256: Sha256Schema,
  size: z.number().int().min(0).max(PROJECT_MAX_FILE_BYTES),
  contentType: z.string().min(1).max(255).optional(),
  /** The current revision's content this one replaces; without it, only a new file. */
  ifSha256: Sha256Schema.optional(),
}).strict();

/** A new file, or a new revision of the live file with that name, of a content the caller uploaded or may read. */
export const POST = memberRoute("transfer", async (caller, req) => {
  const { created, file } = await putFile(caller, parseOrThrow(PutSchema, await readIntakeJson(req), "file"));
  return intakeJson({ file }, created ? 201 : 200);
});
