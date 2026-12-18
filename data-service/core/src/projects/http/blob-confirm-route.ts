import { type SyncResourceKind } from "../access.ts";
import { z } from "zod";

import { chunkCount, confirmChunk, PROJECT_MAX_FILE_BYTES } from "../storage.ts";
import { assertProjectSync, loadVisibleProject, Sha256Schema } from "../wire.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse } from "../../http/errors.ts";
import { resolveIntakeCaller } from "../../host/index.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../http/request.ts";


type RouteParams = { params: Promise<{ id: string; sha: string; index: string }> };

const ConfirmSchema = z.object({ size: z.number().int().min(1).max(PROJECT_MAX_FILE_BYTES) });

/**
 * The machine uploaded one chunk over its link. It counts once storage has an
 * object of the size that chunk must have; a missing or wrong one is refused,
 * and the machine asks for a new link.
 */
async function handlePOST(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    if (kind === "project") await assertProjectSync(caller);
    const route = await params;
    const project = await loadVisibleProject(caller, parseOrThrow(UuidSchema, route.id, `${kind} id`), kind);
    if (project === null) throw new IntakeError(404, "not_found", `no such ${kind}`);
    const sha = parseOrThrow(Sha256Schema, route.sha, "hash");
    const { size } = parseOrThrow(ConfirmSchema, await readIntakeJson(req), "chunk");
    const index = Number(route.index);
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount(size)) {
      throw new IntakeError(400, "invalid_request", "invalid chunk index");
    }
    const result = await confirmChunk(project.id, sha, index, size);
    if (result === "missing") throw new IntakeError(409, "conflict", "the chunk is not in storage", { reason: "missing" });
    if (result === "wrong_size") throw new IntakeError(400, "invalid_request", "the chunk has the wrong size");
    return new Response(null, { status: 204 });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export function createBlobConfirmHandlers(kind: SyncResourceKind) {
  return {
    POST: (req: Request, params: RouteParams) => handlePOST(req, params, kind),
  };
}
