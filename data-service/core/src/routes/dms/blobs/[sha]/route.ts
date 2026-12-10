import { z } from "zod";

import { uploadLinks } from "../../../../dms/storage.ts";
import { parseOrThrow, readIntakeJson } from "../../../../http/request.ts";
import { memberRoute } from "../../../../http/route.ts";
import { PROJECT_MAX_FILE_BYTES } from "../../../../projects/storage.ts";
import { Sha256Schema } from "../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const UploadSchema = z.object({ size: z.number().int().min(0).max(PROJECT_MAX_FILE_BYTES) }).strict();

/**
 * Upload links for the chunks of a content the caller still has to upload,
 * a few at a time; none once they are all there. A file names the content
 * afterwards (POST /files).
 */
export const POST = memberRoute<{ sha: string }>("transfer", async (caller, req, { sha }) => ({
  uploads: await uploadLinks(caller, parseOrThrow(Sha256Schema, sha, "hash"), parseOrThrow(UploadSchema, await readIntakeJson(req), "upload").size),
}));
