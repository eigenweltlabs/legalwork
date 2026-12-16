import { z } from "zod";

import { confirmChunk } from "../../../../../dms/storage.ts";
import { IntakeError } from "../../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";
import { chunkCount, PROJECT_MAX_FILE_BYTES } from "../../../../../projects/storage.ts";
import { Sha256Schema } from "../../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const ConfirmSchema = z.object({ size: z.number().int().min(1).max(PROJECT_MAX_FILE_BYTES) }).strict();

/** The caller uploaded one chunk over its link. */
export const POST = memberRoute<{ sha: string; index: string }>("transfer", async (caller, req, params) => {
  const sha = parseOrThrow(Sha256Schema, params.sha, "hash");
  const { size } = parseOrThrow(ConfirmSchema, await readIntakeJson(req), "chunk");
  const index = Number(params.index);
  if (!Number.isInteger(index) || index < 0 || index >= chunkCount(size)) throw new IntakeError(400, "invalid_request", "invalid chunk index");
  await confirmChunk(caller, sha, index, size);
  return new Response(null, { status: 204 });
});
