import { type SyncResourceKind, requireRole } from "../access.ts";
import { z } from "zod";

import { chunkUploadLinks, PROJECT_MAX_FILE_BYTES } from "../storage.ts";
import { assertProjectSync, loadVisibleProject, Sha256Schema } from "../wire.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { resolveIntakeCaller } from "../../host/index.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../http/request.ts";


type RouteParams = { params: Promise<{ id: string; sha: string }> };

const UploadSchema = z.object({ size: z.number().int().min(1).max(PROJECT_MAX_FILE_BYTES) });

/**
 * Upload links for the chunks of a file, keyed by its hash, that the platform
 * does not have yet: the machine uploads each straight to storage, then
 * confirms it (…/blobs/:sha/:index). Nothing here belongs to a document until
 * a commit (POST …/files) names the file; what no commit claims is dropped
 * after a day.
 */
async function handlePOST(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    if (kind === "project") await assertProjectSync(caller);
    const route = await params;
    const project = await loadVisibleProject(caller, parseOrThrow(UuidSchema, route.id, `${kind} id`), kind);
    if (project === null) throw new IntakeError(404, "not_found", `no such ${kind}`);
    await requireRole(caller, project.id, "editor", `this ${kind}`);
    const sha = parseOrThrow(Sha256Schema, route.sha, "hash");
    const { size } = parseOrThrow(UploadSchema, await readIntakeJson(req), "upload");
    return intakeJson({ uploads: await chunkUploadLinks(project.id, sha, size) });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export function createBlobUploadHandlers(kind: SyncResourceKind) {
  return {
    POST: (req: Request, params: RouteParams) => handlePOST(req, params, kind),
  };
}
